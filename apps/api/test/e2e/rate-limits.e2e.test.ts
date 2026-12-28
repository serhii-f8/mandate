// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Limits on the MCP endpoint (SEC-10, SEC-11, AUD-1), over the real HTTP transport.
 *
 * Limits (`fixtures/rate-limit-config`): 3 per minute per user, 4 per service account, 2 per
 * service account `mandate-sa-limited` (its override), 2 per anonymous address.
 *
 * Every api instance runs on a fixed wall clock, 12:00:30Z, so all requests of the file fall in one
 * window and `Retry-After` is exactly 30. Each test has its own subject or address, so budgets do not
 * mix. The main instance trusts one proxy hop, so anonymous tests pick their address with
 * X-Forwarded-For; only the trust-proxy test also uses the instance that trusts none.
 */
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RateCounter } from '@mandate/core';
import { startFakeUpstream, startTestIssuer, type FakeUpstream, type StartedPostgres, type TestIssuer } from '@mandate/testing';
import { createLogger } from '../../src/logger.js';
import { auditRows, modernRequest, rawPost, startApi, startDatabase, tokenFor, vaultOf, type RunningApi } from './helpers.js';

const RATE_LIMIT_CONFIG = fileURLToPath(new URL('./fixtures/rate-limit-config', import.meta.url));
const NOW = new Date('2026-11-20T12:00:30.000Z');
const wallClock = (): Date => new Date(NOW);
const SEARCH = { name: 'catalog.search_products', arguments: { brand: 'acme' } };

let postgres: StartedPostgres;
let databaseUrl: string;
let issuer: TestIssuer;
let upstream: FakeUpstream;
let configDir: string;
/** Trusts one proxy hop (MANDATE_TRUST_PROXY=1). */
let api: RunningApi;
/** Trusts no proxy (MANDATE_TRUST_PROXY=0), as in production by default; serves as the same MCP resource as `api`. */
let direct: RunningApi;
/** Every line the main instance logged. */
const logLines: string[] = [];

beforeAll(async () => {
  ({ postgres, databaseUrl } = await startDatabase());
  issuer = await startTestIssuer();
  upstream = await startFakeUpstream();
  configDir = await mkdtemp(join(tmpdir(), 'mandate-rate-limits-e2e-'));
  await cp(RATE_LIMIT_CONFIG, configDir, { recursive: true });
  const connections = join(configDir, 'connections.yaml');
  await writeFile(connections, (await readFile(connections, 'utf8')).replaceAll('__UPSTREAM_URL__', upstream.url));
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString('utf8'));
      done();
    },
  });
  api = await startApi(databaseUrl, { issuer, configDir, trustProxy: 1, wallClock, logger: createLogger('debug', stream) });
  // Same canonical MCP URL: a second instance behind the same load balancer, so one token serves both (NFR-3).
  direct = await startApi(databaseUrl, { issuer, configDir, trustProxy: 0, wallClock, resource: api.resource });
  await vaultOf(api).put({ ref: 'shop-token', scheme: 'bearer', secret: { token: 'e2e-only-upstream-token-rate-limits' }, actor: 'e2e-setup' });
});

afterAll(async () => {
  await direct.close();
  await api.close();
  await upstream.close();
  await issuer.close();
  await postgres.stop();
  await rm(configDir, { recursive: true });
});

beforeEach(() => {
  upstream.route('GET', '/rest/V1/products', () => ({ status: 200, body: { items: [{ sku: 'acme-1' }], total_count: 1 } }));
});

interface JsonRpcAnswer {
  id?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

async function send(
  target: RunningApi,
  method: string,
  params: Record<string, unknown>,
  options: { token?: string; id?: number; headers?: Record<string, string> } = {},
): Promise<{ status: number; retryAfter: string | null; correlationId: string; json: JsonRpcAnswer }> {
  const { body, headers } = modernRequest(method, params, options.id ?? 1);
  const response = await rawPost(target.url, body, {
    ...headers,
    ...options.headers,
    ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
  });
  const raw = await response.text();
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    correlationId: response.headers.get('x-correlation-id') ?? '',
    json: raw === '' ? {} : (JSON.parse(raw) as JsonRpcAnswer),
  };
}

async function serviceToken(clientId: string): Promise<string> {
  return issuer.token({ sub: `${clientId}-user-id`, azp: clientId, client_id: clientId, aud: api.resource });
}

async function bucketCount(key: string): Promise<number | undefined> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ count: number }>('select count from rate_bucket where key = $1', [key]);
    return rows[0]?.count;
  } finally {
    await client.end();
  }
}

async function webLoginRows(): Promise<number> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ n: string }>('select count(*) as n from web_login');
    return Number(rows[0]?.n);
  } finally {
    await client.end();
  }
}

/** `GET <path>` on `target` without following redirects, from `address` when the instance trusts the proxy. */
async function page(target: RunningApi, path: string, address?: string): Promise<{ status: number; retryAfter: string | null; correlationId: string; body: string }> {
  const response = await fetch(`${target.url}${path}`, { redirect: 'manual', headers: address === undefined ? {} : { 'x-forwarded-for': address } });
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    correlationId: response.headers.get('x-correlation-id') ?? '',
    body: await response.text(),
  };
}

const RATE_LIMITED = (id: number) => ({
  jsonrpc: '2.0',
  id,
  error: {
    code: -32000,
    message: 'Rate limit exceeded; retry after 30 seconds',
    data: { reason: 'rate_limited', retryAfterSeconds: 30 },
  },
});

describe('SEC-10 MCP endpoint rate limits', () => {
  it('SEC-10 SEC-11 the fourth request of a user in a minute gets 429 with Retry-After and the JSON-RPC error', async () => {
    const token = await tokenFor(issuer, api, 'user-fourth', ['catalog']);
    expect((await send(api, 'tools/list', {}, { token, id: 1 })).status).toBe(200);
    expect((await send(api, 'tools/call', { name: 'ping', arguments: {} }, { token, id: 2 })).status).toBe(200);
    const read = await send(api, 'tools/call', SEARCH, { token, id: 3 });
    expect(read.status).toBe(200);
    expect(read.json.error).toBeUndefined();

    const upstreamBefore = upstream.requests.length;
    const fourth = await send(api, 'tools/call', SEARCH, { token, id: 4 });
    expect(fourth.status).toBe(429);
    expect(fourth.retryAfter).toBe('30');
    expect(fourth.json).toEqual(RATE_LIMITED(4));
    expect(upstream.requests.length).toBe(upstreamBefore);
    expect(await bucketCount('mcp:user:user-fourth')).toBe(4);
  });

  it('SEC-10 SEC-11 built-ins and tools/list count; the SDK does not run when limited', async () => {
    const token = await tokenFor(issuer, api, 'user-sdk', ['catalog']);
    const answers = [];
    for (let id = 1; id <= 4; id += 1) answers.push(await send(api, 'tools/call', SEARCH, { token, id }));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 429]);
    const calls = await auditRows(databaseUrl, "actor = $1 and action in ('tool.call', 'tools.list')", ['user-sdk']);
    expect(calls).toHaveLength(3);
    // The refused request reached no audit row but its rate.limited row.
    const refused = await auditRows(databaseUrl, 'correlation_id = $1', [answers[3]?.correlationId]);
    expect(refused.map((r) => r.action)).toEqual(['rate.limited']);
  });

  it('SEC-10 SEC-11 a service account uses its override', async () => {
    const token = await serviceToken('mandate-sa-limited');
    const statuses = [];
    for (let id = 1; id <= 3; id += 1) statuses.push((await send(api, 'tools/call', SEARCH, { token, id })).status);
    expect(statuses).toEqual([200, 200, 429]);
    expect(await bucketCount('mcp:sa:mandate-sa-limited')).toBe(3);
    const [row] = await auditRows(databaseUrl, "action = 'rate.limited' and actor = $1", ['service:mandate-sa-limited']);
    expect(row).toMatchObject({ client_id: 'mandate-sa-limited', outcome: 'denied', details: { scope: 'mcp', limit: 2 } });
  });

  it('SEC-10 SEC-11 a service account without override uses mcp_service_account_per_minute', async () => {
    const token = await serviceToken('mandate-sa-default');
    const statuses = [];
    for (let id = 1; id <= 5; id += 1) statuses.push((await send(api, 'tools/call', SEARCH, { token, id })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 429]);
    expect(await bucketCount('mcp:sa:mandate-sa-default')).toBe(5);
  });

  it('SEC-10 SEC-11 AUD-1 one rate.limited row per window', async () => {
    const token = await tokenFor(issuer, api, 'user-flood', ['catalog']);
    for (let id = 1; id <= 3; id += 1) expect((await send(api, 'tools/list', {}, { token, id })).status).toBe(200);
    const refused = [];
    for (let id = 4; id < 24; id += 1) refused.push((await send(api, 'tools/list', {}, { token, id })).status);
    expect(refused).toEqual(Array.from({ length: 20 }, () => 429));
    const rows = await auditRows(databaseUrl, "action = 'rate.limited' and actor = $1", ['user-flood']);
    expect(rows).toEqual([expect.objectContaining({ outcome: 'denied', details: { scope: 'mcp', limit: 3 } })]);
    const all = await auditRows(databaseUrl, "action = 'rate.limited'");
    expect(JSON.stringify(all)).not.toContain('127.0.0.1');
  });

  it('SEC-10 SEC-11 X-Forwarded-For is ignored at MANDATE_TRUST_PROXY=0 and used at 1', async () => {
    // A refused token: under the limit it is answered 401 and audited as auth.rejected.
    const badToken = { authorization: 'Bearer not-a-token' };
    const viaProxy = async (address: string) => send(api, 'tools/list', {}, { headers: { ...badToken, 'x-forwarded-for': address } });

    // Trust 1: the forwarded address is the key, so each address has its own budget.
    const first = [await viaProxy('203.0.113.7'), await viaProxy('203.0.113.7'), await viaProxy('203.0.113.7')];
    expect(first.map((a) => a.status)).toEqual([401, 401, 429]);
    expect(first[2]?.retryAfter).toBe('30');
    expect(first[2]?.json).toEqual(RATE_LIMITED(1));
    expect(await auditRows(databaseUrl, 'correlation_id = $1', [first[2]?.correlationId])).toEqual([
      expect.objectContaining({ action: 'rate.limited', actor: 'unknown', outcome: 'denied', details: { scope: 'unauthenticated', limit: 2 } }),
    ]);
    expect((await viaProxy('203.0.113.8')).status).toBe(401);
    expect(await bucketCount('anon:203.0.113.7')).toBe(3);

    // Trust 0: X-Forwarded-For is ignored; every request counts against the socket address.
    const viaDirect = [];
    for (const address of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
      viaDirect.push(await send(direct, 'tools/list', {}, { headers: { ...badToken, 'x-forwarded-for': address } }));
    }
    expect(viaDirect.map((a) => a.status)).toEqual([401, 401, 429]);
    expect(await bucketCount('anon:127.0.0.1')).toBe(3);
    expect(await bucketCount('anon:198.51.100.1')).toBeUndefined();

    // Only this test's refusals: other tests in the file write anonymous rate.limited rows too.
    const anonymousRows = await auditRows(databaseUrl, "action = 'rate.limited' and actor = 'unknown' and correlation_id = any($1)", [
      [first[2]?.correlationId, viaDirect[2]?.correlationId],
    ]);
    expect(anonymousRows).toHaveLength(2);
    for (const address of ['127.0.0.1', '203.0.113', '198.51.100']) expect(JSON.stringify(anonymousRows)).not.toContain(address);
  });
});

describe('SEC-10 SEC-1 unauthenticated limits and shared counters', () => {
  const garbage = (address: string, id = 1) => send(api, 'tools/list', {}, { id, headers: { authorization: 'Bearer not-a-token', 'x-forwarded-for': address } });

  it('SEC-10 SEC-1 anonymous requests over the limit get 429 and write no auth.rejected row', async () => {
    const address = '192.0.2.10';
    const answers = [await garbage(address, 1), await garbage(address, 2), await garbage(address, 3), await garbage(address, 4)];
    expect(answers.map((a) => a.status)).toEqual([401, 401, 429, 429]);
    const ids = answers.map((a) => a.correlationId);
    const rejected = await auditRows(databaseUrl, "action = 'auth.rejected' and correlation_id = any($1)", [ids]);
    expect(rejected).toHaveLength(2);
    const limited = await auditRows(databaseUrl, "action = 'rate.limited' and correlation_id = any($1)", [ids]);
    expect(limited).toEqual([expect.objectContaining({ actor: 'unknown', outcome: 'denied', details: { scope: 'unauthenticated', limit: 2 } })]);
    expect(await bucketCount(`anon:${address}`)).toBe(4);
  });

  it('SEC-10 /auth/login over the limit answers 429 and inserts no web_login row', async () => {
    const address = '192.0.2.20';
    expect((await page(api, '/auth/login?return_to=/app/', address)).status).toBe(302);
    expect((await page(api, '/auth/login?return_to=/app/', address)).status).toBe(302);
    const before = await webLoginRows();
    const third = await page(api, '/auth/login?return_to=/app/', address);
    expect(third.status).toBe(429);
    expect(third.retryAfter).toBe('30');
    expect(JSON.parse(third.body)).toEqual({ error: 'rate_limited', retryAfterSeconds: 30 });
    expect(await webLoginRows()).toBe(before);

    // The callback shares the budget and is refused before it reads or deletes a login.
    const callback = await page(api, '/auth/callback?state=s&code=c', address);
    expect(callback.status).toBe(429);
    expect(JSON.parse(callback.body)).toEqual({ error: 'rate_limited', retryAfterSeconds: 30 });
    expect(await webLoginRows()).toBe(before);
    // One rate.limited row for the window: on the first refusal (the login), none for the callback.
    const limited = await auditRows(databaseUrl, 'correlation_id = any($1)', [[third.correlationId, callback.correlationId]]);
    expect(limited).toEqual([
      expect.objectContaining({ action: 'rate.limited', actor: 'unknown', outcome: 'denied', correlation_id: third.correlationId, details: { scope: 'unauthenticated', limit: 2 } }),
    ]);
    expect(JSON.stringify(limited)).not.toContain(address);
    expect(logLines.filter((line) => line.includes(address))).toEqual([]);
  });

  it('SEC-10 /mcp 401s and /auth/login share one anonymous budget per address', async () => {
    const address = '192.0.2.30';
    expect((await garbage(address)).status).toBe(401);
    expect((await page(api, '/auth/login?return_to=/app/', address)).status).toBe(302);
    expect((await page(api, '/auth/login?return_to=/app/', address)).status).toBe(429);
    expect((await garbage(address)).status).toBe(429);
    expect(await bucketCount(`anon:${address}`)).toBe(4);
    // Another address keeps its own budget.
    expect((await page(api, '/auth/login?return_to=/app/', '192.0.2.31')).status).toBe(302);
  });

  it('MCP-14 SEC-10 the server card shares the anonymous budget: 429 over it, for the card and for /mcp', async () => {
    const address = '192.0.2.40';
    expect((await page(api, '/mcp/server-card', address)).status).toBe(200);
    expect((await page(api, '/mcp/server-card', address)).status).toBe(200);
    const third = await page(api, '/mcp/server-card', address);
    expect(third.status).toBe(429);
    expect(third.retryAfter).toBe('30');
    expect(JSON.parse(third.body)).toEqual({ error: 'rate_limited', retryAfterSeconds: 30 });
    expect((await garbage(address)).status).toBe(429);
    expect(await bucketCount(`anon:${address}`)).toBe(4);
    expect(await auditRows(databaseUrl, 'correlation_id = $1', [third.correlationId])).toEqual([
      expect.objectContaining({ action: 'rate.limited', actor: 'unknown', outcome: 'denied', details: { scope: 'unauthenticated', limit: 2 } }),
    ]);
  });

  it('SEC-10 NFR-3 two api instances on one database share the counter', async () => {
    const token = await tokenFor(issuer, api, 'user-two-instances', ['catalog']);
    const statuses = [];
    for (const [id, target] of [api, direct, api, direct].entries()) statuses.push((await send(target, 'tools/list', {}, { token, id: id + 1 })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect((await send(api, 'tools/list', {}, { token, id: 5 })).status).toBe(429);
    expect(await bucketCount('mcp:user:user-two-instances')).toBe(5);
  });

  it('SEC-10 a 256-character subject is limited and appears in no log line', async () => {
    const subject = `long-${'x'.repeat(251)}`;
    expect(subject).toHaveLength(256);
    const token = await tokenFor(issuer, api, subject, ['catalog']);
    const statuses = [];
    for (let id = 1; id <= 4; id += 1) statuses.push((await send(api, 'tools/list', {}, { token, id })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const key = `mcp:user:sha256:${createHash('sha256').update(subject, 'utf8').digest('hex')}`;
      const { rows } = await client.query<{ count: number }>('select count from rate_bucket where key = $1', [key]);
      expect(rows).toEqual([{ count: 4 }]);
    } finally {
      await client.end();
    }
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.filter((line) => line.includes(subject))).toEqual([]);
  });
});

describe('SEC-10 MCP endpoint when the rate counter fails', () => {
  let failing: RunningApi;
  const brokenCounter: RateCounter = {
    hit: () => Promise.reject(new Error('counter down')),
  };

  beforeAll(async () => {
    failing = await startApi(databaseUrl, { issuer, configDir, wallClock, rateCounter: brokenCounter });
  });

  afterAll(async () => {
    await failing.close();
  });

  it('SEC-10 SEC-11 a failing counter answers 503 with Retry-After 5 and the SDK does not run', async () => {
    const unavailable = (id: number) => ({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: 'Rate limit check unavailable; retry later',
        data: { reason: 'rate_limit_unavailable', retryAfterSeconds: 5 },
      },
    });
    const token = await tokenFor(issuer, failing, 'user-unavailable', ['catalog']);
    const upstreamBefore = upstream.requests.length;
    const authenticated = await send(failing, 'tools/call', SEARCH, { token, id: 9 });
    expect(authenticated.status).toBe(503);
    expect(authenticated.retryAfter).toBe('5');
    expect(authenticated.json).toEqual(unavailable(9));
    expect(upstream.requests.length).toBe(upstreamBefore);
    expect(await auditRows(databaseUrl, 'correlation_id = $1', [authenticated.correlationId])).toEqual([]);

    const anonymous = await send(failing, 'tools/list', {}, { id: 10, headers: { authorization: 'Bearer not-a-token' } });
    expect(anonymous.status).toBe(503);
    expect(anonymous.retryAfter).toBe('5');
    expect(anonymous.json).toEqual(unavailable(10));
    expect(await auditRows(databaseUrl, 'correlation_id = $1', [anonymous.correlationId])).toEqual([]);
  });

  it('SEC-10 a failing counter answers 503 on /auth/login and /auth/callback and inserts no web_login row', async () => {
    const before = await webLoginRows();
    for (const path of ['/auth/login?return_to=/app/', '/auth/callback?state=s&code=c']) {
      const answer = await page(failing, path);
      expect(answer.status).toBe(503);
      expect(answer.retryAfter).toBe('5');
      expect(JSON.parse(answer.body)).toEqual({ error: 'rate_limit_unavailable' });
    }
    expect(await webLoginRows()).toBe(before);
  });

  it('MCP-14 SEC-10 a failing counter answers 503 on the server card', async () => {
    const answer = await page(failing, '/mcp/server-card');
    expect(answer.status).toBe(503);
    expect(answer.retryAfter).toBe('5');
    expect(JSON.parse(answer.body)).toEqual({ error: 'rate_limit_unavailable' });
  });
});
