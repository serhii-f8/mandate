// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import type { AuditEventInput, ProcessDefinition, ProcessRun, ProcessStep, RateCounter, ReadPage, UpstreamReader } from '@mandate/core';
import { InMemoryAuditLog, InMemoryChangeSetRepository, InMemoryProcessRunRepository, InMemoryRateCounter } from '@mandate/testing';
import { MAX_EMPTY_CURSOR_PAGES } from '../repeated-page.js';
import { createStepAdvancer, MAX_STEP_RECORDS, ProcessRunMissingError, readStep } from './advance-step.js';

const yaml = (options: { approval?: 'always' | 'never'; callsPerMinute?: number; pageSize?: number; withoutMilestoneGrant?: boolean; expireAfterHours?: number; results?: readonly string[] } = {}): string => `version: 1
${options.results === undefined ? '' : `notifications:\n${options.results.map((id) => `  - { id: ${id}, kind: email, to: [${id}@example.test] }\n`).join('')}`}${options.expireAfterHours === undefined ? '' : `process_runs: { expire_after_hours: ${String(options.expireAfterHours)} }\n`}connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: issues.search
    connection: tracker
    risk: read
    description: Search issues.
    upstream: { method: GET, path: /issues, query: { state: { arg: state }, page: { arg: page }, limit: { arg: limit } }, response: { items: $, fields_from_arg: fields } }
    input_schema:
      type: object
      additionalProperties: false
      required: [state, fields]
      properties: { state: { type: string }, fields: { type: array, items: { type: string } }, page: { type: integer }, limit: { type: integer } }
    fields_arg: fields
    paging: { page_arg: page, page_size_arg: limit, page_size: ${String(options.pageSize ?? 2)} }
  - id: issues.milestone
    connection: tracker
    risk: read
    description: One milestone.
    upstream: { method: GET, path: /milestone, query: { name: { arg: name } } }
    input_schema: { type: object, additionalProperties: false, required: [name], properties: { name: { type: string } } }
  - id: catalog.get_products
    connection: tracker
    risk: read
    description: Products by SKU.
    upstream: { method: GET, path: /V1/products, query: { skus: { arg: skus, join: ',' }, brand: { arg: brand } }, response: { items: items, fields_from_arg: fields } }
    input_schema:
      type: object
      properties: { skus: { type: array, items: { type: string } }, brand: { type: string }, fields: { type: array, items: { type: string } } }
      required: [skus, fields]
    fields_arg: fields
  - id: catalog.update_content
    connection: tracker
    risk: write
    description: Update content.
    upstream: { method: POST, path: /async/bulk/V1/products }
    input_schema:
      type: object
      additionalProperties: false
      properties:
        brand: { type: string }
        skus: { type: array, items: { type: string } }
        changes: { type: object, properties: { name: { type: string } }, additionalProperties: false }
      required: [brand, skus, changes]
    manifest:
      id_field: sku
      ids_arg: skus
      values_arg: changes
      fields: [name]
      scope_args: { brand: brand }
      read_before: { operation: catalog.get_products, ids_arg: skus, args: { brand: { arg: brand } } }
      rollback: { strategy: replay_previous_state }
processes:
  - id: release.close
    title: Close
    input_schema: { type: object, additionalProperties: false, required: [state], properties: { state: { type: string } } }
    steps:
      - { id: declared, call: issues.search, args: { state: { input: state }, fields: [id] } }
roles:
  - id: releaser
    processes: [release.close]
${options.results === undefined ? '' : `    notify: { results: [${options.results.join(', ')}] }\n`}    ${options.callsPerMinute === undefined ? '' : `limits: { calls_per_minute: ${String(options.callsPerMinute)} }`}
    grants:
      - { operation: issues.search, scope: { state: [open, closed] } }
${options.withoutMilestoneGrant === true ? '' : '      - { operation: issues.milestone }\n'}      - { operation: catalog.update_content, scope: { brand: [acme] } }
    approval: { required: ${options.approval ?? 'always'}, steps: [{ role: lead }] }
  - id: lead
    grants: []
  # Lists the process without a grant for any operation.
  - id: onlooker
    grants: []
    processes: [release.close]
role_mapping:
  - { group: onlookers, roles: [onlooker] }
  - { group: release, roles: [releaser] }
  - { group: leads, roles: [lead] }
`;

async function config(options: Parameters<typeof yaml>[0] = {}): Promise<LoadedConfiguration> {
  const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: yaml(options) }]);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
  return loaded.configuration;
}

const RUN = '11111111-1111-4111-8111-111111111111';
const CS = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-26T10:00:30.000Z');
const HOUR = 3_600_000;
const MARKER = 'zz-marker-value';

const step = (id: string, call: string, args: ProcessStep['args'], extra: Partial<ProcessStep> = {}): ProcessStep => ({ id, call, args, require: [], submit: 'manual', ...extra });
const SEARCH = step('found', 'issues.search', { state: { input: 'state' }, fields: ['id'] });
const UPDATE = step('rename', 'catalog.update_content', { brand: 'acme', skus: { from: 'found', items: 'id' }, changes: { name: 'new' } });
const definition = (...steps: ProcessStep[]): ProcessDefinition => ({ id: 'release.close', title: 'Close', inputSchema: { type: 'object' }, steps });

class FakeReader implements UpstreamReader {
  readonly calls: { operationId: string; args: Readonly<Record<string, unknown>> }[] = [];
  constructor(private readonly answer: (operationId: string, args: Readonly<Record<string, unknown>>) => ReadPage) {}
  read(operationId: string, args: Readonly<Record<string, unknown>>): Promise<ReadPage> {
    this.calls.push({ operationId, args });
    return Promise.resolve(this.answer(operationId, args));
  }
}

const issues = (n: number, from = 1): Record<string, unknown>[] => Array.from({ length: n }, (_, i) => ({ id: String(from + i), title: `${MARKER} ${String(from + i)}`, secret: MARKER }));
/** Pages of `all` by the `page` and `limit` arguments, as a paged upstream answers. */
const paged = (all: readonly Record<string, unknown>[]) => (_: string, args: Readonly<Record<string, unknown>>): ReadPage => {
  const page = Number(args.page ?? 1);
  const limit = Number(args.limit ?? all.length);
  return { ok: true, items: all.slice((page - 1) * limit, page * limit), truncated: false };
};

interface Options {
  configuration?: LoadedConfiguration;
  steps?: ProcessStep[];
  input?: Record<string, unknown>;
  groups?: string[];
  reader?: FakeReader;
  rateCounter?: RateCounter;
  idleHours?: number;
  /** A clock the test moves; default: fixed at NOW. */
  clock?: { now: Date };
  /** TRG-2: the run was started by this trigger. */
  trigger?: string;
}

async function setup(o: Options = {}) {
  const audit = new InMemoryAuditLog();
  const clock = (): Date => o.clock?.now ?? NOW;
  const runs = new InMemoryProcessRunRepository(audit, { now: clock });
  const repository = new InMemoryChangeSetRepository(audit, undefined, { runs, now: () => NOW });
  const reader = o.reader ?? new FakeReader(paged(issues(3)));
  const started: string[] = [];
  const ensured: string[] = [];
  const signalled: string[] = [];
  const state = { configuration: o.configuration ?? (await config()), failStart: false };
  let n = 0;
  const activities = createStepAdvancer({
    runs,
    repository,
    configuration: () => state.configuration,
    audit,
    rateCounter: o.rateCounter ?? new InMemoryRateCounter(),
    readerFor: () => reader,
    starter: {
      start: (id) => {
        started.push(id);
        return state.failStart ? Promise.reject(new Error('temporal unreachable')) : Promise.resolve();
      },
    },
    ensureStarted: (id) => {
      ensured.push(id);
      return Promise.resolve();
    },
    signalRun: (id) => {
      signalled.push(id);
      return Promise.resolve();
    },
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: clock,
  });
  const at = new Date(NOW.getTime() - (o.idleHours ?? 0) * HOUR);
  const run: ProcessRun = {
    id: RUN,
    processId: 'release.close',
    definition: definition(...(o.steps ?? [SEARCH, UPDATE])),
    starter: { subject: 'alice-id', groups: o.groups ?? ['release'], clientId: 'mandate-mcp' },
    input: o.input ?? { state: 'open' },
    configHash: state.configuration.hash,
    correlationId: 'corr-run',
    status: 'running',
    cancelRequested: false,
    ...(o.trigger === undefined ? {} : { trigger: o.trigger }),
    createdAt: at,
    progressedAt: at,
  };
  await runs.create(run, { id: 'e-start', actor: 'alice-id', action: 'process.started', outcome: 'ok', correlationId: 'corr-run', details: { run_id: RUN } });
  const rows = (action: string): AuditEventInput[] => audit.events.filter((e) => e.action === action);
  const stepRow = async (position: number) => (await runs.steps(RUN))[position];
  const event = (id: string): AuditEventInput => ({ id, actor: 'system', action: 'changeset.transition', outcome: 'ok', correlationId: 'c', changesetId: CS, details: {} });
  /** What the change-set workflow does: seals the change-set with one item per SKU. */
  const prepare = async (id = CS, skus: string[] = ['1', '2', '3']): Promise<void> => {
    await repository.appendItems(id, skus.map((targetId) => ({ targetId, status: 'pending' as const, before: { name: 'old' }, after: { name: 'new' } })));
    const sealed = await repository.completePreparation(id, { status: 'prepared', hashVersion: 1, hash: 'h', stats: await repository.stats(id), preparedAt: NOW }, event(`p-${id}`));
    if (sealed === undefined) throw new Error('not sealed');
  };
  const finish = async (id = CS, written: string[] = ['1', '2', '3']): Promise<void> => {
    const status = (await repository.get(id))?.status;
    if (status === undefined) throw new Error('no change-set');
    await repository.transition(id, [status], 'executing', event(`x-${id}`));
    await repository.recordItemOutcomes(id, written.map((targetId) => ({ targetId, status: 'written' as const })));
    await repository.transition(id, ['executing'], 'completed', event(`d-${id}`));
  };
  return { activities, audit, runs, repository, reader, started, ensured, signalled, state, rows, stepRow, prepare, finish, event };
}

describe('PRC-4 a step is authorized as the starter, when it is reached', () => {
  it('PRC-4 the decision row names the starter, the operation and the correlation ID of the run', async () => {
    const t = await setup();
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(t.rows('policy.decision')).toHaveLength(1);
    expect(t.rows('policy.decision')[0]).toMatchObject({ actor: 'alice-id', clientId: 'mandate-mcp', decision: 'allow', correlationId: 'corr-run', details: { operation: 'issues.search' } });
  });

  it('PRC-4 PRC-7 a starter who lost the grant is denied: the run stops policy_denied with the decision audited and nothing later is prepared', async () => {
    const t = await setup({ groups: ['onlookers'] });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'policy_denied' });
    expect(t.rows('policy.decision')[0]).toMatchObject({ decision: 'deny' });
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'stopped', stopCode: 'policy_denied' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped', code: 'no_grant' });
    expect(t.reader.calls).toHaveLength(0);
    // Asking for the next step of an ended run prepares nothing.
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'policy_denied' });
    expect(await t.repository.ofProcessStep(RUN, 1)).toBeUndefined();
  });

  it('PRC-4 a scope the starter does not hold is denied on the real arguments', async () => {
    const t = await setup({ input: { state: 'archived' } });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'policy_denied' });
    expect(t.reader.calls).toHaveLength(0);
  });

  it('PRC-4 calls_per_minute delays a step: retry_later, the run and the step unchanged, the refusal audited', async () => {
    const t = await setup({ configuration: await config({ callsPerMinute: 1 }), steps: [SEARCH, { ...SEARCH, id: 'again' }] });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'retry_later', afterMs: 60_000 });
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'running' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'pending' });
    expect(t.rows('policy.decision').map((e) => e.decision)).toEqual(['allow', 'deny']);
  });

  it('PRC-4 a rate counter that is down fails the attempt, so it is retried; the run does not stop', async () => {
    const down: RateCounter = { hit: () => Promise.reject(new Error('db down')) };
    const t = await setup({ configuration: await config({ callsPerMinute: 1 }), rateCounter: down });
    await expect(t.activities.advanceStep(RUN, 0, CS)).rejects.toThrow('rate_limit_unavailable');
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'running' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'pending' });
  });

  it('PRC-4 a step is evaluated against the current configuration, the definition against the stored one: an operation that is gone stops the run operation_missing', async () => {
    const t = await setup();
    // The process as the configuration declares it now has other steps: those of the run are the stored ones.
    expect(t.state.configuration.processes.get('release.close')?.steps.map((s) => s.id)).toEqual(['declared']);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    // The operation of the next step is gone from the configuration that is current when it is reached.
    const current = await config();
    t.state.configuration = { ...current, policy: { ...current.policy, operations: current.policy.operations.filter((o) => o.id !== 'catalog.update_content') } };
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'operation_missing' });
    expect(await t.repository.ofProcessStep(RUN, 1)).toBeUndefined();
  });
});

describe('PRC-3 PRC-7 a run goes on only while a role of its starter lists the process', () => {
  it('PRC-3 PRC-7 a process no role of the starter lists any more stops the run policy_denied before the step, without a call', async () => {
    const t = await setup();
    t.state.configuration = { ...t.state.configuration, processGrants: new Map() };
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'policy_denied' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped', code: 'process_not_granted' });
    expect(t.reader.calls).toHaveLength(0);
  });

  it('PRC-3 PRC-7 a waiting step is stopped the same way; its change-set is left as it is', async () => {
    const t = await setup();
    await t.activities.advanceStep(RUN, 0, CS);
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    t.state.configuration = { ...t.state.configuration, processGrants: new Map() };
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'policy_denied' });
    expect((await t.repository.get(CS))?.status).toBe('prepared');
  });
});

describe('PRC-5 a walk by cursor', () => {
  const page = (items: readonly Record<string, unknown>[], nextCursor?: string, truncated = false, total?: number): ReadPage => ({ ok: true, items, truncated, ...(nextCursor === undefined ? {} : { nextCursor }), ...(total === undefined ? {} : { total }) });
  const empty = (n: number, prefix = 'e'): ReadPage[] => Array.from({ length: n }, (_, i) => page([], `${prefix}${String(i + 1)}`));
  /** Reads a step over an upstream that answers `pages` in order; a call past the last one fails the read. */
  async function walk(pages: readonly ReadPage[], args: Record<string, unknown> = { state: 'open' }, pageSize = 2) {
    const reader: FakeReader = new FakeReader(() => pages[reader.calls.length - 1] ?? { ok: false, code: 'not_scripted' });
    const read = await readStep(reader, 'issues.search', args, { cursorArg: 'cursor', pageSizeArg: 'limit', pageSize }, new Set(['id']));
    return { read, calls: reader.calls.map((c) => c.args) };
  }
  const list = (n: number) => ({ ok: true, result: { kind: 'list', items: Array.from({ length: n }, (_, i) => ({ id: String(i + 1) })) }, items: n });
  const ignored = { ok: false, stopCode: 'read_failed', code: 'paging_ignored' };

  it('PRC-5 asks for the first page without a cursor, then with the cursor of the page before, and ends on the page without one', async () => {
    const { read, calls } = await walk([page(issues(2), 'c1'), page(issues(2, 3), 'c2'), page(issues(2, 5))]);
    expect(read).toEqual(list(6));
    expect(calls).toEqual([
      { state: 'open', limit: 2 },
      { state: 'open', limit: 2, cursor: 'c1' },
      { state: 'open', limit: 2, cursor: 'c2' },
    ]);
  });

  it('PRC-5 a cursor or a page size among the arguments of the step is not sent: the walk starts at the first page', async () => {
    const { calls } = await walk([page(issues(1))], { state: 'open', cursor: 'from-the-step', limit: 99 });
    expect(calls).toEqual([{ state: 'open', limit: 2 }]);
  });

  it('PRC-5 ends on an empty page without a cursor', async () => {
    expect((await walk([page(issues(2), 'c1'), page([])])).read).toEqual(list(2));
    expect((await walk([page([])])).read).toEqual(list(0));
  });

  it('PRC-5 a short page and an empty page that answer a cursor do not end the walk', async () => {
    expect((await walk([page(issues(1), 'c1'), page([], 'c2'), page(issues(2, 2))])).read).toEqual(list(3));
  });

  it('PRC-5 a cursor equal to the one sent stops the read paging_ignored', async () => {
    const { read, calls } = await walk([page(issues(2), 'c1'), page(issues(2, 3), 'c1')]);
    expect(read).toEqual(ignored);
    expect(calls).toHaveLength(2);
  });

  it('PRC-5 five empty pages in a row that each answer a new cursor stop the read paging_ignored', async () => {
    const { read, calls } = await walk([page(issues(2), 'c1'), ...empty(MAX_EMPTY_CURSOR_PAGES), page(issues(1, 3))]);
    expect(read).toEqual(ignored);
    expect(calls).toHaveLength(1 + 5);
  });

  it('PRC-5 four empty pages followed by a full one do not stop the read, and the count starts again after it', async () => {
    expect((await walk([...empty(4), page(issues(2), 'c1'), ...empty(4, 'f'), page(issues(2, 3))])).read).toEqual(list(4));
  });

  it('PRC-5 a fifth empty page without a cursor is the end of the list', async () => {
    expect((await walk([...empty(4), page([])])).read).toEqual(list(0));
  });

  it('PRC-5 a cursor that was sent earlier in the walk stops the read paging_ignored: the upstream goes in a circle', async () => {
    const { read, calls } = await walk([page(issues(2), 'a'), page(issues(2, 3), 'b'), page(issues(2, 5), 'a'), page(issues(2, 3))]);
    expect(read).toEqual(ignored);
    expect(calls.map((c) => c.cursor)).toEqual([undefined, 'a', 'b']);
  });

  it('PRC-5 pages that look alike under different cursors are all read: short pages of records without a telling field are normal', async () => {
    const { read } = await walk([page([{ id: 'x' }], 'c1'), page([{ id: 'x' }], 'c2'), page([])]);
    expect(read).toEqual({ ok: true, result: { kind: 'list', items: [{ id: 'x' }, { id: 'x' }] }, items: 2 });
  });

  it('PRC-5 more records than a run may hold stop the read too_many_records', async () => {
    const pages = [page(issues(MAX_STEP_RECORDS), 'c1'), page(issues(1, MAX_STEP_RECORDS + 1), 'c2')];
    const { read, calls } = await walk(pages, {}, 1000);
    expect(read).toEqual({ ok: false, stopCode: 'read_truncated', code: 'too_many_records' });
    expect(calls).toHaveLength(2);
  });

  it('PRC-5 a page the upstream cut short stops the read, also when it answers a cursor: following it would skip the cut records', async () => {
    const truncated = { ok: false, stopCode: 'read_truncated', code: 'truncated' };
    expect((await walk([page(issues(2), undefined, true)])).read).toEqual(truncated);
    const cut = await walk([page(issues(2), 'c1', true), page(issues(2, 3))]);
    expect(cut.read).toEqual(truncated);
    expect(cut.calls).toHaveLength(1);
  });

  it('PRC-5 a walk that ends below the largest total the upstream named stops the read, as when next_cursor is mapped to a path the answer does not have', async () => {
    const short = { ok: false, stopCode: 'read_truncated', code: 'total_not_reached' };
    expect((await walk([page(issues(2), undefined, false, 10)])).read).toEqual(short);
    expect((await walk([page(issues(2), 'c1', false, 10), page(issues(1, 3), undefined, false, 3)])).read).toEqual(short);
  });

  it('PRC-5 a total that was reached, or that shrank to less than was read, does not stop the read', async () => {
    expect((await walk([page(issues(2), 'c1', false, 3), page(issues(1, 3), undefined, false, 3)])).read).toEqual(list(3));
    expect((await walk([page(issues(2), 'c1', false, 3), page(issues(1, 3), undefined, false, 1)])).read).toEqual(list(3));
  });

  it('PRC-5 a page that fails fails the read with its code', async () => {
    expect((await walk([page(issues(2), 'c1'), { ok: false, code: 'timeout' }])).read).toEqual({ ok: false, stopCode: 'read_failed', code: 'timeout' });
  });
});

describe('PRC-5 read steps', () => {
  it('PRC-5 PRC-7 a read whose operation no longer declares its paging, and whose items a later step takes, stops the run instead of reading one page', async () => {
    const t = await setup();
    t.state.configuration = { ...t.state.configuration, paging: new Map() };
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'read_truncated' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped', code: 'paging_undeclared' });
    expect(t.reader.calls).toHaveLength(0);
  });

  it('PRC-5 a run walks a read that pages by cursor to its end, reduced to the referenced fields', async () => {
    const answers: ReadPage[] = [{ ok: true, items: issues(2), truncated: false, nextCursor: 'c1' }, { ok: true, items: issues(1, 3), truncated: false }];
    const t = await setup({ reader: new FakeReader(() => answers.shift() ?? { ok: false, code: 'not_scripted' }) });
    t.state.configuration = { ...t.state.configuration, paging: new Map([['issues.search', { cursorArg: 'cursor', pageSizeArg: 'limit', pageSize: 2 }]]) };
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'read_done', result: { kind: 'list', items: [{ id: '1' }, { id: '2' }, { id: '3' }] } });
    // PRC-4: one step is one decision, however many pages it has.
    expect(t.rows('policy.decision')).toHaveLength(1);
  });

  it('PRC-5 a paged read is walked to its end and kept reduced to the referenced fields', async () => {
    const t = await setup({ reader: new FakeReader(paged(issues(5))) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(t.reader.calls.map((c) => [c.args.page, c.args.limit])).toEqual([[1, 2], [2, 2], [3, 2], [4, 2]]);
    expect(t.reader.calls[0]?.args).toMatchObject({ state: 'open', fields: ['id'] });
    expect(await t.stepRow(0)).toEqual({ runId: RUN, stepId: 'found', position: 0, status: 'read_done', result: { kind: 'list', items: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }, { id: '5' }] } });
  });

  it('PRC-5 an upstream that caps its pages below the declared size is still read to its end: only an empty page ends the walk', async () => {
    const all = issues(5);
    // Asked for 2 a page, the upstream gives 1, as a server-side maximum does.
    const capped = (_: string, args: Readonly<Record<string, unknown>>): ReadPage => {
      const page = Number(args.page ?? 1);
      return { ok: true, items: all.slice(page - 1, page), truncated: false };
    };
    const t = await setup({ reader: new FakeReader(capped) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(t.reader.calls.map((c) => c.args.page)).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await t.stepRow(0))?.result).toMatchObject({ kind: 'list', items: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }, { id: '5' }] });
  });

  it('PRC-5 a list that ends exactly on a page boundary ends on the empty page after it', async () => {
    const t = await setup({ reader: new FakeReader(paged(issues(4))) });
    await t.activities.advanceStep(RUN, 0, CS);
    expect(t.reader.calls).toHaveLength(3);
    expect((await t.stepRow(0))?.result).toMatchObject({ kind: 'list', items: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }] });
  });

  it('PRC-5 PRC-7 more records than a run may hold stop it read_truncated instead of acting on a part', async () => {
    const t = await setup({ configuration: await config({ pageSize: 1000 }), reader: new FakeReader(paged(issues(MAX_STEP_RECORDS + 1))) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'read_truncated' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped' });
    expect((await t.stepRow(0))?.result).toBeUndefined();
  });

  it('PRC-5 exactly the most a run may hold is kept', async () => {
    const t = await setup({ configuration: await config({ pageSize: 1000 }), reader: new FakeReader(paged(issues(MAX_STEP_RECORDS))) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
  });

  it('PRC-5 PRC-7 an upstream that ignores the page argument stops the run read_failed with the code paging_ignored instead of reading the same page to the cap', async () => {
    const reader = new FakeReader(() => ({ ok: true, items: issues(3), truncated: false }));
    const t = await setup({ reader });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'read_failed' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped', code: 'paging_ignored' });
    expect(reader.calls).toHaveLength(2);
  });

  it('PRC-5 two pages that look alike because the records asked for have no field that tells them apart are both read', async () => {
    // A read for counting, `fields: [open]`: every record of a full page is { open: true }, and so
    // is every record of the next. Equal pages prove a repeat only when a page's records differ.
    const alike = [{ open: true }, { open: true }];
    const reader = new FakeReader((_, args) => ({ ok: true, items: Number(args.page) <= 2 ? alike : [], truncated: false }));
    const t = await setup({ reader });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(reader.calls).toHaveLength(3);
  });

  it('PRC-5 PRC-7 a page the upstream cut short stops the run read_truncated', async () => {
    const t = await setup({ reader: new FakeReader(() => ({ ok: true, items: issues(2), truncated: true })) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'read_truncated' });
  });

  it('PRC-5 PRC-7 a read that fails stops the run read_failed with the fixed code only', async () => {
    const t = await setup({ reader: new FakeReader(() => ({ ok: false, code: 'upstream_error', status: 502 })) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'read_failed' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped', code: 'upstream_error' });
  });

  it('PRC-5 an operation without paging answers one record, read once, kept as a record', async () => {
    const one = step('m', 'issues.milestone', { name: 'v1' });
    const use = step('found', 'issues.search', { state: { from: 'm', value: 'state' }, fields: ['id'] });
    const reader = new FakeReader((operationId, args) => (operationId === 'issues.milestone' ? { ok: true, items: [{ name: 'v1', state: 'closed', note: MARKER }], truncated: false } : paged(issues(1))(operationId, args)));
    const t = await setup({ steps: [one, use], reader });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'read_done', result: { kind: 'record', value: { state: 'closed' } } });
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'next' });
    expect(reader.calls[1]?.args).toMatchObject({ state: 'closed' });
  });

  it('PRC-5 a step whose list is empty is skipped without a call or a decision, and the run goes on', async () => {
    const t = await setup({ reader: new FakeReader(paged([])) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    const decisions = t.rows('policy.decision').length;
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'next' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'skipped_empty', result: { kind: 'skipped' } });
    expect(t.rows('policy.decision')).toHaveLength(decisions);
    expect(await t.repository.ofProcessStep(RUN, 1)).toBeUndefined();
  });
});

describe('PRC-6 write steps', () => {
  async function atWrite(o: Options = {}) {
    const t = await setup(o);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    return t;
  }

  it('PRC-6 a write step opens an ordinary change-set with the drawn ID as the starter, starts its workflow and waits', async () => {
    const t = await atWrite();
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect(await t.repository.get(CS)).toMatchObject({ status: 'preparing', requester: 'alice-id', clientId: 'mandate-mcp', operation: 'catalog.update_content', correlationId: 'corr-run', processRun: { id: RUN, position: 1 }, args: { brand: 'acme', skus: ['1', '2', '3'], changes: { name: 'new' } } });
    expect(t.started).toEqual([CS]);
    expect(await t.stepRow(1)).toMatchObject({ status: 'waiting' });
    expect(t.rows('process.step').at(-1)).toMatchObject({ changesetId: CS, details: { step: 'rename', status: 'waiting' } });
  });

  it('PRC-6 an attempt repeated after the change-set was created finds it: no second change-set, no second decision, its workflow made sure of', async () => {
    const t = await atWrite();
    // The first attempt died after creating the change-set and before recording the step.
    await t.repository.create({ id: CS, operation: 'catalog.update_content', connection: 'tracker', requester: 'alice-id', args: {}, configHash: 'cfg', correlationId: 'corr-run', createdAt: NOW, expiresAt: new Date(NOW.getTime() + HOUR), processRun: { id: RUN, position: 1 } }, t.event('c0'));
    const decisions = t.rows('policy.decision').length;
    // The retry may even come with another drawn ID.
    expect(await t.activities.advanceStep(RUN, 1, '33333333-3333-4333-8333-333333333333')).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect(await t.repository.get('33333333-3333-4333-8333-333333333333')).toBeUndefined();
    expect(t.ensured).toEqual([CS]);
    expect(t.started).toEqual([]);
    expect(t.rows('policy.decision')).toHaveLength(decisions);
    expect(await t.stepRow(1)).toMatchObject({ status: 'waiting' });
  });

  it('PRC-6 PRC-7 a change-set whose workflow cannot be started stops the run preparation_failed', async () => {
    const t = await atWrite();
    t.state.failStart = true;
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'preparation_failed' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: 'executor_unavailable' });
  });

  it('PRC-6 submit: manual waits for the starter: nothing is submitted and no decision is written while it waits', async () => {
    const t = await atWrite();
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    const decisions = t.rows('policy.decision').length;
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect((await t.repository.get(CS))?.status).toBe('prepared');
    expect(t.rows('policy.decision')).toHaveLength(decisions);
  });

  it('PRC-6 submit: auto with approval required submits as the starter, once; an approver decides on the sealed hash', async () => {
    const t = await atWrite({ steps: [SEARCH, { ...UPDATE, submit: 'auto' }] });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect(await t.repository.get(CS)).toMatchObject({ status: 'pending_approval', awaitingRole: 'lead', submission: { actor: 'alice-id', groups: ['release'], role: 'releaser', correlationId: 'corr-run' } });
    expect(t.rows('policy.decision').at(-1)).toMatchObject({ actor: 'alice-id', decision: 'allow', changesetId: CS, subject: 'submit_for_approval', details: { operation: 'catalog.update_content' } });
    expect(t.rows('approval.requested')).toHaveLength(1);
    const decisions = t.rows('policy.decision').length;
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect(t.rows('policy.decision')).toHaveLength(decisions);
  });

  it('PRC-6 submit: auto does not submit again a change-set an approver returned, also when the first look died before it was recorded', async () => {
    const t = await atWrite({ steps: [SEARCH, { ...UPDATE, submit: 'auto' }] });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    await t.activities.advanceStep(RUN, 1, CS);
    expect(await t.repository.get(CS)).toMatchObject({ status: 'pending_approval', approvalRound: 1 });
    // The look that submitted died before it recorded that it had looked.
    await t.runs.recordStep(RUN, 'rename', ['waiting'], { status: 'waiting' }, { id: 'e-lost', actor: 'alice-id', action: 'process.step', outcome: 'ok', correlationId: 'corr-run', details: {} });
    expect(await t.stepRow(1)).not.toHaveProperty('code');
    // An approver returns it: it is the starter's again.
    await t.repository.transition(CS, ['pending_approval'], 'prepared', t.event('returned'));
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect((await t.repository.get(CS))?.status).toBe('prepared');
    expect(t.rows('approval.requested')).toHaveLength(1);
  });

  it('PRC-8 a step is not prepared after an earlier step of the run was rolled back: the run stops step_not_completed', async () => {
    const after = step('after', 'catalog.update_content', { brand: 'acme', skus: { from: 'rename', targets: 'written' }, changes: { name: 'newer' } });
    const t = await atWrite({ steps: [SEARCH, UPDATE, after] });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    await t.finish();
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'next' });
    await t.repository.transition(CS, ['completed'], 'rolling_back', t.event('rb'));
    const decisions = t.rows('policy.decision').length;
    expect(await t.activities.advanceStep(RUN, 2, '33333333-3333-4333-8333-333333333333')).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'step_not_completed' });
    expect(await t.stepRow(2)).toMatchObject({ status: 'stopped', code: 'earlier_step_not_completed' });
    expect(await t.repository.ofProcessStep(RUN, 2)).toBeUndefined();
    expect(t.rows('policy.decision')).toHaveLength(decisions);
  });

  it('TRG-2 PRC-6 a triggered run whose write needs no approval stops unconfirmed_write: nobody is there to confirm, and nothing executes', async () => {
    const t = await atWrite({ configuration: await config({ approval: 'never' }), steps: [SEARCH, { ...UPDATE, submit: 'auto' }], trigger: 'nightly' });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'unconfirmed_write' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: 'no_approval_required' });
    expect((await t.repository.get(CS))?.status).toBe('prepared');
    expect(t.rows('approval.requested')).toHaveLength(0);
  });

  it('TRG-2 PRC-6 a triggered run whose submission is refused because the change-set moved is not stopped as unconfirmed: the next look decides', async () => {
    const t = await atWrite({ steps: [SEARCH, { ...UPDATE, submit: 'auto' }], trigger: 'nightly' });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    // Another attempt submitted it between this look's read and its submission.
    const real = t.repository.submitForApproval.bind(t.repository);
    t.repository.submitForApproval = async (input) => {
      await real(input);
      return { ok: false, reason: 'not_prepared' };
    };
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect((await t.runs.get(RUN))?.status).toBe('running');
    expect((await t.repository.get(CS))?.status).toBe('pending_approval');
    // The next look finds it pending and goes on waiting.
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect((await t.runs.get(RUN))?.status).toBe('running');
  });

  it('TRG-2 PRC-6 a triggered run whose write needs approval submits it as the service account and waits', async () => {
    const t = await atWrite({ steps: [SEARCH, { ...UPDATE, submit: 'auto' }], trigger: 'nightly' });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect((await t.repository.get(CS))?.status).toBe('pending_approval');
  });

  it('PRC-6 submit: auto without approval starts nothing: the change-set stays prepared for the starter to confirm, and is looked at once', async () => {
    const t = await atWrite({ configuration: await config({ approval: 'never' }), steps: [SEARCH, { ...UPDATE, submit: 'auto' }] });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect((await t.repository.get(CS))?.status).toBe('prepared');
    expect(t.rows('approval.requested')).toHaveLength(0);
    const decisions = t.rows('policy.decision').length;
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect(t.rows('policy.decision')).toHaveLength(decisions);
  });

  it('PRC-6 PRC-7 submit: auto by a starter who lost the grant meanwhile stops the run policy_denied; the change-set is not submitted', async () => {
    const t = await atWrite({ steps: [SEARCH, { ...UPDATE, submit: 'auto' }] });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    const current = await config();
    t.state.configuration = { ...current, policy: { ...current.policy, roleMapping: [] } };
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'policy_denied' });
    expect((await t.repository.get(CS))?.status).toBe('prepared');
  });

  it('PRC-6 PRC-7 the run goes on when the change-set completed, keeping the written target IDs', async () => {
    const t = await atWrite();
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    await t.finish(CS, ['1', '3']);
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'next' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'completed', result: { kind: 'write', written: ['1', '3'] } });
    // Past the last step the run completes.
    expect(await t.activities.advanceStep(RUN, 2, CS)).toEqual({ kind: 'ended', status: 'completed' });
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'completed' });
    expect(t.rows('process.ended')).toHaveLength(1);
  });

  it('PRC-7 a waiting step whose change-set is gone stops the run step_not_completed with the code changeset_missing', async () => {
    const t = await atWrite();
    await t.activities.advanceStep(RUN, 1, CS);
    t.repository.ofProcessStep = () => Promise.resolve(undefined);
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'step_not_completed' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: 'changeset_missing' });
  });

  it('PRC-6 PRC-7 a change-set that wrote more targets than a run hands on stops the run read_truncated instead of handing on a part', async () => {
    const t = await atWrite();
    await t.activities.advanceStep(RUN, 1, CS);
    const many = Array.from({ length: 5001 }, (_, i) => String(i + 1).padStart(5, '0'));
    await t.prepare(CS, many);
    await t.finish(CS, many);
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'read_truncated' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: 'too_many_records' });
  });

  it.each([
    ['completed_with_errors', ['executing', 'completed_with_errors']],
    ['rolled_back', ['executing', 'completed', 'rolling_back', 'rolled_back']],
  ] as const)('PRC-7 PRC-8 a change-set that ended %s stops the run step_not_completed with that state as the code', async (ended, path) => {
    const t = await atWrite();
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    let from: (typeof path)[number] | 'prepared' = 'prepared';
    for (const to of path) {
      await t.repository.transition(CS, [from], to, t.event(`to-${to}`));
      from = to;
    }
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'step_not_completed' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: ended });
    expect(t.rows('process.ended').at(-1)).toMatchObject({ changesetId: CS, details: { status: 'stopped', stop_code: 'step_not_completed', step: 'rename', code: ended } });
  });

  it('PRC-7 a stop that loses the race to another end of the run changes nothing and answers how the run ended', async () => {
    const reader = new FakeReader(() => ({ ok: false, code: 'upstream_error' }));
    const t = await setup({ reader });
    const end = t.runs.end.bind(t.runs);
    // A cancel ends the run after the step read the run and before the step ends it.
    t.runs.end = async (...args: Parameters<typeof end>) => {
      await end(RUN, 'cancelled', undefined, { id: 'e-cancel', actor: 'alice-id', action: 'process.ended', outcome: 'ok', correlationId: 'corr-run', details: { run_id: RUN, status: 'cancelled' } });
      return end(...args);
    };
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'cancelled' });
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'cancelled' });
    expect((await t.stepRow(0))?.status).not.toBe('stopped');
    expect(t.rows('process.ended')).toHaveLength(1);
  });

  it('TRG-2 PRC-6 a triggered run whose write nobody can approve stops unconfirmed_write with the code approval_unroutable', async () => {
    const t = await atWrite({ steps: [SEARCH, { ...UPDATE, submit: 'auto' }], trigger: 'nightly' });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    // The loader refuses a write grant without approvers, so this cannot be configured; a rule that is
    // missing all the same must fail closed, not start the write.
    t.state.configuration = { ...t.state.configuration, approval: new Map() };
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'unconfirmed_write' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: 'approval_unroutable' });
    expect((await t.repository.get(CS))?.status).toBe('prepared');
    expect(t.rows('approval.requested')).toHaveLength(0);
  });

  it('CS-5 PRC-6 after an exclusion the run follows the derived change-set that took the step', async () => {
    const t = await atWrite({ steps: [SEARCH, { ...UPDATE, submit: 'auto' }] });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    const derived = '44444444-4444-4444-8444-444444444444';
    await t.repository.create({ id: derived, operation: 'catalog.update_content', connection: 'tracker', requester: 'alice-id', args: { brand: 'acme', skus: ['1', '2'], changes: { name: 'new' } }, configHash: 'cfg', correlationId: 'corr-x', createdAt: NOW, expiresAt: new Date(NOW.getTime() + HOUR), derivedFrom: CS }, t.event('d0'));
    await t.prepare(derived, ['1', '2']);
    expect((await t.repository.ofProcessStep(RUN, 1))?.id).toBe(derived);
    // The derived change-set is submitted as the step's holder.
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
    expect((await t.repository.get(derived))?.status).toBe('pending_approval');
    expect((await t.repository.get(CS))?.status).toBe('cancelled');
    await t.finish(derived, ['1', '2']);
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'next' });
    expect((await t.stepRow(1))?.result).toEqual({ kind: 'write', written: ['1', '2'] });
  });

  it.each(['rejected', 'expired', 'cancelled', 'failed'] as const)('PRC-7 a change-set that ended %s stops the run step_not_completed and prepares nothing later', async (status) => {
    const t = await atWrite({ steps: [SEARCH, UPDATE, { ...SEARCH, id: 'after' }] });
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    await t.repository.transition(CS, ['prepared'], status, t.event('end'));
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'step_not_completed' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: status });
    expect(await t.stepRow(2)).toMatchObject({ status: 'pending' });
  });

  /** What the execution guard does when a requirement no longer holds: it stops the run, then the change-set ends failed. */
  const guardStops = async (t: Awaited<ReturnType<typeof atWrite>>): Promise<void> => {
    await t.runs.end(RUN, 'stopped', 'requirement_failed', t.event('guard'), { stepId: 'rename', from: ['waiting'], change: { status: 'stopped', code: 'issues_still_open' } });
    await t.repository.transition(CS, ['prepared'], 'failed', t.event('end'));
  };
  const OWN_STOP = { kind: 'ended', status: 'stopped', stopCode: 'requirement_failed' };

  it('PRC-15 PRC-7 after the execution guard stopped the run, the next look reports the run\'s own stop', async () => {
    const t = await atWrite();
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    await guardStops(t);
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual(OWN_STOP);
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: 'issues_still_open' });
  });

  it('PRC-15 PRC-7 a look that began before the execution guard stopped the run reports the run\'s own stop, not step_not_completed', async () => {
    const t = await atWrite();
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    // The look has read the run as running and the step as waiting; the guard is faster than its look at the change-set.
    const ofProcessStep = t.repository.ofProcessStep.bind(t.repository);
    t.repository.ofProcessStep = async (runId, position) => {
      t.repository.ofProcessStep = ofProcessStep;
      await guardStops(t);
      return ofProcessStep(runId, position);
    };
    const ended = t.rows('process.ended').length;
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual(OWN_STOP);
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'stopped', stopCode: 'requirement_failed' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: 'issues_still_open' });
    expect(t.rows('process.ended')).toHaveLength(ended);
  });
});

describe('PRC-7 the life of a run', () => {
  it('PRC-7 a failed requirement stops the run requirement_failed with its code, before any call', async () => {
    const guarded = { ...UPDATE, require: [{ code: 'issues_still_open', require: [{ equals: [{ from: 'found', count: true }, { value: 0 }] as const }] }] };
    const t = await setup({ steps: [SEARCH, guarded] });
    await t.activities.advanceStep(RUN, 0, CS);
    const decisions = t.rows('policy.decision').length;
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'requirement_failed' });
    expect(await t.stepRow(1)).toMatchObject({ status: 'stopped', code: 'issues_still_open' });
    expect(t.rows('policy.decision')).toHaveLength(decisions);
    expect(t.rows('process.ended')[0]).toMatchObject({ actor: 'alice-id', subject: 'release.close', details: { run_id: RUN, status: 'stopped', stop_code: 'requirement_failed', step: 'rename', code: 'issues_still_open' } });
  });

  it('PRC-7 a requirement that holds lets the step run', async () => {
    const guarded = { ...UPDATE, require: [{ code: 'nothing_found', require: [{ equals: [{ from: 'found', count: true }, { value: 3 }] as const }] }] };
    const t = await setup({ steps: [SEARCH, guarded] });
    await t.activities.advanceStep(RUN, 0, CS);
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'wait', lookMs: 900_000 });
  });

  it('PRC-7 an argument that cannot be resolved stops the run invalid_arguments', async () => {
    const t = await setup({ input: {} });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'invalid_arguments' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped', code: 'reference_unresolved' });
    expect(t.rows('policy.decision')).toHaveLength(0);
  });

  it('PRC-7 arguments the operation refuses stop the run invalid_arguments, before policy', async () => {
    const t = await setup({ input: { state: 7 } });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'invalid_arguments' });
    expect(t.rows('policy.decision')).toHaveLength(0);
    expect(t.reader.calls).toHaveLength(0);
  });

  it('PRC-7 a cancel request ends the run cancelled before the next step', async () => {
    const t = await setup();
    await t.activities.advanceStep(RUN, 0, CS);
    expect(await t.runs.requestCancel(RUN)).toBe('requested');
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'cancelled' });
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'cancelled' });
    expect(await t.repository.ofProcessStep(RUN, 1)).toBeUndefined();
  });

  it('PRC-7 a run without progress for longer than process_runs.expire_after_hours stops expired', async () => {
    const t = await setup({ idleHours: 169 });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'expired' });
    expect(t.reader.calls).toHaveLength(0);
    const fresh = await setup({ idleHours: 167 });
    expect(await fresh.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
  });

  it('PRC-7 a step that is already done is not run again', async () => {
    const t = await setup();
    await t.activities.advanceStep(RUN, 0, CS);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    // One walk only: three items in pages of two, then the empty page that ends it.
    expect(t.reader.calls).toHaveLength(3);
    expect(t.rows('policy.decision')).toHaveLength(1);
  });

  it('PRC-7 an unknown run fails the attempt for good', async () => {
    const t = await setup();
    await expect(t.activities.advanceStep('99999999-9999-4999-8999-999999999999', 0, CS)).rejects.toBeInstanceOf(ProcessRunMissingError);
  });

  it('SEC-3 PRC-9 no input or argument or upstream value in any audit row of a run', async () => {
    const t = await setup({ input: { state: 'open', note: MARKER }, steps: [SEARCH, { ...UPDATE, submit: 'auto' }] });
    await t.activities.advanceStep(RUN, 0, CS);
    await t.activities.advanceStep(RUN, 1, CS);
    await t.prepare();
    await t.activities.advanceStep(RUN, 1, CS);
    await t.finish();
    await t.activities.advanceStep(RUN, 1, CS);
    await t.activities.advanceStep(RUN, 2, CS);
    const text = JSON.stringify(t.audit.events);
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain('"skus"');
    expect(t.rows('process.step').map((e) => e.details)).toEqual([
      { run_id: RUN, step: 'found', status: 'read_done', items: 3 },
      { run_id: RUN, step: 'rename', status: 'waiting' },
      { run_id: RUN, step: 'rename', status: 'waiting', submitted: true },
      { run_id: RUN, step: 'rename', status: 'completed', written: 3 },
    ]);
  });
});

describe('NTF-1 a run that ends tells the results channels of the starter\'s role', () => {
  const told = async (t: Awaited<ReturnType<typeof setup>>): Promise<string[]> => (await t.runs.outbox.listForRun(RUN)).map((row) => `${row.kind} ${row.target}`);
  const endedDetails = (t: Awaited<ReturnType<typeof setup>>): unknown => t.rows('process.ended').map((e) => e.details);

  it('NTF-1 a run stopped at a step tells each channel once, and the audit row of the end counts them', async () => {
    const guarded = { ...UPDATE, require: [{ code: 'issues_still_open', require: [{ equals: [{ from: 'found', count: true }, { value: 0 }] as const }] }] };
    const t = await setup({ configuration: await config({ results: ['ops-mail', 'release-chat'] }), steps: [SEARCH, guarded] });
    await t.activities.advanceStep(RUN, 0, CS);
    expect(await told(t)).toEqual([]);
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'requirement_failed' });
    expect(await told(t)).toEqual(['run_stopped ops-mail', 'run_stopped release-chat']);
    expect(endedDetails(t)).toEqual([{ run_id: RUN, status: 'stopped', stop_code: 'requirement_failed', step: 'rename', code: 'issues_still_open', notified: 2 }]);
    // Asking again ends nothing and tells nobody again.
    await t.activities.advanceStep(RUN, 1, CS);
    expect(await told(t)).toHaveLength(2);
  });

  it('NTF-1 a run that completes tells that it completed', async () => {
    const t = await setup({ configuration: await config({ results: ['ops-mail'] }), steps: [SEARCH] });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'ended', status: 'completed' });
    expect(await told(t)).toEqual(['run_completed ops-mail']);
    expect(endedDetails(t)).toEqual([{ run_id: RUN, status: 'completed', notified: 1 }]);
  });

  it('NTF-1 a cancelled run and an expired one are told as stopped', async () => {
    const cancelled = await setup({ configuration: await config({ results: ['ops-mail'] }) });
    await cancelled.runs.requestCancel(RUN);
    expect(await cancelled.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'cancelled' });
    expect(await told(cancelled)).toEqual(['run_stopped ops-mail']);

    const expired = await setup({ configuration: await config({ results: ['ops-mail'] }), idleHours: 169 });
    expect(await expired.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'expired' });
    expect(await told(expired)).toEqual(['run_stopped ops-mail']);
    expect(endedDetails(expired)).toEqual([{ run_id: RUN, status: 'stopped', stop_code: 'expired', notified: 1 }]);
  });

  it('NTF-1 the channels are those of the configuration that is current when the run ends; a starter whose role no longer lists the process tells nobody, and the audit row says so', async () => {
    const t = await setup({ configuration: await config({ results: ['ops-mail'] }), steps: [SEARCH] });
    await t.activities.advanceStep(RUN, 0, CS);
    t.state.configuration = { ...t.state.configuration, notify: new Map([['releaser', { approvalRequests: [], results: ['release-chat'] }]]) };
    await t.activities.advanceStep(RUN, 1, CS);
    expect(await told(t)).toEqual(['run_completed release-chat']);

    const unlisted = await setup({ configuration: await config({ results: ['ops-mail'] }), steps: [SEARCH] });
    await unlisted.activities.advanceStep(RUN, 0, CS);
    unlisted.state.configuration = { ...unlisted.state.configuration, processGrants: new Map() };
    await unlisted.activities.advanceStep(RUN, 1, CS);
    expect(await told(unlisted)).toEqual([]);
    expect(endedDetails(unlisted)).toEqual([{ run_id: RUN, status: 'completed', notified: 0 }]);
  });

  it('NTF-1 a role without channels tells nobody', async () => {
    const t = await setup({ steps: [SEARCH] });
    await t.activities.advanceStep(RUN, 0, CS);
    await t.activities.advanceStep(RUN, 1, CS);
    expect(await told(t)).toEqual([]);
    expect(endedDetails(t)).toEqual([{ run_id: RUN, status: 'completed', notified: 0 }]);
  });
});

describe('PRC-7 notifyRun', () => {
  it('PRC-7 signals the run of a change-set that is a step, and nothing for any other', async () => {
    const t = await setup();
    await t.activities.advanceStep(RUN, 0, CS);
    await t.activities.advanceStep(RUN, 1, CS);
    await t.activities.notifyRun(CS);
    expect(t.signalled).toEqual([RUN]);
    const free = '55555555-5555-4555-8555-555555555555';
    await t.repository.create({ id: free, operation: 'catalog.update_content', connection: 'tracker', requester: 'alice-id', args: {}, configHash: 'cfg', correlationId: 'c', createdAt: NOW, expiresAt: new Date(NOW.getTime() + HOUR) }, t.event('f0'));
    await t.activities.notifyRun(free);
    await t.activities.notifyRun('99999999-9999-4999-8999-999999999999');
    expect(t.signalled).toEqual([RUN]);
  });
});

describe('PRC-7 the waits a run is told to make', () => {
  it('PRC-7 the look and the rate retry come from the tuning when one is given', async () => {
    const audit = new InMemoryAuditLog();
    const runs = new InMemoryProcessRunRepository(audit);
    const repository = new InMemoryChangeSetRepository(audit, undefined, { runs, now: () => NOW });
    const configuration = await config({ callsPerMinute: 1 });
    const activities = createStepAdvancer({
      runs,
      repository,
      configuration: () => configuration,
      audit,
      rateCounter: new InMemoryRateCounter(),
      readerFor: () => new FakeReader(paged(issues(1))),
      starter: { start: () => Promise.resolve() },
      ensureStarted: () => Promise.resolve(),
      signalRun: () => Promise.resolve(),
      newId: () => '00000000-0000-4000-8000-000000000001',
      now: () => NOW,
      tuning: { lookMs: 2_000, rateRetryMs: 1_000 },
    });
    await runs.create(
      { id: RUN, processId: 'release.close', definition: definition(SEARCH, UPDATE), starter: { subject: 'alice-id', groups: ['release'] }, input: { state: 'open' }, configHash: configuration.hash, correlationId: 'c', status: 'running', cancelRequested: false, createdAt: NOW, progressedAt: NOW },
      { id: 'e', actor: 'alice-id', action: 'process.started', outcome: 'ok', correlationId: 'c', details: {} },
    );
    expect(await activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(await activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'retry_later', afterMs: 1_000 });
  });
});

describe('PRC-11 a wait step', () => {
  const SETTLE: ProcessStep = { id: 'settle', wait: { seconds: 600 }, args: {}, require: [], submit: 'manual' };
  const later = (ms: number): Date => new Date(NOW.getTime() + ms);

  it('PRC-11 starts waiting with its deadline, calls nothing, and tells the run to come back when it ends', async () => {
    const t = await setup({ steps: [SETTLE, SEARCH] });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 600_000 });
    expect(await t.stepRow(0)).toMatchObject({ status: 'waiting', result: { kind: 'wait', until: later(600_000).toISOString() } });
    expect(t.reader.calls).toHaveLength(0);
    expect(t.rows('policy.decision')).toHaveLength(0);
    expect(t.rows('process.step').at(-1)?.details).toMatchObject({ step: 'settle', status: 'waiting', seconds: 600 });
  });

  it('PRC-11 a look before the deadline waits for the rest; a look at it completes the step', async () => {
    const clock = { now: NOW };
    const t = await setup({ steps: [SETTLE, SEARCH], clock });
    await t.activities.advanceStep(RUN, 0, CS);
    clock.now = later(599_000);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 1000 });
    clock.now = later(600_000);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'completed' });
    expect((await t.stepRow(0))?.result).toBeUndefined();
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
  });

  it('PRC-11 PRC-7 a wait longer than the expiry period is not expired: it is kept alive every half period and ends on time', async () => {
    const clock = { now: NOW };
    const long: ProcessStep = { ...SETTLE, wait: { seconds: 400 * 3600 } };
    const t = await setup({ steps: [long, SEARCH], clock });
    // The default expiry is 168 hours: the run is asked back after 84.
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 84 * HOUR });
    clock.now = later(200 * HOUR);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 84 * HOUR });
    expect((await t.runs.get(RUN))?.progressedAt.getTime()).toBe(later(200 * HOUR).getTime());
    expect(await t.runs.expired(later(200 * HOUR - 168 * HOUR), 10)).toEqual([]);
    clock.now = later(400 * HOUR);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
  });

  it('PRC-11 PRC-7 a cancel request ends a waiting run at its next look', async () => {
    const t = await setup({ steps: [SETTLE, SEARCH] });
    await t.activities.advanceStep(RUN, 0, CS);
    await t.runs.requestCancel(RUN);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'cancelled' });
  });
});

describe('PRC-12 a wait_until step', () => {
  const later = (ms: number): Date => new Date(NOW.getTime() + ms);
  const GREEN: ProcessStep = {
    id: 'green',
    call: 'issues.milestone',
    args: { name: 'v1' },
    require: [{ code: 'condition', require: [{ equals: [{ from: 'green', value: 'state' }, { value: 'closed' }] }] }],
    submit: 'manual',
    poll: { everySeconds: 120, timeoutSeconds: 600 },
  };
  const USE = step('found', 'issues.search', { state: { from: 'green', value: 'state' }, fields: ['id'] });
  const milestone = (state: { value: string }) =>
    new FakeReader((operationId, args) => (operationId === 'issues.milestone' ? { ok: true, items: [{ name: 'v1', state: state.value, note: MARKER }], truncated: false } : paged(issues(1))(operationId, args)));

  it('PRC-12 reads as the starter with an audited decision, and asks to be polled again while the condition does not hold', async () => {
    const t = await setup({ steps: [GREEN, USE], reader: milestone({ value: 'open' }) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 120_000 });
    expect(await t.stepRow(0)).toMatchObject({ status: 'waiting', result: { kind: 'wait', until: later(600_000).toISOString() } });
    expect(t.rows('policy.decision')).toHaveLength(1);
    expect(t.rows('policy.decision')[0]).toMatchObject({ actor: 'alice-id', decision: 'allow', details: { operation: 'issues.milestone' } });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 120_000 });
    expect(t.rows('policy.decision')).toHaveLength(2);
  });

  it('PRC-12 completes when the condition holds and leaves the record, reduced to the referenced fields, to later steps', async () => {
    const state = { value: 'open' };
    const t = await setup({ steps: [GREEN, USE], reader: milestone(state) });
    await t.activities.advanceStep(RUN, 0, CS);
    state.value = 'closed';
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(await t.stepRow(0)).toEqual({ runId: RUN, stepId: 'green', position: 0, status: 'completed', result: { kind: 'record', value: { state: 'closed' } } });
    expect(await t.activities.advanceStep(RUN, 1, CS)).toEqual({ kind: 'next' });
    expect(t.reader.calls.at(-2)?.args).toMatchObject({ state: 'closed' });
  });

  it('PRC-12 a condition that holds at the first look completes the step at once', async () => {
    const t = await setup({ steps: [GREEN, USE], reader: milestone({ value: 'closed' }) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'next' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'completed', result: { kind: 'record', value: { state: 'closed' } } });
  });

  it('PRC-12 PRC-7 a condition that does not hold by the timeout stops the run wait_timeout; the last wait is no longer than the deadline allows', async () => {
    const clock = { now: NOW };
    const t = await setup({ steps: [GREEN, USE], reader: milestone({ value: 'open' }), clock });
    await t.activities.advanceStep(RUN, 0, CS);
    clock.now = later(540_000);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 60_000 });
    clock.now = later(600_000);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'wait_timeout' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped', code: 'condition_not_met' });
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
  });

  it('PRC-12 PRC-7 a poll interval longer than half the expiry period is cut to it, so a run that waits as declared is never taken for idle', async () => {
    const clock = { now: NOW };
    const slow: ProcessStep = { ...GREEN, poll: { everySeconds: 86_400, timeoutSeconds: 2_592_000 } };
    const t = await setup({ configuration: await config({ expireAfterHours: 12 }), steps: [slow, USE], reader: milestone({ value: 'open' }), clock });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 6 * HOUR });
    clock.now = later(6 * HOUR);
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 6 * HOUR });
    // The sweep at that moment finds nothing idle for the whole period.
    expect(await t.runs.expired(later(6 * HOUR - 12 * HOUR), 10)).toEqual([]);
    expect((await t.runs.get(RUN))?.progressedAt.getTime()).toBe(later(6 * HOUR).getTime());
  });

  it('PRC-12 PRC-4 a starter who loses the grant while waiting stops the run policy_denied at the next poll', async () => {
    const t = await setup({ steps: [GREEN, USE], reader: milestone({ value: 'open' }) });
    await t.activities.advanceStep(RUN, 0, CS);
    t.state.configuration = await config({ withoutMilestoneGrant: true });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'policy_denied' });
    expect(t.reader.calls).toHaveLength(1);
  });

  it('PRC-12 PRC-7 a poll that fails upstream stops the run read_failed instead of polling on', async () => {
    let fail = false;
    const reader = new FakeReader(() => (fail ? { ok: false, code: 'http_status' } : { ok: true, items: [{ name: 'v1', state: 'open' }], truncated: false }));
    const t = await setup({ steps: [GREEN, USE], reader });
    await t.activities.advanceStep(RUN, 0, CS);
    fail = true;
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'read_failed' });
  });

  it('PRC-12 a read that answers no record or several stops the run read_failed with the code not_one_record', async () => {
    const reader = new FakeReader(() => ({ ok: true, items: [], truncated: false }));
    const t = await setup({ steps: [GREEN, USE], reader });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'ended', status: 'stopped', stopCode: 'read_failed' });
    expect(await t.stepRow(0)).toMatchObject({ status: 'stopped', code: 'not_one_record' });
  });

  it('PRC-12 POL-4 a calls_per_minute refusal delays the poll and does not stop the run', async () => {
    const t = await setup({ configuration: await config({ callsPerMinute: 1 }), steps: [GREEN, USE], reader: milestone({ value: 'open' }) });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 120_000 });
    expect(await t.activities.advanceStep(RUN, 0, CS)).toEqual({ kind: 'retry_later', afterMs: 60_000 });
    expect((await t.runs.get(RUN))?.status).toBe('running');
  });
});
