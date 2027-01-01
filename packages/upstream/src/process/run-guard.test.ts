// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import type { AuditEventInput, ChangeSetRecord, ProcessRequirement, ProcessRun, ProcessStep, RateCounter, ReadPage, StepResult } from '@mandate/core';
import { InMemoryAuditLog, InMemoryChangeSetRepository, InMemoryProcessRunRepository, InMemoryRateCounter } from '@mandate/testing';
import { MAX_STEP_RECORDS } from './advance-step.js';
import { createRunGuard, RunGuardReadError } from './run-guard.js';

const yaml = (options: { callsPerMinute?: number; results?: boolean }): string => `version: 1
${options.results === true ? 'notifications:\n  - { id: ops, kind: email, to: [ops@example.test] }\n' : ''}connections:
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
    paging: { page_arg: page, page_size_arg: limit, page_size: 50 }
  - id: issues.milestone
    connection: tracker
    risk: read
    description: One milestone.
    upstream: { method: GET, path: /milestone, query: { name: { arg: name } } }
    input_schema: { type: object, additionalProperties: false, required: [name], properties: { name: { type: string } } }
  - id: issues.get_many
    connection: tracker
    risk: read
    description: Issues by ID.
    upstream: { method: GET, path: /issues/many, query: { ids: { arg: ids, join: ',' } }, response: { items: $, fields_from_arg: fields } }
    input_schema: { type: object, required: [ids, fields], properties: { ids: { type: array, items: { type: string } }, fields: { type: array, items: { type: string } } } }
    fields_arg: fields
  - id: issues.close
    connection: tracker
    risk: write
    description: Close issues.
    upstream: { method: POST, path: /close }
    input_schema:
      type: object
      additionalProperties: false
      required: [ids, changes]
      properties: { ids: { type: array, items: { type: string } }, changes: { type: object, additionalProperties: false, properties: { state: { type: string } } } }
    manifest:
      id_field: id
      ids_arg: ids
      values_arg: changes
      fields: [state]
      read_before: { operation: issues.get_many, ids_arg: ids }
      rollback: { strategy: replay_previous_state }
processes:
  - id: release.close
    title: Close
    input_schema: { type: object, additionalProperties: false, required: [name], properties: { name: { type: string } } }
    steps:
      - { id: milestone, call: issues.milestone, args: { name: { input: name } } }
roles:
  - id: releaser
    processes: [release.close]
${options.results === true ? '    notify: { results: [ops] }\n' : ''}${options.callsPerMinute === undefined ? '' : `    limits: { calls_per_minute: ${String(options.callsPerMinute)} }\n`}    grants:
      - { operation: issues.search, scope: { state: [open, closed] } }
      - { operation: issues.milestone }
      - { operation: issues.close }
    approval: { required: never }
role_mapping:
  - { group: release, roles: [releaser] }
`;

async function config(options: Parameters<typeof yaml>[0] = {}): Promise<LoadedConfiguration> {
  const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: yaml(options) }]);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
  return loaded.configuration;
}

/** The configuration with one read operation changed or, without `change`, gone. */
function withOperation(configuration: LoadedConfiguration, id: string, change?: { readonly risk: 'write' }): LoadedConfiguration {
  const operations = configuration.policy.operations.flatMap((o) => (o.id !== id ? [o] : change === undefined ? [] : [{ ...o, ...change }]));
  return { ...configuration, policy: { ...configuration.policy, operations } };
}

const RUN = '11111111-1111-4111-8111-111111111111';
const CS = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-28T10:00:30.000Z');
const MARKER = 'zz-marker-value';

const step = (id: string, call: string, args: ProcessStep['args'], extra: Partial<ProcessStep> = {}): ProcessStep => ({ id, call, args, require: [], submit: 'manual', ...extra });
const NONE_OPEN: ProcessRequirement = { code: 'issues_still_open', require: [{ equals: [{ from: 'open', count: true }, { value: 0 }] }] };
const NOT_RELEASED: ProcessRequirement = { code: 'already_released', require: [{ equals: [{ from: 'milestone', value: 'state' }, { value: 'open' }] }] };
const OPEN = step('open', 'issues.search', { state: { input: 'state' }, fields: ['id'] });
const MILESTONE = step('milestone', 'issues.milestone', { name: { input: 'name' } });
const close = (...require: ProcessRequirement[]): ProcessStep => step('close', 'issues.close', { ids: ['m1'], changes: { state: 'closed' } }, { require });

const EMPTY: StepResult = { kind: 'list', items: [] };
const RELEASE: StepResult = { kind: 'record', value: { state: 'open' } };

type Answer = (operationId: string, args: Readonly<Record<string, unknown>>) => ReadPage;
const page = (items: readonly Record<string, unknown>[], truncated = false): ReadPage => ({ ok: true, items, truncated });
/** What the upstream holds now: open issues, page by page, and one milestone. */
const upstream =
  (open: readonly Record<string, unknown>[] = [], milestone: Record<string, unknown> = { state: 'open', secret: MARKER }): Answer =>
  (operationId, args) => {
    if (operationId === 'issues.milestone') return page([milestone]);
    const size = Number(args.limit);
    return page(open.slice((Number(args.page) - 1) * size, Number(args.page) * size));
  };

interface Options {
  configuration?: LoadedConfiguration;
  /** The last step is the write whose change-set executes. */
  steps?: ProcessStep[];
  /** What the steps before it left when they were done. */
  results?: StepResult[];
  answer?: Answer;
  groups?: string[];
  input?: Record<string, unknown>;
  rateCounter?: RateCounter;
}

async function setup(o: Options = {}) {
  const audit = new InMemoryAuditLog();
  const runs = new InMemoryProcessRunRepository(audit, { now: () => NOW });
  const repository = new InMemoryChangeSetRepository(audit, undefined, { runs, now: () => NOW });
  const configuration = o.configuration ?? (await config());
  const steps = o.steps ?? [OPEN, MILESTONE, close(NONE_OPEN, NOT_RELEASED)];
  const position = steps.length - 1;
  const event = (id: string, action: AuditEventInput['action'] = 'process.step'): AuditEventInput => ({ id, actor: 'system', action, outcome: 'ok', correlationId: 'c', details: {} });
  const run: ProcessRun = {
    id: RUN,
    processId: 'release.close',
    definition: { id: 'release.close', title: 'Close', inputSchema: { type: 'object' }, steps },
    starter: { subject: 'alice-id', groups: o.groups ?? ['release'], clientId: 'mandate-mcp' },
    input: o.input ?? { state: 'open', name: MARKER },
    configHash: configuration.hash,
    correlationId: 'corr-run',
    status: 'running',
    cancelRequested: false,
    createdAt: NOW,
    progressedAt: NOW,
  };
  await runs.create(run, event('e-start', 'process.started'));
  for (const [at, result] of (o.results ?? [EMPTY, RELEASE]).entries()) {
    await runs.recordStep(RUN, steps[at]?.id ?? '', ['pending'], { status: result.kind === 'write' ? 'completed' : 'read_done', result }, event(`s-${String(at)}`));
  }
  await runs.recordStep(RUN, 'close', ['pending'], { status: 'waiting' }, event('s-close'));
  const create = (id: string, processRun?: ChangeSetRecord['processRun']): Promise<ChangeSetRecord> =>
    repository.create(
      { id, operation: 'issues.close', connection: 'tracker', requester: 'alice-id', args: {}, configHash: 'cfg', correlationId: 'corr-run', createdAt: NOW, expiresAt: new Date(NOW.getTime() + 3_600_000), ...(processRun === undefined ? {} : { processRun }) },
      event(`c-${id}`, 'changeset.transition'),
    );
  const changeset = await create(CS, { id: RUN, position });
  const calls: { operationId: string; args: Readonly<Record<string, unknown>> }[] = [];
  const readers: string[] = [];
  const state = { answer: o.answer ?? upstream(), configuration, beats: 0 };
  let n = 0;
  const guard = createRunGuard({
    runs,
    repository,
    readerFor: (_, correlationId) => {
      readers.push(correlationId);
      return {
        read: (operationId, args) => {
          calls.push({ operationId, args });
          return Promise.resolve(state.answer(operationId, args));
        },
      };
    },
    audit,
    rateCounter: o.rateCounter ?? new InMemoryRateCounter(),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => NOW,
    heartbeat: () => {
      state.beats += 1;
    },
  });
  return {
    check: (cs: ChangeSetRecord = changeset) => guard(state.configuration).check(cs),
    rows: (action: string): AuditEventInput[] => audit.events.filter((e) => e.action === action),
    stepRow: async () => (await runs.steps(RUN))[position],
    audit, runs, repository, changeset, create, calls, readers, state, event,
  };
}

describe('PRC-15 the guards of a run step are asked again before its first write', () => {
  it('PRC-15 every requirement holds over what is read now: ok, each read audited as the starter, the run unchanged', async () => {
    const t = await setup();
    const before = [await t.runs.get(RUN), await t.runs.steps(RUN)];
    expect(await t.check()).toEqual({ ok: true });
    expect(t.rows('policy.decision')).toHaveLength(2);
    expect(t.rows('policy.decision').map((e) => e.details)).toMatchObject([{ operation: 'issues.search' }, { operation: 'issues.milestone' }]);
    for (const row of t.rows('policy.decision')) expect(row).toMatchObject({ actor: 'alice-id', clientId: 'mandate-mcp', decision: 'allow', correlationId: 'corr-run' });
    expect(new Set(t.readers)).toEqual(new Set(['corr-run']));
    expect(t.state.beats).toBe(t.calls.length);
    expect(t.rows('process.ended')).toHaveLength(0);
    // The stored results stay: later steps were declared against the first read.
    expect([await t.runs.get(RUN), await t.runs.steps(RUN)]).toEqual(before);
  });

  it('PRC-15 NTF-1 a list that gained an item stops the run at the step with the code of the requirement, and its targets are told', async () => {
    const t = await setup({ configuration: await config({ results: true }), answer: upstream([{ id: MARKER }]) });
    expect(await t.check()).toEqual({ ok: false, outcome: 'requirement_failed' });
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'stopped', stopCode: 'requirement_failed' });
    expect(await t.stepRow()).toMatchObject({ status: 'stopped', code: 'issues_still_open' });
    expect(t.rows('process.ended')).toHaveLength(1);
    expect(t.rows('process.ended')[0]).toMatchObject({
      actor: 'alice-id',
      clientId: 'mandate-mcp',
      correlationId: 'corr-run',
      changesetId: CS,
      details: { status: 'stopped', stop_code: 'requirement_failed', step: 'close', code: 'issues_still_open', notified: 1 },
    });
    expect((await t.runs.outbox.listForRun(RUN)).map((row) => `${row.kind} ${row.target}`)).toEqual(['run_stopped ops']);
  });

  it('PRC-15 a value that changed fails its own requirement', async () => {
    const t = await setup({ answer: upstream([], { state: 'closed' }) });
    expect(await t.check()).toEqual({ ok: false, outcome: 'requirement_failed' });
    expect(await t.stepRow()).toMatchObject({ code: 'already_released' });
  });

  it('PRC-15 the whole list is walked, not its first page', async () => {
    const wanted: ProcessRequirement = { code: 'gone', require: [{ in: { input: 'id' }, of: { from: 'open', items: 'id' } }] };
    const all = Array.from({ length: 60 }, (_, i) => ({ id: String(i) }));
    const t = await setup({ steps: [OPEN, close(wanted)], results: [{ kind: 'list', items: [{ id: '59' }] }], input: { state: 'open', id: '59' }, answer: upstream(all) });
    expect(await t.check()).toEqual({ ok: true });
    expect(t.calls.map((c) => c.args.page)).toEqual([1, 2, 3]);
    expect(t.rows('policy.decision')).toHaveLength(1);
  });

  it('PRC-15 POL-6 a starter who lost the grant of a read: policy_denied, nothing read, the run stopped', async () => {
    const t = await setup({ groups: ['nobody'] });
    expect(await t.check()).toEqual({ ok: false, outcome: 'policy_denied' });
    expect(t.calls).toHaveLength(0);
    expect(t.rows('policy.decision')).toHaveLength(1);
    expect(t.rows('policy.decision')[0]).toMatchObject({ decision: 'deny' });
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'stopped', stopCode: 'policy_denied' });
    expect(await t.stepRow()).toMatchObject({ status: 'stopped', code: 'no_grant' });
  });

  it('PRC-15 arguments the operation no longer accepts are refused as policy_denied', async () => {
    const t = await setup({ input: { state: 'open', name: 7 } });
    expect(await t.check()).toEqual({ ok: false, outcome: 'policy_denied' });
    expect(await t.stepRow()).toMatchObject({ code: 'invalid_arguments' });
  });

  it('PRC-15 a reference in the arguments of a read that does not resolve is refused as policy_denied', async () => {
    const t = await setup({ input: { state: 'open' } });
    expect(await t.check()).toEqual({ ok: false, outcome: 'policy_denied' });
    expect(await t.stepRow()).toMatchObject({ code: 'reference_unresolved' });
  });

  it.each([
    ['is gone', undefined],
    ['is no longer a read', { risk: 'write' as const }],
  ])('PRC-15 a source whose operation %s: the run stops operation_missing, the answer is policy_denied, also when asked again', async (_, change) => {
    const t = await setup({ configuration: withOperation(await config(), 'issues.search', change) });
    expect(await t.check()).toEqual({ ok: false, outcome: 'policy_denied' });
    expect(t.calls).toHaveLength(0);
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'stopped', stopCode: 'operation_missing' });
    expect(await t.check()).toEqual({ ok: false, outcome: 'policy_denied' });
    expect(t.rows('process.ended')).toHaveLength(1);
  });

  it('PRC-15 PRC-5 a read the upstream cut short: read_truncated', async () => {
    const t = await setup({ answer: () => page([], true) });
    expect(await t.check()).toEqual({ ok: false, outcome: 'read_truncated' });
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'stopped', stopCode: 'read_truncated' });
    expect(await t.stepRow()).toMatchObject({ code: 'truncated' });
  });

  it('PRC-15 PRC-5 more records than a run keeps: read_truncated', async () => {
    const t = await setup({ answer: upstream(Array.from({ length: MAX_STEP_RECORDS + 1 }, (_, i) => ({ id: String(i) }))) });
    expect(await t.check()).toEqual({ ok: false, outcome: 'read_truncated' });
    expect(await t.stepRow()).toMatchObject({ code: 'too_many_records' });
  });

  it('PRC-15 PRC-5 a list whose operation no longer declares its paging is not taken for the whole list', async () => {
    const configuration = await config();
    const t = await setup({ configuration: { ...configuration, paging: new Map() } });
    expect(await t.check()).toEqual({ ok: false, outcome: 'read_truncated' });
    expect(await t.stepRow()).toMatchObject({ code: 'paging_undeclared' });
    expect(t.calls).toHaveLength(0);
  });

  it('PRC-15 PRC-5 a guard over a read that pages by cursor walks the whole list', async () => {
    const configuration = await config();
    const t = await setup({
      configuration: { ...configuration, paging: new Map([['issues.search', { cursorArg: 'cursor', pageSizeArg: 'limit', pageSize: 50 }]]) },
      // Nothing on the first page, one open issue on the page its cursor leads to.
      answer: (operationId, args) => (operationId === 'issues.milestone' ? page([{ state: 'open' }]) : args.cursor === 'c1' ? page([{ id: '7' }]) : { ...page([]), nextCursor: 'c1' }),
    });
    expect(await t.check()).toEqual({ ok: false, outcome: 'requirement_failed' });
    expect(await t.stepRow()).toMatchObject({ code: 'issues_still_open' });
    expect(t.calls.filter((c) => c.operationId === 'issues.search').map((c) => [c.args.cursor, c.args.limit])).toEqual([[undefined, 50], ['c1', 50]]);
  });

  it('PRC-15 PRC-5 a guard read whose cursor does not move is thrown, so it is retried', async () => {
    const configuration = await config();
    const t = await setup({
      configuration: { ...configuration, paging: new Map([['issues.search', { cursorArg: 'cursor', pageSizeArg: 'limit', pageSize: 50 }]]) },
      answer: () => ({ ...page([]), nextCursor: 'c1' }),
    });
    await expect(t.check()).rejects.toThrow('guard read: paging_ignored');
    expect(t.calls).toHaveLength(2);
  });

  it('PRC-15 a read that fails is thrown, so it is retried: the run stays running and the next check decides', async () => {
    const t = await setup({ answer: () => ({ ok: false, code: 'upstream_unavailable' }) });
    await expect(t.check()).rejects.toThrow(RunGuardReadError);
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'running' });
    expect(await t.stepRow()).toMatchObject({ status: 'waiting' });
    t.state.answer = upstream();
    expect(await t.check()).toEqual({ ok: true });
  });

  it('PRC-15 POL-4 a rate limited read is thrown, so it is retried: the run stays running', async () => {
    const t = await setup({ configuration: await config({ callsPerMinute: 1 }) });
    await expect(t.check()).rejects.toThrow(RunGuardReadError);
    expect(t.rows('policy.decision').map((e) => e.decision)).toEqual(['allow', 'deny']);
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'running' });
  });

  it('PRC-15 a rate counter that is down fails the attempt, not the run', async () => {
    const t = await setup({ configuration: await config({ callsPerMinute: 9 }), rateCounter: { hit: () => Promise.reject(new Error('db down')) } });
    await expect(t.check()).rejects.toThrow(RunGuardReadError);
    expect(t.calls).toHaveLength(0);
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'running' });
  });

  it('PRC-15 a step without require: ok, nothing read', async () => {
    const t = await setup({ steps: [OPEN, MILESTONE, close()] });
    expect(await t.check()).toEqual({ ok: true });
    expect(t.calls).toHaveLength(0);
    expect(t.rows('policy.decision')).toHaveLength(0);
  });

  it('PRC-15 a requirement over what an earlier write wrote uses the stored targets: nothing is read or written again', async () => {
    const wrote: ProcessRequirement = { code: 'nothing_labelled', require: [{ present: { from: 'label', targets: 'written' } }] };
    const label = step('label', 'issues.close', { ids: ['1'], changes: { state: 'closed' } });
    const t = await setup({ steps: [label, close(wrote)], results: [{ kind: 'write', written: ['1'] }] });
    expect(await t.check()).toEqual({ ok: true });
    expect(t.calls).toHaveLength(0);
  });

  describe('a wait_until source', () => {
    const polled = step('milestone', 'issues.milestone', { name: { input: 'name' } }, { poll: { everySeconds: 60, timeoutSeconds: 600 }, require: [{ code: 'not_yet', require: [{ equals: [{ from: 'milestone', value: 'state' }, { value: 'open' }] }] }] });
    const o: Options = { steps: [polled, close(NOT_RELEASED)], results: [RELEASE] };

    it('PRC-15 PRC-12 is read once, as one record', async () => {
      const t = await setup(o);
      expect(await t.check()).toEqual({ ok: true });
      expect(t.calls).toEqual([{ operationId: 'issues.milestone', args: { name: MARKER } }]);
    });

    it('PRC-15 PRC-12 whose condition no longer holds fails the requirement of the step, without waiting', async () => {
      const t = await setup({ ...o, answer: upstream([], { state: 'closed' }) });
      expect(await t.check()).toEqual({ ok: false, outcome: 'requirement_failed' });
      expect(t.calls).toHaveLength(1);
    });

    it('PRC-15 PRC-12 that does not answer one record is a failed read', async () => {
      const t = await setup({ ...o, answer: () => page([]) });
      await expect(t.check()).rejects.toThrow(RunGuardReadError);
      expect(await t.runs.get(RUN)).toMatchObject({ status: 'running' });
    });
  });

  it('PRC-15 a read whose arguments refer to an earlier read uses the stored value and does not repeat that read', async () => {
    const dependent = step('open', 'issues.search', { state: { from: 'milestone', value: 'state' }, fields: ['id'] });
    const t = await setup({ steps: [MILESTONE, dependent, close(NONE_OPEN)], results: [{ kind: 'record', value: { state: 'closed' } }, EMPTY] });
    expect(await t.check()).toEqual({ ok: true });
    expect(t.calls).toEqual([{ operationId: 'issues.search', args: { state: 'closed', fields: ['id'], page: 1, limit: 50 } }]);
  });

  it('PRC-15 a read whose arguments refer to another source uses the stored value also when that source changed', async () => {
    const dependent = step('open', 'issues.search', { state: { from: 'milestone', value: 'state' }, fields: ['id'] });
    const known: ProcessRequirement = { code: 'milestone_unknown', require: [{ present: { from: 'milestone', value: 'state' } }] };
    const t = await setup({ steps: [MILESTONE, dependent, close(NONE_OPEN, known)], results: [{ kind: 'record', value: { state: 'closed' } }, EMPTY] });
    // The milestone is `open` now; the list is still the one the run asked for.
    expect(await t.check()).toEqual({ ok: true });
    expect(t.calls.map((c) => c.args.state)).toEqual([undefined, 'closed']);
  });

  it('PRC-15 a source whose list argument is empty now reads nothing, and no requirement over it holds', async () => {
    const many = step('many', 'issues.get_many', { ids: { from: 'open', items: 'id' }, fields: ['id'] });
    const none: ProcessRequirement = { code: 'some_left', require: [{ equals: [{ from: 'many', count: true }, { value: 0 }] }] };
    const t = await setup({ steps: [OPEN, many, close(none)], results: [EMPTY, EMPTY] });
    expect(await t.check()).toEqual({ ok: false, outcome: 'requirement_failed' });
    expect(t.calls).toEqual([]);
    expect(await t.stepRow()).toMatchObject({ code: 'some_left' });
  });

  it('PRC-15 a second check after a failure answers the same outcome, reads nothing and ends nothing twice', async () => {
    const cases: [Options, string][] = [
      [{ answer: upstream([{ id: '1' }]) }, 'requirement_failed'],
      [{ groups: ['nobody'] }, 'policy_denied'],
      [{ answer: () => page([], true) }, 'read_truncated'],
    ];
    for (const [o, outcome] of cases) {
      const t = await setup({ configuration: await config({ results: true }), ...o });
      expect(await t.check()).toEqual({ ok: false, outcome });
      const reads = t.calls.length;
      expect(await t.check()).toEqual({ ok: false, outcome });
      expect(t.calls).toHaveLength(reads);
      expect(t.rows('process.ended')).toHaveLength(1);
      // NTF-1: each channel is told once. A starter without a role has no channel.
      expect(await t.runs.outbox.listForRun(RUN)).toHaveLength(o.groups === undefined ? 1 : 0);
    }
  });

  it('PRC-15 two checks at once answer the same outcome and end the run once', async () => {
    const t = await setup({ answer: upstream([{ id: '1' }]) });
    expect(await Promise.all([t.check(), t.check()])).toEqual([
      { ok: false, outcome: 'requirement_failed' },
      { ok: false, outcome: 'requirement_failed' },
    ]);
    expect(t.rows('process.ended')).toHaveLength(1);
  });

  it('SEC-3 PRC-15 neither an input, an argument nor a value read reaches the audit', async () => {
    const t = await setup({ answer: upstream([{ id: MARKER }], { state: MARKER }) });
    await t.check();
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
  });
});

describe('PRC-15 PRC-7 a change-set that is not the waiting step of a running run', () => {
  const ENDED = { ok: false, outcome: 'process_ended' };

  it('PRC-15 the run was cancelled: process_ended, nothing read', async () => {
    const t = await setup();
    await t.runs.end(RUN, 'cancelled', undefined, t.event('x', 'process.ended'));
    expect(await t.check()).toEqual(ENDED);
    expect(t.calls).toHaveLength(0);
    expect(t.rows('process.ended')).toHaveLength(1);
  });

  it('PRC-15 the run is cancelled while the guard reads: process_ended, not the guard\'s own outcome', async () => {
    const t = await setup();
    let cancelled: Promise<boolean> | undefined;
    t.state.answer = (operationId, args) => {
      cancelled ??= t.runs.end(RUN, 'cancelled', undefined, t.event('x', 'process.ended'));
      return upstream([{ id: '1' }])(operationId, args);
    };
    expect(await t.check()).toEqual(ENDED);
    expect(await cancelled).toBe(true);
    expect(t.rows('process.ended')).toHaveLength(1);
  });

  it('PRC-15 the run was asked to cancel: process_ended, nothing read, and the run is left to its workflow to end', async () => {
    const t = await setup();
    await t.runs.requestCancel(RUN);
    expect(await t.check()).toEqual(ENDED);
    expect(t.calls).toHaveLength(0);
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'running', cancelRequested: true });
    expect(t.rows('process.ended')).toHaveLength(0);
  });

  it('PRC-15 the run is asked to cancel while the guard reads and every requirement holds: process_ended, the run not ended here', async () => {
    const t = await setup();
    t.state.answer = (operationId, args) => {
      void t.runs.requestCancel(RUN);
      return upstream()(operationId, args);
    };
    expect(await t.check()).toEqual(ENDED);
    expect(t.calls.length).toBeGreaterThan(0);
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'running' });
    expect(t.rows('process.ended')).toHaveLength(0);
  });

  it('PRC-15 the run ends while the guard reads and every requirement holds: process_ended', async () => {
    const t = await setup();
    let ended: Promise<boolean> | undefined;
    t.state.answer = (operationId, args) => {
      ended ??= t.runs.end(RUN, 'cancelled', undefined, t.event('x', 'process.ended'));
      return upstream()(operationId, args);
    };
    expect(await t.check()).toEqual(ENDED);
    expect(await ended).toBe(true);
    expect(t.rows('process.ended')).toHaveLength(1);
  });

  it('PRC-15 the run stopped with one of the codes of the guard at another step: process_ended', async () => {
    const t = await setup();
    await t.runs.end(RUN, 'stopped', 'policy_denied', t.event('x', 'process.ended'), { stepId: 'open', from: ['read_done'], change: { status: 'stopped', code: 'no_grant' } });
    expect(await t.check()).toEqual(ENDED);
  });

  it('PRC-15 the run stopped at this step for another reason: process_ended', async () => {
    const t = await setup();
    await t.runs.end(RUN, 'stopped', 'step_not_completed', t.event('x', 'process.ended'), { stepId: 'close', from: ['waiting'], change: { status: 'stopped', code: 'failed' } });
    expect(await t.check()).toEqual(ENDED);
  });

  it('PRC-15 the run does not exist: process_ended', async () => {
    const t = await setup();
    expect(await t.check({ ...t.changeset, processRun: { id: OTHER, position: 2 } })).toEqual(ENDED);
  });

  it('PRC-15 the step is not waiting: process_ended', async () => {
    const t = await setup();
    await t.runs.recordStep(RUN, 'close', ['waiting'], { status: 'completed' }, t.event('done'));
    expect(await t.check()).toEqual(ENDED);
    expect(t.calls).toHaveLength(0);
  });

  it('PRC-15 another change-set holds the step: process_ended', async () => {
    const t = await setup();
    const other = await t.create(OTHER);
    expect(await t.check({ ...other, processRun: { id: RUN, position: 2 } })).toEqual(ENDED);
    expect(t.calls).toHaveLength(0);
    expect(await t.runs.get(RUN)).toMatchObject({ status: 'running' });
  });

  it('PRC-15 a change-set outside a run is not touched', async () => {
    const t = await setup();
    expect(await t.check(await t.create(OTHER))).toEqual({ ok: true });
    expect(t.calls).toHaveLength(0);
  });
});
