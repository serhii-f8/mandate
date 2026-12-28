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
import { pageLogin, startFakeUpstream, startTestIssuer, type FakeUpstream, type StartedPostgres, type TestIssuer, type TestLoginUser } from '@mandate/testing';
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
    expect(report.blocks[0]).toEqual({ kind: 'stat', title: 'Products', value: 4, complete: false, read: 4 });
    expect(result.content[0]?.text).toContain('Brand overview (incomplete');
  });

  it('RPT-5 POL-2 SEC-1 a brand outside the caller scope denies the whole report and nothing is read', async () => {
    searches.length = 0;
    const { result, correlationId } = await call(alice, REPORT, { brand: 'initech' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ reason: 'policy_denied', source: 'products', detail: 'out_of_scope', code: 'policy_denied' });
    expect(searches).toEqual([]);
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [correlationId]);
    expect(rows.map((r) => [r.action, r.subject, r.outcome])).toEqual([
      ['policy.decision', REPORT, 'ok'],
      ['policy.decision', 'shop.search_products', 'denied'],
      // AUD-1: the refused view itself, with its code.
      ['report.viewed', REPORT, 'error'],
      ['tool.call', REPORT, 'error'],
    ]);
  });

  it('RPT-2 SEC-1 a role that lists the report without the grant is denied before anything is read', async () => {
    searches.length = 0;
    const { result } = await call(olga, REPORT, { brand: 'acme' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(`Denied by policy: the operation is not granted to you (rule role:onlooker/report:${REPORT}) Ask whoever administers this installation.`);
    expect(searches).toEqual([]);
  });

  it('RPT-5 SEC-3 an upstream failure fails the whole report with a code and none of the upstream text', async () => {
    const { result } = await call(alice, REPORT, { brand: 'globex' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ reason: 'read_failed', source: 'products' });
    expect(JSON.stringify(result)).not.toContain('zz-upstream-text');
  });
});

describe('UI-9 report pages', () => {
  interface Session {
    cookie: string;
    csrfToken: string;
  }
  async function login(user: TestLoginUser): Promise<Session> {
    issuer.setLoginUser(user);
    const { cookie, csrfToken } = await pageLogin(api.url, user.username ?? user.sub, 'unused');
    return { cookie, csrfToken };
  }
  async function get(path: string, session?: Session): Promise<{ status: number; body: unknown; cache: string | null }> {
    const response = await fetch(`${api.url}${path}`, { headers: session === undefined ? {} : { cookie: session.cookie } });
    const text = await response.text();
    return { status: response.status, body: text === '' ? undefined : (JSON.parse(text) as unknown), cache: response.headers.get('cache-control') };
  }
  async function compute(session: Session, id: string, body: unknown, headers: Record<string, string | undefined> = {}): Promise<{ status: number; body: Record<string, unknown>; correlationId: string; retryAfter: string | null }> {
    const all: Record<string, string | undefined> = { cookie: session.cookie, origin: api.url, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json', ...headers };
    const response = await fetch(`${api.url}/api/v1/reports/${id}/result`, {
      method: 'POST',
      headers: Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, correlationId: response.headers.get('x-correlation-id') ?? '', retryAfter: response.headers.get('retry-after') };
  }
  const ALICE: TestLoginUser = { sub: 'alice-id', username: 'alice', groups: ['content'] };

  it('UI-9 RPT-2 the list shows a viewer the reports a role of theirs lists, with the input schema; no session is 401', async () => {
    const mine = await get('/api/v1/reports', await login(ALICE));
    expect(mine.status).toBe(200);
    expect(mine.cache).toBe('no-store');
    expect(mine.body).toEqual({
      reports: [
        {
          id: REPORT,
          title: 'Brand overview',
          description: 'The products of a brand by status.',
          inputSchema: { type: 'object', additionalProperties: false, required: ['brand'], properties: { brand: { type: 'string', maxLength: 50 } } },
        },
      ],
    });
    expect((await get('/api/v1/reports', await login({ sub: 'dev-id', username: 'dev', groups: ['developers'] }))).body).toEqual({ reports: [] });
    expect((await get('/api/v1/reports')).status).toBe(401);
  });

  it('UI-9 SEC-1 one report is described to a viewer who is listed it; an unlisted viewer, an unknown and a malformed ID get the same 404', async () => {
    const session = await login(ALICE);
    expect(await get(`/api/v1/reports/${REPORT}`, session)).toMatchObject({ status: 200, body: { id: REPORT, title: 'Brand overview' } });
    const outsider = await login({ sub: 'dev-id', username: 'dev', groups: ['developers'] });
    const answers = [await get(`/api/v1/reports/${REPORT}`, outsider), await get('/api/v1/reports/catalog.nothing', session), await get(`/api/v1/reports/${encodeURIComponent('a b\u0000')}`, session), await get(`/api/v1/reports/${'x'.repeat(300)}`, session)];
    expect(answers.map((a) => [a.status, a.body])).toEqual(Array.from({ length: 4 }, () => [404, { error: 'not_found' }]));
    expect((await compute(outsider, REPORT, { input: { brand: 'acme' } })).status).toBe(404);
  });

  it('UI-9 RPT-6 the page answers the report the tool answers, and audits it the same way', async () => {
    const session = await login(ALICE);
    const tool = (await call(alice, REPORT, { brand: 'acme' })).result.structuredContent as { report: unknown };
    const page = await compute(session, REPORT, { input: { brand: 'acme' } });
    expect(page.status).toBe(200);
    expect(page.body).toEqual({ report: tool.report });
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [page.correlationId]);
    expect(rows.map((r) => [r.action, r.subject, r.outcome, r.actor])).toEqual([
      ['policy.decision', REPORT, 'ok', 'alice-id'],
      ['policy.decision', 'shop.search_products', 'ok', 'alice-id'],
      ['report.viewed', REPORT, 'ok', 'alice-id'],
    ]);
    expect(JSON.stringify(rows)).not.toContain(MARKER);
    expect(JSON.stringify(rows)).not.toContain('acme');
  });

  it('SEC-8 computing a report without the CSRF token or from another origin is 403 csrf and reads nothing', async () => {
    const session = await login(ALICE);
    searches.length = 0;
    expect(await compute(session, REPORT, { input: { brand: 'acme' } }, { 'x-csrf-token': undefined })).toMatchObject({ status: 403, body: { error: 'csrf' } });
    expect(await compute(session, REPORT, { input: { brand: 'acme' } }, { origin: 'http://evil.example' })).toMatchObject({ status: 403, body: { error: 'csrf' } });
    expect(searches).toEqual([]);
  });

  it.each([
    ['a body that is not an object', [1], 'invalid_body'],
    ['no input', {}, 'invalid_body'],
    ['an input that is not an object', { input: [1] }, 'invalid_body'],
    ['an input the report schema refuses', { input: { brand: 5 } }, 'invalid_input'],
    ['an input with a property the report does not have', { input: { brand: 'acme', extra: 1 } }, 'invalid_input'],
  ])('UI-9 %s is 400 and reads nothing', async (_name, body, error) => {
    const session = await login(ALICE);
    searches.length = 0;
    expect(await compute(session, REPORT, body)).toMatchObject({ status: 400, body: { error } });
    expect(searches).toEqual([]);
  });

  it('RPT-5 SEC-1 a denied source is 403 policy_denied with nothing partial; a role without the grant is denied before anything is read', async () => {
    const session = await login(ALICE);
    searches.length = 0;
    expect(await compute(session, REPORT, { input: { brand: 'initech' } })).toMatchObject({ status: 403, body: { error: 'policy_denied', source: 'products', detail: 'out_of_scope' } });
    const olgaSession = await login({ sub: 'olga-id', username: 'olga', groups: ['onlookers'] });
    const denied = await compute(olgaSession, REPORT, { input: { brand: 'acme' } });
    expect(denied).toMatchObject({ status: 403, body: { error: 'policy_denied' } });
    expect(denied.body).not.toHaveProperty('report');
    expect(searches).toEqual([]);
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [denied.correlationId]);
    expect(rows.map((r) => [r.action, r.subject, r.outcome])).toEqual([['policy.decision', REPORT, 'denied']]);
  });

  it('RPT-5 SEC-3 a failed read is 502 read_failed with a code and none of the upstream text', async () => {
    const answer = await compute(await login(ALICE), REPORT, { input: { brand: 'globex' } });
    expect(answer).toMatchObject({ status: 502, body: { error: 'read_failed', source: 'products' } });
    expect(JSON.stringify(answer.body)).not.toContain('zz-upstream-text');
    // AUD-1: a failed view is on record with its code, and nothing of the upstream's text.
    const rows = await auditRows(databaseUrl, "correlation_id = $1 and action = 'report.viewed'", [answer.correlationId]);
    expect(rows.map((r) => [r.subject, r.outcome, (r.details as { code?: string }).code])).toEqual([[REPORT, 'error', 'read_failed']]);
    expect(JSON.stringify(rows)).not.toContain('zz-upstream-text');
  });

  it('POL-4 over calls_per_minute the page answers 429 with retry-after and reads nothing more', async () => {
    const session = await login({ sub: 'busy-id', username: 'busy', groups: ['content'] });
    let limited: Awaited<ReturnType<typeof compute>> | undefined;
    // The role allows 30 calls a minute; each view of the report is one call of its source. Twice
    // that, so a minute that turns during the loop does not hide the limit.
    for (let i = 0; i < 63 && limited === undefined; i++) {
      const answer = await compute(session, REPORT, { input: { brand: 'acme' } });
      if (answer.status !== 200) limited = answer;
    }
    expect(limited).toMatchObject({ status: 429, body: { error: 'rate_limited' } });
    expect(Number(limited?.retryAfter)).toBeGreaterThan(0);
    expect(Number(limited?.retryAfter)).toBeLessThanOrEqual(60);
  });

  it('RPT-8 RPT-4 a table of a report over an upstream is downloaded too, and a source that was cut says so in a header and in the last line', async () => {
    const session = await login(ALICE);
    const post = async (brand: string) => {
      const response = await fetch(`${api.url}/api/v1/reports/${REPORT}/export`, {
        method: 'POST',
        headers: { cookie: session.cookie, origin: api.url, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' },
        body: JSON.stringify({ input: { brand }, block: 2 }),
      });
      return { status: response.status, complete: response.headers.get('mandate-report-complete'), lines: Buffer.from(await response.arrayBuffer()).toString('utf8').split('\r\n').filter((line) => line !== ''), correlationId: response.headers.get('x-correlation-id') ?? '' };
    };
    const whole = await post('acme');
    expect([whole.status, whole.complete]).toEqual([200, 'true']);
    expect(whole.lines).toEqual(['\uFEFF"sku","name"', `"acme-2","${MARKER} acme-2"`, `"acme-3","${MARKER} acme-3"`]);
    const cut = await post('bigco');
    expect([cut.status, cut.complete]).toEqual([200, 'false']);
    expect(cut.lines.at(-1)).toBe('"Incomplete: only the first 4 records of the source were read"');
    // A source that fails sends a code and no file.
    const failed = await post('globex');
    expect([failed.status, failed.complete]).toEqual([502, null]);
    expect(failed.lines.join('')).not.toContain('zz-upstream-text');
    const rows = await auditRows(databaseUrl, 'correlation_id = $1 and action = $2', [failed.correlationId, 'report.exported']);
    expect(rows.map((r) => [r.outcome, r.details])).toEqual([['error', { code: 'read_failed', source: 'products', reason: expect.any(String) as string, block: 2 }]]);
  });
});

