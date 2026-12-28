// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestIssuer, type StartedPostgres, type TestIssuer } from '@mandate/testing';
import type { ConfigurationHolder } from '@mandate/config';
import { serverCard } from '../../src/mcp/server-card.js';
import { CONFIGURATION } from '../../src/tokens.js';
import { auditRows, modernRequest, rawPost, startApi, startDatabase, type RunningApi } from './helpers.js';

let postgres: StartedPostgres;
let databaseUrl: string;
let issuer: TestIssuer;
let api: RunningApi;
/** The same installation with `MANDATE_DOCUMENTATION_URL` set. */
let documented: RunningApi;
const documentationUrl = new URL('https://docs.example.test/mandate');

beforeAll(async () => {
  ({ postgres, databaseUrl } = await startDatabase());
  issuer = await startTestIssuer();
  api = await startApi(databaseUrl, { issuer });
  documented = await startApi(databaseUrl, { issuer, documentationUrl });
});

afterAll(async () => {
  await documented.close();
  await api.close();
  await issuer.close();
  await postgres.stop();
});

function listRequest(token?: string): Promise<Response> {
  const { body, headers } = modernRequest('tools/list');
  return rawPost(api.url, body, { ...headers, ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) });
}

describe('AUTH-2 protected resource metadata', () => {
  it.each(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'])('serves the document at %s', async (path) => {
    const response = await fetch(`${api.url}${path}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      resource: api.resource,
      authorization_servers: [issuer.issuer],
      scopes_supported: ['mcp:tools'],
      bearer_methods_supported: ['header'],
      resource_name: 'Mandate',
    });
  });

  it('AUTH-2 MCP-14 the metadata carries resource_documentation only when MANDATE_DOCUMENTATION_URL is set, and never offline_access', async () => {
    const texts = await Promise.all([api, documented].map(async (a) => (await fetch(`${a.url}/.well-known/oauth-protected-resource`)).text()));
    const [without, withUrl] = texts.map((t) => JSON.parse(t) as Record<string, unknown>);
    expect(without).not.toHaveProperty('resource_documentation');
    expect(withUrl).toMatchObject({ resource_documentation: 'https://docs.example.test/mandate', scopes_supported: ['mcp:tools'] });
    for (const text of texts) expect(text).not.toContain('offline_access');
  });

  it('answers 404 for another suffixed path', async () => {
    expect((await fetch(`${api.url}/.well-known/oauth-protected-resource/other`)).status).toBe(404);
  });

  it('answers an unauthenticated MCP request with 401 and resource_metadata, and audits nothing', async () => {
    const before = (await auditRows(databaseUrl)).length;
    const response = await listRequest();
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(`resource_metadata="${new URL(api.resource).origin}/.well-known/oauth-protected-resource/mcp"`);
    expect((await auditRows(databaseUrl)).length).toBe(before);
  });
});

describe('MCP-14 the server card', () => {
  const card = (target: RunningApi, init?: RequestInit): Promise<Response> => fetch(`${target.url}/mcp/server-card`, init);

  it("MCP-14 the card is served without a token with the SEP's headers, and 304 on its ETag", async () => {
    const response = await card(api);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(serverCard({ mcpResource: new URL(api.resource) }));
    expect(response.headers.get('content-type')).toBe('application/mcp-server-card+json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET',
      'access-control-allow-headers': 'Content-Type, If-None-Match',
      'access-control-expose-headers': 'ETag',
    };
    expect(Object.fromEntries(response.headers)).toMatchObject(cors);
    const etag = response.headers.get('etag') ?? '';
    expect(etag).toMatch(/^"[^"]+"$/);

    // `fetch` adds `Cache-Control: no-cache` to a request with If-None-Match: the tag still decides.
    const unchanged = await card(api, { headers: { 'if-none-match': etag } });
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe('');
    expect(unchanged.headers.get('etag')).toBe(etag);
    expect(Object.fromEntries(unchanged.headers)).toMatchObject({ ...cors, 'cache-control': 'public, max-age=3600' });

    // Another card, another tag.
    const other = await card(documented, { headers: { 'if-none-match': etag } });
    expect(other.status).toBe(200);
    expect(await other.json()).toMatchObject({ websiteUrl: 'https://docs.example.test/mandate' });

    // A browser asks first: If-None-Match is not a safelisted header.
    const preflight = await card(api, { method: 'OPTIONS', headers: { origin: 'https://client.example.test', 'access-control-request-method': 'GET', 'access-control-request-headers': 'if-none-match' } });
    expect(preflight.status).toBe(204);
    expect(Object.fromEntries(preflight.headers)).toMatchObject(cors);
  });

  it('MCP-14 SEC-3 the card of an installation with a full configuration names no operation, role, connection, upstream host or issuer', async () => {
    const { policy, connections, connectionSettings } = documented.app.get<ConfigurationHolder>(CONFIGURATION).current;
    const secrets = {
      operations: policy.operations.map((o) => o.id),
      roles: policy.roles.map((r) => r.id),
      connections: connections.map((c) => c.id),
      hosts: [...connectionSettings.values()].flatMap((c) => [c.baseUrl, ...(c.auth !== undefined && 'tokenUrl' in c.auth ? [c.auth.tokenUrl] : [])]).map((address) => new URL(address).host),
      issuer: [issuer.issuer, new URL(issuer.issuer).host],
    };
    const body = await (await card(documented)).text();
    for (const [kind, values] of Object.entries(secrets)) {
      expect(values.length, kind).toBeGreaterThan(0);
      for (const value of values) expect(body, kind).not.toContain(value);
    }
  });
});

describe('AUTH-1 invalid tokens are refused before the MCP server', () => {
  it('refuses an expired token with 401 and records auth.rejected with the reason only', async () => {
    const token = await issuer.token({ sub: 'alice-id', groups: ['content'], aud: api.resource, expiresIn: -5 });
    const response = await listRequest(token);
    expect(response.status).toBe(401);
    const correlationId = response.headers.get('x-correlation-id');
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [correlationId]);
    expect(rows).toEqual([expect.objectContaining({ action: 'auth.rejected', actor: 'unknown', outcome: 'denied', details: { reason: 'expired' } })]);
    expect(JSON.stringify(rows)).not.toContain(token.split('.')[1]);
  });

  it('refuses a token issued for another resource', async () => {
    const response = await listRequest(await issuer.token({ sub: 'alice-id', aud: 'http://127.0.0.1:1/other-mcp' }));
    expect(response.status).toBe(401);
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [response.headers.get('x-correlation-id')]);
    expect(rows[0]?.details).toEqual({ reason: 'invalid_audience' });
  });

  it('accepts a valid token', async () => {
    expect((await listRequest(await issuer.token({ sub: 'alice-id', groups: ['content'], aud: api.resource }))).status).toBe(200);
  });
});
