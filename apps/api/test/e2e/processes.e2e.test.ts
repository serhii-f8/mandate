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
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processAuditEvent, type ProcessRun, type ProcessRunRepository } from '@mandate/core';
import { pageLogin, startFakeUpstream, startTestIssuer, type FakeUpstream, type StartedPostgres, type TestIssuer, type TestLoginUser } from '@mandate/testing';
import { PROCESS_RUN_REPOSITORY } from '../../src/tokens.js';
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
      // PRC-14: when the run last moved.
      progressed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as string,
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
    expect(rows.filter((r) => r.action === 'process.ended').map((r) => r.details)).toEqual([{ run_id: runId, status: 'completed', notified: 0 }]);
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
      progressed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as string,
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
    expect((await changeset(alice, prepared.id)).status).toBe('cancelled');
  });

  it('CS-5 PRC-8 on a running run the source of an exclusion is cancelled, by the requester, and can be neither submitted nor started; the derived change-set is the step', async () => {
    const { view: started } = await start(alice, BY_HAND, 'acme');
    const prepared = await stepChangeSet(alice, started.run_id, 'rename', 'prepared');
    const excluded = await call(alice, 'exclude_changeset_items', { changeset_id: prepared.id, hash: prepared.hash, exclude: ['acme-2'] });
    const derivedId = (excluded.result.structuredContent as { changeset: { id: string } }).changeset.id;
    expect((await changeset(alice, prepared.id)).status).toBe('cancelled');
    const rows = await auditRows(databaseUrl, "changeset_id = $1 AND action = 'changeset.transition'", [prepared.id]);
    expect(rows.at(-1)).toMatchObject({ actor: 'alice-id', details: { from: 'prepared', to: 'cancelled' } });

    const submitted = await call(alice, 'submit_for_approval', { changeset_id: prepared.id, hash: prepared.hash });
    expect(submitted.result.isError).toBe(true);
    expect(submitted.result.content[0]?.text).toContain(`Change-set ${prepared.id} cannot be submitted in status cancelled.`);
    const again = await call(alice, 'exclude_changeset_items', { changeset_id: prepared.id, hash: prepared.hash, exclude: ['acme-1'] });
    expect(again.result.isError).toBe(true);

    // The derived one is the step: the end of the run stops it.
    const derived = await stepChangeSet(alice, started.run_id, 'rename', 'prepared');
    expect(derived.id).toBe(derivedId);
    await call(alice, 'submit_for_approval', { changeset_id: derived.id, hash: derived.hash });
    await call(alice, 'cancel_process_run', { run_id: started.run_id });
    const decided = await approve(derived, 2);
    expect(decided.result.structuredContent).toMatchObject({ status: 'approved', start: { ok: false, reason: 'process_ended' } });
  });

  it('PRC-7 CS-5 SEC-11 a step of a cancelled run is not derived, over MCP or on the page: process_ended, and the run keeps its step', async () => {
    const { view: started } = await start(alice, BY_HAND, 'acme');
    const prepared = await stepChangeSet(alice, started.run_id, 'rename', 'prepared');
    await call(alice, 'cancel_process_run', { run_id: started.run_id });
    expect((await until(alice, started.run_id, (v) => v.status !== 'running')).status).toBe('cancelled');

    const excluded = await call(alice, 'exclude_changeset_items', { changeset_id: prepared.id, hash: prepared.hash, exclude: ['acme-2'] });
    expect(excluded.result.isError).toBe(true);
    expect(excluded.result.content[0]?.text).toContain('has ended, so it will not be executed');
    const [row] = await auditRows(databaseUrl, "correlation_id = $1 AND action = 'tool.call'", [excluded.correlationId]);
    expect(row?.details).toMatchObject({ errorCode: 'process_ended' });

    issuer.setLoginUser({ sub: 'alice-id', username: 'alice', groups: ['content'] });
    const { cookie, csrfToken } = await pageLogin(api.url, 'alice', 'unused');
    const sent = await fetch(`${api.url}/api/v1/changesets/${prepared.id}/exclusions`, {
      method: 'POST',
      headers: { cookie, origin: new URL(api.url).origin, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ hash: prepared.hash, exclude: ['acme-2'] }),
    });
    expect({ status: sent.status, body: await sent.json() }).toEqual({ status: 409, body: { error: 'process_ended' } });

    // The way out that was open: the source stays the run's step, so it does not start.
    const got = await call(alice, 'get_changeset', { changeset_id: prepared.id });
    expect(got.result.structuredContent).toMatchObject({ changeset: { status: 'prepared' }, run: { id: started.run_id, ended: true } });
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

  it('PRC-7 SEC-11 a step of a cancelled run is not started, on approval, by the requester or from the page: process_ended, still cancellable', async () => {
    const ENDED = 'The process run this change-set belongs to has ended, so it will not be executed. Cancel it, or start the process again.';
    const { view: started } = await start(alice, BY_HAND, 'acme');
    const prepared = await stepChangeSet(alice, started.run_id, 'rename', 'prepared');
    await call(alice, 'submit_for_approval', { changeset_id: prepared.id, hash: prepared.hash });
    await call(alice, 'cancel_process_run', { run_id: started.run_id });
    expect((await until(alice, started.run_id, (v) => v.status !== 'running')).status).toBe('cancelled');

    // The approval is recorded; the start it leads to is refused.
    const decided = await approve(prepared, 3);
    expect(decided.result.isError).toBeUndefined();
    expect(decided.result.structuredContent).toEqual({ changesetId: prepared.id, status: 'approved', start: { ok: false, reason: 'process_ended' } });
    expect(decided.result.content[0]?.text).toContain(ENDED);

    const submitted = await call(alice, 'submit_for_approval', { changeset_id: prepared.id, hash: prepared.hash });
    expect(submitted.result.isError).toBe(true);
    expect(submitted.result.content[0]?.text).toContain(ENDED);
    const [row] = await auditRows(databaseUrl, "correlation_id = $1 AND action = 'tool.call'", [submitted.correlationId]);
    expect(row?.details).toMatchObject({ errorCode: 'process_ended' });

    const got = await call(alice, 'get_changeset', { changeset_id: prepared.id });
    expect(got.result.structuredContent).toMatchObject({ changeset: { status: 'approved' }, run: { id: started.run_id, ended: true } });
    expect(got.result.content[0]?.text).toContain(ENDED);

    // The approver who could start it on its page is not offered the start, and a start sent anyway is a 409.
    issuer.setLoginUser({ sub: 'dave-id', username: 'dave', groups: ['content-leads'] });
    const { cookie, csrfToken } = await pageLogin(api.url, 'dave', 'unused');
    const path = `${api.url}/api/v1/changesets/${prepared.id}`;
    const detail = await (await fetch(path, { headers: { cookie } })).json();
    expect(detail).toMatchObject({ status: 'approved', run: { ended: true }, viewer: { canStart: false } });
    const sent = await fetch(`${path}/start`, {
      method: 'POST',
      headers: { cookie, origin: new URL(api.url).origin, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: '{}',
    });
    expect({ status: sent.status, body: await sent.json() }).toEqual({ status: 409, body: { error: 'process_ended' } });

    expect((await changeset(alice, prepared.id)).status).toBe('approved');
    expect((await call(alice, 'cancel_changeset', { changeset_id: prepared.id })).result.isError).toBeUndefined();
    expect((await changeset(alice, prepared.id)).status).toBe('cancelled');
  });

  it('PRC-7 SEC-11 a prepared step of a cancelled run is not submitted, over MCP or on the page: process_ended, no approver asked, and the page offers neither submit nor exclude', async () => {
    const { view: started } = await start(alice, BY_HAND, 'acme');
    const prepared = await stepChangeSet(alice, started.run_id, 'rename', 'prepared');
    issuer.setLoginUser({ sub: 'alice-id', username: 'alice', groups: ['content'] });
    const { cookie, csrfToken } = await pageLogin(api.url, 'alice', 'unused');
    const path = `${api.url}/api/v1/changesets/${prepared.id}`;
    const viewer = async (): Promise<unknown> => ((await (await fetch(path, { headers: { cookie } })).json()) as { viewer: unknown }).viewer;
    expect(await viewer()).toMatchObject({ canSubmit: true, canExclude: true });
    await call(alice, 'cancel_process_run', { run_id: started.run_id });
    expect((await until(alice, started.run_id, (v) => v.status !== 'running')).status).toBe('cancelled');
    expect(await viewer()).toMatchObject({ canSubmit: false, canExclude: false });

    const submitted = await call(alice, 'submit_for_approval', { changeset_id: prepared.id, hash: prepared.hash });
    expect(submitted.result.isError).toBe(true);
    expect(submitted.result.content[0]?.text).toContain('has ended, so it will not be executed');
    const [row] = await auditRows(databaseUrl, "correlation_id = $1 AND action = 'tool.call'", [submitted.correlationId]);
    expect(row?.details).toMatchObject({ errorCode: 'process_ended' });
    const sent = await fetch(`${path}/submit`, {
      method: 'POST',
      headers: { cookie, origin: new URL(api.url).origin, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ hash: prepared.hash }),
    });
    expect({ status: sent.status, body: await sent.json() }).toEqual({ status: 409, body: { error: 'process_ended' } });
    expect((await changeset(alice, prepared.id)).status).toBe('prepared');
    expect(await auditRows(databaseUrl, "changeset_id = $1 AND action = 'approval.requested'", [prepared.id])).toEqual([]);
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
    for (const answer of answers) expect(answer).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Process run not found. Call it again with other arguments.' }], structuredContent: { reason: 'not_found' } });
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
    expect(result.content[0]?.text).toBe('Denied by policy: the operation is not granted to you (rule role:catalog_viewer/process:catalog.name_drafts) Ask whoever administers this installation.');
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

describe('UI-11 PRC-13 the list of runs, on the pages and as a tool', () => {
  interface Row { id: string; processId: string; title: string; status: string; mine: boolean; trigger?: string; starter?: string; startedAt: string; progressedAt: string }
  interface Listed { runs: Row[]; nextCursor?: string }
  const login = async (user: TestLoginUser): Promise<string> => {
    issuer.setLoginUser(user);
    return (await pageLogin(api.url, user.username ?? user.sub, 'unused')).cookie;
  };
  const get = async (path: string, cookie?: string): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`${api.url}${path}`, { headers: cookie === undefined ? {} : { cookie } });
    const text = await response.text();
    return { status: response.status, body: text === '' ? undefined : (JSON.parse(text) as unknown) };
  };
  /** Every run the session is listed, walked page by page. */
  async function everyRun(cookie: string, query = ''): Promise<Row[]> {
    const rows: Row[] = [];
    let cursor: string | undefined;
    do {
      const answer = await get(`/api/v1/process-runs?limit=2${query}${cursor === undefined ? '' : `&cursor=${cursor}`}`, cookie);
      expect(answer.status).toBe(200);
      const page = answer.body as Listed;
      expect(page.runs.length).toBeLessThanOrEqual(2);
      rows.push(...page.runs);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return rows;
  }

  let aliceRun: string;
  let bobRun: string;
  let triggered: string;
  let cookies: { alice: string; bob: string; erin: string; dave: string; eve: string };

  beforeAll(async () => {
    aliceRun = (await start(alice, BY_HAND, 'acme')).view.run_id;
    bobRun = (await start(bob, BY_HAND, 'globex')).view.run_id;
    // A run a schedule started, as the worker stores one (TRG-2): its starter is a service account.
    triggered = randomUUID();
    const at = new Date();
    const run: ProcessRun = {
      id: triggered,
      processId: PROCESS,
      definition: { id: PROCESS, title: 'Name the drafts of a brand', inputSchema: { type: 'object' }, steps: [{ id: 'active', call: 'shop.search_products', args: {}, require: [], submit: 'manual' }] },
      starter: { subject: 'service:nightly-bot', groups: [], clientId: 'nightly-bot' },
      input: { brand: 'acme', name: MARKER },
      configHash: 'cfg',
      correlationId: `corr-${triggered}`,
      status: 'running',
      cancelRequested: false,
      createdAt: at,
      progressedAt: at,
      trigger: 'nightly',
    };
    await api.app.get<ProcessRunRepository>(PROCESS_RUN_REPOSITORY).create(run, processAuditEvent({ id: randomUUID(), action: 'process.started', actor: run.starter.subject, runId: run.id, processId: run.processId, correlationId: run.correlationId, details: { steps: 1 } }));
    cookies = {
      alice: await login({ sub: 'alice-id', username: 'alice', groups: ['content'] }),
      bob: await login({ sub: 'bob-id', username: 'bob', groups: ['content'] }),
      erin: await login({ sub: 'erin-id', username: 'erin', groups: ['viewers'] }),
      dave: await login({ sub: 'dave-id', username: 'dave', groups: ['content-leads'] }),
      eve: await login({ sub: 'eve-id', username: 'eve', groups: ['auditors'] }),
    };
  });

  afterAll(async () => {
    await call(alice, 'cancel_process_run', { run_id: aliceRun });
    await call(bob, 'cancel_process_run', { run_id: bobRun });
  });

  it('UI-11 SEC-1 each session is listed its own runs and the triggered runs of processes its roles list; an audit viewer every run, with the starter', async () => {
    const [a, b, e, d, v] = [await everyRun(cookies.alice), await everyRun(cookies.bob), await everyRun(cookies.erin), await everyRun(cookies.dave), await everyRun(cookies.eve)];
    const ids = (rows: Row[]): string[] => rows.map((row) => row.id);
    expect(ids(a)).toEqual(expect.arrayContaining([aliceRun, triggered]));
    expect(ids(a)).not.toContain(bobRun);
    expect(ids(b)).toEqual(expect.arrayContaining([bobRun, triggered]));
    expect(ids(b)).not.toContain(aliceRun);
    // erin's role lists the process of the triggered run and she started nothing.
    expect(ids(e)).toEqual([triggered]);
    // dave approves; his role lists no process.
    expect(d).toEqual([]);
    expect(ids(v)).toEqual(expect.arrayContaining([aliceRun, bobRun, triggered]));

    expect(a.find((row) => row.id === aliceRun)).toMatchObject({ processId: BY_HAND, title: 'Name the drafts of a brand, submitted by hand', status: 'running', mine: true });
    expect(a.find((row) => row.id === triggered)).toMatchObject({ processId: PROCESS, trigger: 'nightly', mine: false });
    // Newest first, and no run twice across the pages.
    expect(new Set(ids(v)).size).toBe(v.length);
    expect(v.map((row) => row.startedAt)).toEqual([...v.map((row) => row.startedAt)].sort().reverse());
    // The starter is named to a viewer of the audit log only.
    expect(v.find((row) => row.id === aliceRun)?.starter).toBe('alice-id');
    for (const row of [...a, ...b, ...e]) expect(row).not.toHaveProperty('starter');
    // SEC-3: no input in any row.
    expect(JSON.stringify([a, b, e, v])).not.toContain(MARKER);
  });

  it('UI-11 SEC-1 a run is in the list of a session exactly when its own page answers that session', async () => {
    const all = [...new Set((await everyRun(cookies.eve)).map((row) => row.id))];
    for (const [name, cookie] of Object.entries(cookies)) {
      const listed = new Set((await everyRun(cookie)).map((row) => row.id));
      for (const id of all) expect((await get(`/api/v1/process-runs/${id}`, cookie)).status, `${name} ${id}`).toBe(listed.has(id) ? 200 : 404);
    }
  });

  it('UI-11 the list is filtered by status and by process', async () => {
    const running = await everyRun(cookies.alice, '&status=running');
    expect(running.map((row) => row.id)).toEqual(expect.arrayContaining([aliceRun, triggered]));
    expect(running.every((row) => row.status === 'running')).toBe(true);
    expect((await everyRun(cookies.alice, '&status=completed')).every((row) => row.status === 'completed')).toBe(true);
    const ofProcess = await everyRun(cookies.alice, `&process=${PROCESS}`);
    expect(ofProcess.map((row) => row.id)).toContain(triggered);
    expect(ofProcess.every((row) => row.processId === PROCESS)).toBe(true);
    expect(await everyRun(cookies.alice, '&process=no.such_process')).toEqual([]);
  });

  it('SEC-11 UI-11 a malformed filter, limit or cursor, and a parameter the list does not have, are a 400; no session is a 401', async () => {
    for (const query of ['status=expired', 'limit=0', 'limit=101', 'limit=1e1', 'limit=-1', 'cursor=x', `cursor=${'A'.repeat(300)}`, 'process=No%20Such', `process=${'a'.repeat(129)}`, 'status=running&status=stopped', 'starter=alice-id']) {
      const answer = await get(`/api/v1/process-runs?${query}`, cookies.alice);
      expect(answer.status, query).toBe(400);
      expect(answer.body, query).toEqual({ error: 'bad_query' });
    }
    expect((await get('/api/v1/process-runs')).status).toBe(401);
    expect((await get('/api/v1/processes')).status).toBe(401);
  });

  it('PRC-13 list_process_runs gives a caller the runs get_process_run would show them, with the address of each page', async () => {
    expect(await toolNames(alice)).toContain('list_process_runs');
    expect(await toolNames(erin)).toContain('list_process_runs');
    expect(await toolNames(dave)).not.toContain('list_process_runs');

    const listed = async (token: string): Promise<{ run_id: string; pageUrl: string; mine: boolean; trigger?: string }[]> => {
      const rows: { run_id: string; pageUrl: string; mine: boolean; trigger?: string }[] = [];
      let cursor: string | undefined;
      do {
        const { result } = await call(token, 'list_process_runs', { limit: 2, ...(cursor === undefined ? {} : { cursor }) });
        expect(result.isError).toBeUndefined();
        const content = result.structuredContent as { runs: typeof rows; next_cursor?: string };
        rows.push(...content.runs);
        cursor = content.next_cursor;
      } while (cursor !== undefined);
      return rows;
    };
    const mine = await listed(alice);
    expect(mine.map((row) => row.run_id).sort()).toEqual((await everyRun(cookies.alice)).map((row) => row.id).sort());
    expect(mine.find((row) => row.run_id === aliceRun)).toMatchObject({ mine: true, pageUrl: expect.stringContaining(`/app/processes/${aliceRun}`) as string });
    expect(mine.find((row) => row.run_id === triggered)).toMatchObject({ mine: false, trigger: 'nightly' });
    expect((await listed(erin)).map((row) => row.run_id)).toEqual([triggered]);
    // Every run the tool lists, the single-run tool shows; one it does not list, it does not.
    for (const row of mine) expect((await call(alice, 'get_process_run', { run_id: row.run_id })).result.isError, row.run_id).toBeUndefined();
    expect((await call(alice, 'get_process_run', { run_id: bobRun })).result.isError).toBe(true);
    expect(JSON.stringify(mine)).not.toContain(MARKER);

    // MCP-2: to a caller no role of whom lists a process, the tool does not exist.
    const hidden: unknown = await call(dave, 'list_process_runs', {}).catch((e: unknown) => e);
    expect((hidden as Error).message).toContain('Tool list_process_runs not found');
    // MCP-3: an argument the schema refuses is an input error, not a query.
    for (const args of [{ limit: 51 }, { status: 'expired' }, { cursor: 'x' }, { process: PROCESS }]) expect((await call(alice, 'list_process_runs', args)).result.isError, JSON.stringify(args)).toBe(true);
  });

  it('UI-11 the processes a session may start, with what each needs; a role that lists a process it cannot start is offered none', async () => {
    const mine = await get('/api/v1/processes', cookies.alice);
    expect(mine.status).toBe(200);
    const processes = (mine.body as { processes: { id: string; title: string; description?: string; inputSchema: { required?: string[] }; triggers: unknown[] }[] }).processes;
    expect(processes.map((p) => p.id).sort()).toEqual([BY_HAND, PROCESS].sort());
    expect(processes.find((p) => p.id === PROCESS)).toMatchObject({
      title: 'Name the drafts of a brand',
      description: 'Gives every draft product of a brand one name, once the brand has no active product.',
      inputSchema: { required: ['brand', 'name'] },
      triggers: [],
    });
    // erin's role lists the process without the write of its last step (PRC-3).
    expect((await get('/api/v1/processes', cookies.erin)).body).toEqual({ processes: [] });
    expect((await get('/api/v1/processes', cookies.dave)).body).toEqual({ processes: [] });
  });

  it('UI-10 the session says whether the frame links the processes page', async () => {
    const flag = async (cookie: string): Promise<unknown> => ((await get('/api/v1/session', cookie)).body as { processes?: unknown }).processes;
    expect(await flag(cookies.alice)).toBe(true);
    expect(await flag(cookies.erin)).toBe(true);
    // An audit viewer sees every run; an approver whose role lists nothing has no page to open.
    expect(await flag(cookies.eve)).toBe(true);
    expect(await flag(cookies.dave)).toBe(false);
  });
});
