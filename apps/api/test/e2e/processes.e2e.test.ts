// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Processes end to end over the real MCP transport (PRC-3 to PRC-9, ADR 0080), against PostgreSQL
 * and a fake upstream, with the in-memory executor. A run is driven in this process by the step
 * logic the worker's activity runs (`in-process-runs.ts`); the workflow around it is tested in the
 * worker. Identities (`process-config`): alice (group `content`) may start both processes and
 * needs approval for every write; dave (`content-leads`) approves; erin (`viewers`) is listed the
 * process without the write its last step calls; bob (`content`) is another starter.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pageLogin, startFakeUpstream, startTestIssuer, type FakeUpstream, type StartedPostgres, type TestIssuer, type TestLoginUser } from '@mandate/testing';
import { auditRows, connectClient, startApi, startDatabase, tokenFor, vaultOf, type RunningApi } from './helpers.js';

const CONFIG = fileURLToPath(new URL('./fixtures/process-config', import.meta.url));
const PROCESS = 'catalog.name_drafts';
const BY_HAND = 'catalog.name_drafts_by_hand';
const MARKER = 'zz-new-name';

let postgres: StartedPostgres;
let databaseUrl: string;
let issuer: TestIssuer;
let upstream: FakeUpstream;
let api: RunningApi;
let configDir: string;
let alice: string;
let bob: string;
let dave: string;
let erin: string;
/** Every search the upstream answered, as `brand/status/page`. */
const searches: string[] = [];

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

interface StepView {
  id: string;
  status: string;
  code?: string;
  changeset_id?: string;
}

interface RunView {
  run_id: string;
  process: string;
  status: string;
  stop_code?: string;
  steps: StepView[];
}

/** acme: no active product, three drafts. globex: one active product, one draft. initech: nothing. */
const CATALOG: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  acme: { active: [], draft: ['acme-1', 'acme-2', 'acme-3'] },
  globex: { active: ['globex-1'], draft: ['globex-2'] },
};

beforeAll(async () => {
  ({ postgres, databaseUrl } = await startDatabase());
  issuer = await startTestIssuer();
  upstream = await startFakeUpstream();
  configDir = await mkdtemp(join(tmpdir(), 'mandate-processes-e2e-'));
  await cp(CONFIG, configDir, { recursive: true });
  const connections = join(configDir, 'connections.yaml');
  await writeFile(connections, (await readFile(connections, 'utf8')).replaceAll('__UPSTREAM_URL__', upstream.url));
  upstream.route('GET', '/rest/V1/products/search', (req) => {
    const brand = req.query.get('brand') ?? '';
    const status = req.query.get('status') ?? '';
    const page = Number(req.query.get('page') ?? '1');
    const size = Number(req.query.get('page_size') ?? '100');
    searches.push(`${brand}/${status}/${String(page)}`);
    const all = CATALOG[brand]?.[status] ?? [];
    const items = all.slice((page - 1) * size, page * size).map((sku) => ({ sku, brand, name: `Old ${sku}`, cost: 'zz-cost' }));
    return { status: 200, body: { items, total_count: all.length } };
  });
  upstream.route('GET', '/rest/V1/products', (req) => {
    const skus = (req.query.get('skus') ?? '').split(',');
    const items = skus.map((sku) => ({ sku, brand: req.query.get('brand') ?? 'acme', name: `Old ${sku}` }));
    return { status: 200, body: { items, total_count: items.length } };
  });
  api = await startApi(databaseUrl, { issuer, configDir });
  await vaultOf(api).put({ ref: 'shop-token', scheme: 'bearer', secret: { token: 'e2e-only-upstream-token-processes' }, actor: 'e2e-setup' });
  alice = await tokenFor(issuer, api, 'alice-id', ['content']);
  bob = await tokenFor(issuer, api, 'bob-id', ['content']);
  dave = await tokenFor(issuer, api, 'dave-id', ['content-leads']);
  erin = await tokenFor(issuer, api, 'erin-id', ['viewers']);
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

const toolNames = (token: string): Promise<string[]> => withClient(token, async (client) => (await client.listTools()).tools.map((t) => t.name));
const viewOf = (result: ToolResult): RunView => result.structuredContent as unknown as RunView;

async function look(token: string, runId: string): Promise<RunView> {
  const { result } = await call(token, 'get_process_run', { run_id: runId });
  expect(result.isError).toBeUndefined();
  return viewOf(result);
}

/** Polls `get_process_run` until `done` holds or 20 s pass; returns the last view. */
async function until(token: string, runId: string, done: (view: RunView) => boolean): Promise<RunView> {
  let view = await look(token, runId);
  for (const deadline = Date.now() + 20_000; !done(view) && Date.now() < deadline; ) {
    await sleep(100);
    view = await look(token, runId);
  }
  return view;
}

interface ChangeSetView {
  id: string;
  hash: string;
  status: string;
}

async function changeset(token: string, id: string): Promise<ChangeSetView> {
  const { result } = await call(token, 'get_changeset', { changeset_id: id });
  expect(result.isError).toBeUndefined();
  return (result.structuredContent as { changeset: ChangeSetView }).changeset;
}

/** Waits until the step holds a change-set in `status` and returns it. */
async function stepChangeSet(token: string, runId: string, step: string, status: string): Promise<ChangeSetView> {
  let last: ChangeSetView | undefined;
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
    const id = (await look(token, runId)).steps.find((s) => s.id === step)?.changeset_id;
    if (id !== undefined) {
      last = await changeset(token, id);
      if (last.status === status) return last;
    }
    await sleep(100);
  }
  throw new Error(`step ${step} never held a change-set in ${status}; last: ${JSON.stringify(last)}`);
}

async function start(token: string, process: string, brand: string): Promise<{ view: RunView; correlationId: string }> {
  const { result, correlationId } = await call(token, process, { brand, name: MARKER });
  expect(result.isError).toBeUndefined();
  return { view: viewOf(result), correlationId };
}

const approve = (c: ChangeSetView, count: number) => call(dave, 'decide_changeset', { changeset_id: c.id, decision: 'approve', hash: c.hash, count });

describe('MCP-2 PRC-3 processes in the tool list', () => {
  it('MCP-2 a process and the run tools are listed only to a caller a role of whom lists the process', async () => {
    const mine = await toolNames(alice);
    expect(mine).toEqual(expect.arrayContaining([PROCESS, BY_HAND, 'get_process_run', 'cancel_process_run']));
    const leads = await toolNames(dave);
    for (const name of [PROCESS, BY_HAND, 'get_process_run', 'cancel_process_run']) expect(leads).not.toContain(name);
    // Listed, although the start is denied: the list follows the role's `processes`.
    expect(await toolNames(erin)).toEqual(expect.arrayContaining([PROCESS, 'get_process_run']));
    expect(await toolNames(erin)).not.toContain(BY_HAND);
  });
});

describe('PRC-4 PRC-5 PRC-6 PRC-7 a run over two reads and a write with approval', () => {
  it('PRC-7 runs to completed: reads walked, the guard holds, the write submitted as the starter, approved, executed', async () => {
    searches.length = 0;
    const { view: started, correlationId } = await start(alice, PROCESS, 'acme');
    expect(started).toMatchObject({ process: PROCESS, status: 'running' });
    expect(started.steps.map((s) => s.id)).toEqual(['active', 'drafts', 'rename']);
    const runId = started.run_id;

    // PRC-6: `submit: auto` asked for approval as the starter; nothing executes unapproved.
    const pending = await stepChangeSet(alice, runId, 'rename', 'pending_approval');
    expect((await look(alice, runId)).status).toBe('running');
    // PRC-5: both reads were walked page by page (page size 2) until a page was empty.
    expect(searches).toEqual(['acme/active/1', 'acme/draft/1', 'acme/draft/2', 'acme/draft/3']);

    const decided = await approve(pending, 3);
    expect(decided.result.isError).toBeUndefined();
    const done = await until(alice, runId, (v) => v.status !== 'running');
    expect(done).toEqual({
      // PRC-7, UI-8: the address of the run's page, from the configured public URL.
      pageUrl: `${api.url}/app/processes/${runId}`,
      run_id: runId,
      process: PROCESS,
      status: 'completed',
      steps: [
        { id: 'active', status: 'read_done' },
        { id: 'drafts', status: 'read_done' },
        { id: 'rename', status: 'completed', changeset_id: pending.id },
      ],
    });
    expect((await changeset(alice, pending.id)).status).toBe('completed');

    // PRC-9: the run's rows share the correlation ID of the start; each step was decided as the starter.
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [correlationId]);
    expect(rows.filter((r) => r.action === 'process.started').map((r) => [r.actor, r.subject, r.details])).toEqual([['alice-id', PROCESS, { run_id: runId, steps: 3 }]]);
    expect(rows.filter((r) => r.action === 'process.ended').map((r) => r.details)).toEqual([{ run_id: runId, status: 'completed' }]);
    expect(rows.filter((r) => r.action === 'process.step').map((r) => [r.details.step, r.details.status])).toEqual([
      ['active', 'read_done'],
      ['drafts', 'read_done'],
      ['rename', 'waiting'],
      ['rename', 'waiting'],
      ['rename', 'completed'],
    ]);
    const decisions = rows.filter((r) => r.action === 'policy.decision');
    expect(decisions.map((r) => [r.actor, r.decision])).toEqual(Array.from({ length: 5 }, () => ['alice-id', 'allow']));
    expect(decisions.map((r) => r.details.rule)).toEqual([
      'role:content_manager/process:catalog.name_drafts',
      'role:content_manager/grant:search',
      'role:content_manager/grant:search',
      'role:content_manager/grant:own-brands',
      'role:content_manager/grant:own-brands',
    ]);
    // SEC-3: no input value and nothing a step read is in the audit.
    const audited = JSON.stringify(await auditRows(databaseUrl));
    expect(audited).not.toContain(MARKER);
    expect(audited).not.toContain('zz-cost');
  });

  it('PRC-7 a requirement that fails stops the run with its code before the write is prepared', async () => {
    const { view: started } = await start(alice, PROCESS, 'globex');
    const stopped = await until(alice, started.run_id, (v) => v.status !== 'running');
    expect(stopped).toEqual({
      // A run stopped before its write step has no change-set: this is the only link to it.
      pageUrl: expect.stringMatching(new RegExp(`/app/processes/${started.run_id}$`)) as string,
      run_id: started.run_id,
      process: PROCESS,
      status: 'stopped',
      stop_code: 'requirement_failed',
      steps: [
        { id: 'active', status: 'read_done' },
        { id: 'drafts', status: 'stopped', code: 'products_still_active' },
        { id: 'rename', status: 'pending' },
      ],
    });
  });

  it('PRC-5 a write whose list is empty is skipped and the run completes', async () => {
    const { view: started } = await start(alice, BY_HAND, 'initech');
    const done = await until(alice, started.run_id, (v) => v.status !== 'running');
    expect(done).toMatchObject({ status: 'completed', steps: [{ id: 'drafts', status: 'read_done' }, { id: 'rename', status: 'skipped_empty' }] });
  });

  it('PRC-4 a step outside the starter\'s scope stops the run policy_denied: the grant is checked on the real arguments when the step is reached', async () => {
    // The role's search grant is scoped to three brands; this input names another one.
    const { result } = await call(alice, BY_HAND, { brand: 'umbrella', name: MARKER });
    expect(result.isError).toBeUndefined();
    const stopped = await until(alice, viewOf(result).run_id, (v) => v.status !== 'running');
    expect(stopped).toMatchObject({ status: 'stopped', stop_code: 'policy_denied', steps: [{ id: 'drafts', status: 'stopped', code: 'out_of_scope' }, { id: 'rename', status: 'pending' }] });
  });
});

describe('CS-5 PRC-6 a step the starter changes by hand', () => {
  it('CS-5 PRC-6 after an exclusion the run follows the derived change-set to completed', async () => {
    const { view: started } = await start(alice, BY_HAND, 'acme');
    const runId = started.run_id;
    const prepared = await stepChangeSet(alice, runId, 'rename', 'prepared');
    // `submit: manual`: the run waits for its starter.
    expect((await look(alice, runId)).status).toBe('running');

    const excluded = await call(alice, 'exclude_changeset_items', { changeset_id: prepared.id, hash: prepared.hash, exclude: ['acme-2'] });
    expect(excluded.result.isError).toBeUndefined();
    const derivedId = (excluded.result.structuredContent as { changeset: { id: string } }).changeset.id;
    expect(derivedId).not.toBe(prepared.id);
    const derived = await stepChangeSet(alice, runId, 'rename', 'prepared');
    expect(derived.id).toBe(derivedId);

    const submitted = await call(alice, 'submit_for_approval', { changeset_id: derived.id, hash: derived.hash });
    expect(submitted.result.isError).toBeUndefined();
    expect((await approve(await stepChangeSet(alice, runId, 'rename', 'pending_approval'), 2)).result.isError).toBeUndefined();
    const done = await until(alice, runId, (v) => v.status !== 'running');
    expect(done).toMatchObject({ status: 'completed', steps: [{ id: 'drafts', status: 'read_done' }, { id: 'rename', status: 'completed', changeset_id: derivedId }] });
    // The change-set the step no longer holds is an ordinary one again.
    expect((await changeset(alice, prepared.id)).status).toBe('prepared');

  });

  it('PRC-7 a step whose change-set the starter cancels stops the run step_not_completed', async () => {
    const { view: started } = await start(alice, BY_HAND, 'acme');
    const prepared = await stepChangeSet(alice, started.run_id, 'rename', 'prepared');
    expect((await call(alice, 'cancel_changeset', { changeset_id: prepared.id })).result.isError).toBeUndefined();
    const stopped = await until(alice, started.run_id, (v) => v.status !== 'running');
    expect(stopped).toMatchObject({ status: 'stopped', stop_code: 'step_not_completed', steps: [{ id: 'drafts' }, { id: 'rename', status: 'stopped', code: 'cancelled', changeset_id: prepared.id }] });
  });

  it('CS-9 a change-set of a run cannot be put in a plan', async () => {
    const first = await start(alice, BY_HAND, 'acme');
    const second = await start(alice, BY_HAND, 'acme');
    const a = await stepChangeSet(alice, first.view.run_id, 'rename', 'prepared');
    const b = await stepChangeSet(alice, second.view.run_id, 'rename', 'prepared');
    const { result } = await call(alice, 'create_plan', { title: 'Both', changesets: [a.id, b.id] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ reason: 'in_process_run' });
    for (const run of [first, second]) await call(alice, 'cancel_process_run', { run_id: run.view.run_id });
  });
});

describe('PRC-7 cancelling and looking at a run', () => {
  it('PRC-7 the starter cancels a waiting run; its change-set stays the starter\'s', async () => {
    const { view: started } = await start(alice, BY_HAND, 'acme');
    const prepared = await stepChangeSet(alice, started.run_id, 'rename', 'prepared');
    const cancelled = await call(alice, 'cancel_process_run', { run_id: started.run_id });
    expect(cancelled.result.structuredContent).toEqual({ run_id: started.run_id, cancel: 'requested' });
    const ended = await until(alice, started.run_id, (v) => v.status !== 'running');
    expect(ended.status).toBe('cancelled');
    expect((await changeset(alice, prepared.id)).status).toBe('prepared');
    const again = await call(alice, 'cancel_process_run', { run_id: started.run_id });
    expect(again.result).toMatchObject({ isError: true, structuredContent: { reason: 'not_running' } });
  });

  it('SEC-1 SEC-11 another starter, an unknown ID and a malformed one get the same not found, for looking and for cancelling', async () => {
    const { view: started } = await start(alice, BY_HAND, 'initech');
    const answers: ToolResult[] = [];
    for (const tool of ['get_process_run', 'cancel_process_run']) {
      for (const [token, id] of [
        [bob, started.run_id],
        [alice, '99999999-9999-4999-8999-999999999999'],
        [alice, "x' OR 1=1 --"],
      ] as const) {
        answers.push((await call(token, tool, { run_id: id })).result);
      }
    }
    for (const answer of answers) expect(answer).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Process run not found.' }], structuredContent: { reason: 'not_found' } });
  });
});

describe('SEC-11 PRC-4 denials of a start', () => {
  it('SEC-11 a caller whose roles do not list the process gets tool not found, audited no_grant', async () => {
    let correlationId = '';
    const error: unknown = await withClient(dave, (client) => client.callTool({ name: PROCESS, arguments: { brand: 'acme', name: 'x' } }), (id) => (correlationId = id)).catch((e: unknown) => e);
    expect((error as Error).message).toContain(`Tool ${PROCESS} not found`);
    const rows = await auditRows(databaseUrl, "correlation_id = $1 and action = 'policy.decision'", [correlationId]);
    expect(rows.map((r) => [r.decision, r.details.reason])).toEqual([['deny', 'no_grant']]);
  });

  it('SEC-11 a role that lists the process without the operation of a step is denied, and no run exists', async () => {
    const before = (await auditRows(databaseUrl, "action = 'process.started'")).length;
    const { result, correlationId } = await call(erin, PROCESS, { brand: 'acme', name: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe('Denied by policy: the operation is not granted to you (rule role:catalog_viewer/process:catalog.name_drafts)');
    const rows = await auditRows(databaseUrl, "correlation_id = $1 and action = 'policy.decision'", [correlationId]);
    expect(rows.map((r) => [r.decision, r.details.rule, r.details.reason])).toEqual([['deny', 'role:catalog_viewer/process:catalog.name_drafts', 'no_grant']]);
    expect((await auditRows(databaseUrl, "action = 'process.started'")).length).toBe(before);
  });

  it('SEC-11 MCP-3 input the process schema refuses is an input validation error before any decision', async () => {
    const { result, correlationId } = await call(alice, PROCESS, { brand: 'acme' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(`Input validation error: Invalid arguments for tool ${PROCESS}`);
    expect(await auditRows(databaseUrl, "correlation_id = $1 and action = 'policy.decision'", [correlationId])).toEqual([]);
  });
});

describe('UI-8 APR-5 a run on the trusted pages and in the approval views', () => {
  async function login(user: TestLoginUser): Promise<string> {
    issuer.setLoginUser(user);
    return (await pageLogin(api.url, user.username ?? user.sub, 'unused')).cookie;
  }
  async function page(path: string, cookie?: string): Promise<{ status: number; body: unknown; cache: string | null }> {
    const response = await fetch(`${api.url}${path}`, { headers: cookie === undefined ? {} : { cookie } });
    const text = await response.text();
    return { status: response.status, body: text === '' ? undefined : (JSON.parse(text) as unknown), cache: response.headers.get('cache-control') };
  }

  it('UI-8 the starter and an audit viewer get the run; another user, an unknown and a malformed ID get the same 404; no session is 401', async () => {
    const { view: started } = await start(alice, BY_HAND, 'acme');
    const prepared = await stepChangeSet(alice, started.run_id, 'rename', 'prepared');
    const [aliceCookie, bobCookie, eveCookie] = [
      await login({ sub: 'alice-id', username: 'alice', groups: ['content'] }),
      await login({ sub: 'bob-id', username: 'bob', groups: ['content'] }),
      await login({ sub: 'eve-id', username: 'eve', groups: ['auditors'] }),
    ];
    const path = `/api/v1/process-runs/${started.run_id}`;
    const mine = await page(path, aliceCookie);
    expect(mine.status).toBe(200);
    expect(mine.cache).toBe('no-store');
    expect(mine.body).toMatchObject({
      id: started.run_id,
      processId: BY_HAND,
      title: 'Name the drafts of a brand, submitted by hand',
      status: 'running',
      steps: [
        { id: 'drafts', operation: 'shop.search_products', status: 'read_done' },
        { id: 'rename', operation: 'shop.update_content', status: 'waiting', changeset: { id: prepared.id, status: 'prepared', visible: true } },
      ],
    });
    // SEC-3: neither the input nor anything a step read.
    expect(JSON.stringify(mine.body)).not.toContain(MARKER);
    expect(JSON.stringify(mine.body)).not.toContain('acme-1');

    const audited = await page(path, eveCookie);
    expect(audited.status).toBe(200);
    expect(audited.body).toMatchObject({ steps: [{ id: 'drafts' }, { changeset: { id: prepared.id, visible: false } }] });

    const denied = [await page(path, bobCookie), await page('/api/v1/process-runs/99999999-9999-4999-8999-999999999999', aliceCookie), await page('/api/v1/process-runs/not-a-uuid', aliceCookie)];
    expect(denied.map((d) => d.status)).toEqual([404, 404, 404]);
    expect(new Set(denied.map((d) => JSON.stringify(d.body))).size).toBe(1);
    expect((await page(path)).status).toBe(401);

    // APR-5: the change-set of the step names its run on its page and in get_changeset.
    const block = { id: started.run_id, processId: BY_HAND, title: 'Name the drafts of a brand, submitted by hand', step: 'rename', position: 2, of: 2 };
    expect(((await page(`/api/v1/changesets/${prepared.id}`, aliceCookie)).body as { run?: unknown }).run).toEqual({ ...block, visible: true });
    const got = await call(alice, 'get_changeset', { changeset_id: prepared.id });
    expect(got.result.structuredContent?.run).toEqual(block);

    // An approver sees which run a step belongs to, in the review view, without a link to the run.
    await call(alice, 'submit_for_approval', { changeset_id: prepared.id, hash: prepared.hash });
    const review = await call(dave, 'review_changeset', { changeset_id: prepared.id });
    expect(review.result.isError).toBeUndefined();
    expect(JSON.stringify(review.result.structuredContent)).toContain(JSON.stringify({ ...block, visible: false }));
    await call(alice, 'cancel_process_run', { run_id: started.run_id });
  });
});
