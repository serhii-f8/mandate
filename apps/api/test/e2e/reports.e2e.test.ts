// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Reports end to end over the real MCP transport and the page API (RPT-1 to RPT-6, UI-9,
 * ADR 0082), against PostgreSQL and a fake upstream. Identities (`report-config`): alice (group
 * `content`) is listed the report and may read its source for three brands; olga (`onlookers`)
 * is listed it without the grant; dev (`developers`) may read the products but is not listed it.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeUpstream, startTestIssuer, type FakeUpstream, type StartedPostgres, type TestIssuer } from '@mandate/testing';
import { auditRows, connectClient, startApi, startDatabase, tokenFor, vaultOf, type RunningApi } from './helpers.js';

const CONFIG = fileURLToPath(new URL('./fixtures/report-config', import.meta.url));
const REPORT = 'catalog.brand_overview';
const MARKER = 'zz-product-name';

let postgres: StartedPostgres;
let databaseUrl: string;
let issuer: TestIssuer;
let upstream: FakeUpstream;
let api: RunningApi;
let configDir: string;
let alice: string;
let olga: string;
let dev: string;
/** Every search the upstream answered, as `brand/page`. */
const searches: string[] = [];

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

/** acme: three products. bigco: six, more than the report keeps. globex: the upstream fails. */
const CATALOG: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  acme: [['acme-1', 'active'], ['acme-2', 'draft'], ['acme-3', 'draft']],
  bigco: [['big-1', 'active'], ['big-2', 'active'], ['big-3', 'active'], ['big-4', 'active'], ['big-5', 'draft'], ['big-6', 'draft']],
};

beforeAll(async () => {
  ({ postgres, databaseUrl } = await startDatabase());
  issuer = await startTestIssuer();
  upstream = await startFakeUpstream();
  configDir = await mkdtemp(join(tmpdir(), 'mandate-reports-e2e-'));
  await cp(CONFIG, configDir, { recursive: true });
  const connections = join(configDir, 'connections.yaml');
  await writeFile(connections, (await readFile(connections, 'utf8')).replaceAll('__UPSTREAM_URL__', upstream.url));
  upstream.route('GET', '/rest/V1/products/search', (req) => {
    const brand = req.query.get('brand') ?? '';
    const page = Number(req.query.get('page') ?? '1');
    const size = Number(req.query.get('page_size') ?? '100');
    searches.push(`${brand}/${String(page)}`);
    if (brand === 'globex') return { status: 500, body: { message: 'zz-upstream-text' } };
    const all = CATALOG[brand] ?? [];
    const items = all.slice((page - 1) * size, page * size).map(([sku, status]) => ({ sku, status, name: `${MARKER} ${sku}`, cost: 'zz-cost' }));
    return { status: 200, body: { items, total_count: all.length } };
  });
  api = await startApi(databaseUrl, { issuer, configDir });
  await vaultOf(api).put({ ref: 'shop-token', scheme: 'bearer', secret: { token: 'e2e-only-upstream-token-reports' }, actor: 'e2e-setup' });
  alice = await tokenFor(issuer, api, 'alice-id', ['content']);
  olga = await tokenFor(issuer, api, 'olga-id', ['onlookers']);
  dev = await tokenFor(issuer, api, 'dev-id', ['developers']);
});

afterAll(async () => {
  await api.close();
  await upstream.close();
  await issuer.close();
  await postgres.stop();
  await rm(configDir, { recursive: true });
});

async function withClient<T>(token: string, fn: (client: Awaited<ReturnType<typeof connectClient>>) => Promise<T>, onCorrelation?: (id: string) => void): Promise<T> {
  const client = await connectClient({
    era: 'modern',
    baseUrls: [api.url],
    token,
    onResponse: (r) => {
      const id = r.headers.get('x-correlation-id');
      if (id !== null) onCorrelation?.(id);
    },
  });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function call(token: string, name: string, args: Record<string, unknown>): Promise<{ result: ToolResult; correlationId: string }> {
  let correlationId = '';
  const result = await withClient(token, (client) => client.callTool({ name, arguments: args }) as unknown as Promise<ToolResult>, (id) => (correlationId = id));
  return { result, correlationId };
}

const tools = (token: string) => withClient(token, async (client) => (await client.listTools()).tools);

describe('RPT-6 a report as a tool', () => {
  it('RPT-2 MCP-2 the report is listed read-only to a role that lists it, and not to one that only has the operation', async () => {
    const mine = (await tools(alice)).find((t) => t.name === REPORT);
    expect(mine).toMatchObject({ name: REPORT, title: 'Brand overview', annotations: { readOnlyHint: true } });
    expect((await tools(dev)).map((t) => t.name)).not.toContain(REPORT);
    await expect(call(dev, REPORT, { brand: 'acme' })).rejects.toThrow(`Tool ${REPORT} not found`);
  });

  it('RPT-3 RPT-5 the report is computed from the upstream, page by page, as the caller, and audited without its content', async () => {
    searches.length = 0;
    const { result, correlationId } = await call(alice, REPORT, { brand: 'acme' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      pageUrl: `${api.url}/app/reports/${REPORT}`,
      report: {
        id: REPORT,
        title: 'Brand overview',
        complete: true,
        blocks: [
          { kind: 'stat', title: 'Products', value: 3, complete: true },
          { kind: 'bars', title: 'By status', complete: true, bars: [{ label: 'draft', value: 2 }, { label: 'active', value: 1 }] },
          { kind: 'table', title: 'Drafts', complete: true, columns: ['sku', 'name'], rows: [['acme-2', `${MARKER} acme-2`], ['acme-3', `${MARKER} acme-3`]], total: 2, shown: 2 },
        ],
      },
    });
    // Pages of two until an empty one.
    expect(searches).toEqual(['acme/1', 'acme/2', 'acme/3']);
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [correlationId]);
    expect(rows.map((r) => [r.action, r.subject, r.outcome])).toEqual([
      ['policy.decision', REPORT, 'ok'],
      ['policy.decision', 'shop.search_products', 'ok'],
      ['report.viewed', REPORT, 'ok'],
      ['tool.call', REPORT, 'ok'],
    ]);
    expect(rows.every((r) => r.actor === 'alice-id')).toBe(true);
    // SEC-3: neither the input nor anything the upstream answered.
    expect(JSON.stringify(rows)).not.toContain(MARKER);
    expect(JSON.stringify(rows)).not.toContain('acme');
    // A field no block names never leaves the server.
    expect(JSON.stringify(result)).not.toContain('zz-cost');
  });

  it('RPT-4 a source with more records than it keeps is cut and the report says so', async () => {
    const { result } = await call(alice, REPORT, { brand: 'bigco' });
    const report = (result.structuredContent as { report: { complete: boolean; blocks: { complete: boolean; value?: number }[] } }).report;
    expect(report.complete).toBe(false);
    expect(report.blocks[0]).toEqual({ kind: 'stat', title: 'Products', value: 4, complete: false });
    expect(result.content[0]?.text).toContain('Brand overview (incomplete');
  });

  it('RPT-5 POL-2 SEC-1 a brand outside the caller scope denies the whole report and nothing is read', async () => {
    searches.length = 0;
    const { result, correlationId } = await call(alice, REPORT, { brand: 'initech' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ reason: 'policy_denied', source: 'products', detail: 'out_of_scope' });
    expect(searches).toEqual([]);
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [correlationId]);
    expect(rows.map((r) => [r.action, r.subject, r.outcome])).toEqual([
      ['policy.decision', REPORT, 'ok'],
      ['policy.decision', 'shop.search_products', 'denied'],
      ['tool.call', REPORT, 'error'],
    ]);
  });

  it('RPT-2 SEC-1 a role that lists the report without the grant is denied before anything is read', async () => {
    searches.length = 0;
    const { result } = await call(olga, REPORT, { brand: 'acme' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(`Denied by policy: the operation is not granted to you (rule role:onlooker/report:${REPORT})`);
    expect(searches).toEqual([]);
  });

  it('RPT-5 SEC-3 an upstream failure fails the whole report with a code and none of the upstream text', async () => {
    const { result } = await call(alice, REPORT, { brand: 'globex' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ reason: 'read_failed', source: 'products' });
    expect(JSON.stringify(result)).not.toContain('zz-upstream-text');
  });
});
