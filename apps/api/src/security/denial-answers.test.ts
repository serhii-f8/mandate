// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * SEC-11: what the server answers for every denial the catalogue says is a tool result, produced
 * through the pipeline and compared with the entry by its ID. The end-to-end tests prove the denials
 * themselves; without this one nothing would tie the `answer` of most entries to the real one.
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources } from '@mandate/config';
import type { Caller, ChangeSetExecutor, StartOutcome } from '@mandate/core';
import { FakeInvoker, InMemoryAuditLog, InMemoryChangeSetRepository, InMemoryFileStore, InMemoryTaskRepository } from '@mandate/testing';
import type { RunReportOutcome } from '@mandate/upstream';
import type { ApprovalService } from '../approvals/approval-service.js';
import { createBuiltinTools } from '../mcp/builtin-tools.js';
import { NEXT_STEP_TEXT, splitNextStep } from '../mcp/refusals.js';
import { isTaskAnswer } from '../mcp/tasks/task-result.js';
import { callTool, snapshotOf, type PipelineDeps, type Snapshot } from '../mcp/tool-pipeline.js';
import { WidgetBundles } from '../mcp/widget-bundles.js';
import { DENIAL_PATHS } from '../../test/security/denial-catalog.js';

const SOURCE = `version: 1
connections:
  - { id: shop, adapter: openapi, base_url: https://shop.example.test/rest, credential_ref: shop, auth: { scheme: bearer } }
operations:
  - id: shop.search
    connection: shop
    risk: read
    description: Search the shop.
    upstream: { method: GET, path: /items, query: { brand: { arg: brand }, ids: { arg: ids, join: ',' } }, response: { items: $, fields_from_arg: fields } }
    input_schema:
      type: object
      additionalProperties: false
      required: [fields]
      properties: { brand: { type: string }, ids: { type: array, items: { type: string } }, fields: { type: array, items: { type: string } } }
    fields_arg: fields
    paging: none
  - id: shop.rename
    connection: shop
    risk: write
    description: Rename items.
    upstream: { method: POST, path: /items }
    input_schema:
      type: object
      properties:
        ids: { type: array, items: { type: string } }
        changes: { type: object, properties: { name: { type: string } }, additionalProperties: false }
      required: [ids, changes]
    manifest:
      id_field: id
      ids_arg: ids
      values_arg: changes
      fields: [name]
      read_before: { operation: shop.search, ids_arg: ids }
      rollback: { strategy: replay_previous_state }
processes:
  - id: shop.audit
    title: Audit the shop
    input_schema: { type: object, additionalProperties: false }
    steps: [{ id: items, call: shop.search, args: { fields: [id] } }]
reports:
  - id: shop.status
    title: Shop status
    input_schema: { type: object, additionalProperties: false }
    sources: [{ id: items, call: shop.search, args: { fields: [id] } }]
    blocks: [{ stat: { title: Items, source: items, count: true } }]
roles:
  - id: reader
    grants: [{ operation: shop.search, id: acme, scope: { brand: [acme] }, deny_fields: [cost] }]
    limits: { calls_per_minute: 100 }
    processes: [shop.audit]
    reports: [shop.status]
  - id: allowlisted
    grants: [{ operation: shop.search, id: names, allow_fields: [name] }]
  - id: writer
    grants: [{ operation: shop.rename, id: all }]
    approval: { required: never, steps: [{ role: reader }] }
  - id: gated
    grants: [{ operation: shop.rename, id: all }]
    approval: { required: always, steps: [{ role: reader }] }
  - id: lister
    grants: []
    processes: [shop.audit]
    reports: [shop.status]
role_mapping:
  - { group: readers, roles: [reader] }
  - { group: allowlisted, roles: [allowlisted] }
  - { group: writers, roles: [writer] }
  - { group: gated, roles: [gated] }
  - { group: listers, roles: [lister] }
`;
const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: SOURCE }]);
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const CONFIGURATION = loaded.configuration;
const CURRENT = snapshotOf(CONFIGURATION);
/** The loader refuses a write grant without approval steps, so this one is built by hand. */
const UNROUTABLE = snapshotOf({ ...CONFIGURATION, approval: new Map([...CONFIGURATION.approval, ['gated', { required: 'always' as const, steps: [], allowWidget: false }]]) });

const CORRELATION = '7d0a4c52-3f0e-4e0f-9a53-1f0a7a0f0c11';
const NOW = new Date('2026-12-28T12:00:30.000Z');
const ID = '11111111-1111-4111-8111-111111111111';
const RUN = '33333333-3333-4333-8333-333333333333';
const HASH = `sha256:${'a'.repeat(64)}`;
/** The seconds a `wait` names here: to the end of the minute, and the wait of the report below. */
const SECONDS = 30;

interface Options {
  readonly group?: string;
  readonly snapshot?: Snapshot;
  readonly start?: Exclude<StartOutcome, { ok: true }>;
  readonly report?: RunReportOutcome;
  readonly hits?: number;
  /** The change-set is a step of a run that has ended. */
  readonly runEnded?: boolean;
}

/** One call through the pipeline, over one prepared change-set of the caller. */
async function call(name: string, args: Record<string, unknown>, options: Options = {}): Promise<CallToolResult> {
  const caller: Caller = { subject: 'kim-id', groups: [options.group ?? 'readers'] };
  const audit = new InMemoryAuditLog();
  const repository = new InMemoryChangeSetRepository(audit, undefined, { runs: { has: () => true, goesOn: () => false } });
  const event = { id: 'a0', actor: 'kim-id', action: 'changeset.transition' as const, outcome: 'ok' as const, correlationId: 'c0', details: {} };
  await repository.create(
    {
      id: ID,
      operation: 'shop.rename',
      connection: 'shop',
      requester: 'kim-id',
      args: { ids: ['a', 'b'], changes: { name: 'New' } },
      configHash: 'h',
      correlationId: 'c0',
      createdAt: NOW,
      expiresAt: new Date('2026-12-29T12:00:00.000Z'),
      ...(options.runEnded === true ? { processRun: { id: RUN, position: 0 } } : {}),
    },
    event,
  );
  await repository.appendItems(ID, ['a', 'b'].map((targetId) => ({ targetId, status: 'pending' as const, before: null, after: null })));
  await repository.completePreparation(
    ID,
    { status: 'prepared', hashVersion: 1, hash: HASH, stats: { total: 2, included: 2, excluded: {}, written: 0, failed: 0, skipped: 0 }, preparedAt: NOW },
    { ...event, id: 'a1' },
  );
  let n = 0;
  const newId = (): string => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const deps: PipelineDeps = {
    snapshot: () => options.snapshot ?? CURRENT,
    builtins: createBuiltinTools(
      {
        repository,
        newId,
        now: () => NOW,
        // Only the start is reached, and only for the refusals the executor gives.
        executor: { start: () => (options.start === undefined ? Promise.reject(new Error('no start expected')) : Promise.resolve(options.start)) } as unknown as ChangeSetExecutor,
        tasks: new InMemoryTaskRepository(),
        audit,
        approvals: {} as unknown as ApprovalService,
        publicUrl: new URL('https://mandate.example.test'),
        files: new InMemoryFileStore(),
        processRuns: { view: () => Promise.resolve(undefined), cancel: () => Promise.resolve('not_found'), list: () => Promise.resolve({ runs: [] }) },
      },
      { starter: { start: () => Promise.resolve() }, onStartFailure: () => undefined },
    ),
    invokerFor: () => new FakeInvoker(),
    audit,
    newId,
    now: () => 0,
    rateCounter: { hit: () => Promise.resolve(options.hits ?? 1) },
    wallClock: () => NOW,
    widgets: WidgetBundles.empty(),
    publicUrl: new URL('https://mandate.example.test'),
    processes: { start: () => Promise.reject(new Error('no run expected')) },
    reports: { run: () => (options.report === undefined ? Promise.reject(new Error('no report expected')) : Promise.resolve(options.report)) },
  };
  const answer = await callTool(deps, { caller, correlationId: CORRELATION, snapshot: deps.snapshot(), tasks: false }, name, args);
  if (isTaskAnswer(answer)) throw new Error('unexpected task answer');
  return answer;
}

const submit = (options: Options): Promise<CallToolResult> => call('submit_for_approval', { changeset_id: ID, hash: HASH }, options);
const startRefused = (start: Exclude<StartOutcome, { ok: true }>): (() => Promise<CallToolResult>) => () => submit({ group: 'writers', start });
const report = (outcome: RunReportOutcome): (() => Promise<CallToolResult>) => () => call('shop.status', {}, { report: outcome });

/** The call that is denied, by catalogue entry. */
const PRODUCERS: Readonly<Record<string, () => Promise<CallToolResult>>> = {
  'MCP-3/invalid_arguments': () => call('shop.search', { fields: 'name' }),
  'POL-2/out_of_scope': () => call('shop.search', { brand: 'initech', fields: ['name'] }),
  'POL-2/scope_argument_missing': () => call('shop.search', { fields: ['name'] }),
  'POL-3/denied_field': () => call('shop.search', { brand: 'acme', fields: ['cost'] }),
  'POL-3/field_not_allowed': () => call('shop.search', { fields: ['price'] }, { group: 'allowlisted' }),
  'POL-4/limit_exceeded/calls_per_minute': () => call('shop.search', { brand: 'acme', fields: ['name'] }, { hits: 101 }),
  'POL-4/limit_exceeded/records_per_operation': startRefused({ ok: false, reason: 'limit_exceeded', limit: 'records_per_operation' }),
  'POL-4/limit_exceeded/records_per_day': startRefused({ ok: false, reason: 'limit_exceeded', limit: 'records_per_day' }),
  'POL-4/limit_exceeded/concurrent_executions': startRefused({ ok: false, reason: 'limit_exceeded', limit: 'concurrent_executions' }),
  'POL-5/approval_unroutable': () => submit({ group: 'gated', snapshot: UNROUTABLE }),
  'POL-6/policy_denied/submit': () => submit({ group: 'readers' }),
  'PRC-7/process_ended': startRefused({ ok: false, reason: 'process_ended' }),
  'PRC-7/process_ended/submit': () => submit({ group: 'gated', runEnded: true }),
  'PRC-7/process_ended/exclude': () => call('exclude_changeset_items', { changeset_id: ID, hash: HASH, exclude: ['a'] }, { runEnded: true }),
  'PRC-3/operation_not_granted': () => call('shop.audit', {}, { group: 'listers' }),
  'RPT-5/invalid_arguments': report({ ok: false, code: 'invalid_arguments', source: 'items' }),
  'RPT-5/rate_limited': report({ ok: false, code: 'rate_limited', source: 'items', retryAfterMs: SECONDS * 1000 }),
  'RPT-5/unavailable': report({ ok: false, code: 'unavailable' }),
  'RPT-2/operation_not_granted': () => call('shop.status', {}, { group: 'listers' }),
  'PRC-13/invalid_arguments': () => call('list_process_runs', { status: 'nope' }),
};

const ENTRIES = DENIAL_PATHS.flatMap((p) => (p.surface === 'mcp' && p.answer.as === 'result' ? [{ id: p.id, answer: p.answer }] : []));

describe('SEC-11 the catalogue says what the server answers', () => {
  it('SEC-11 every denial that is a tool result has a producer here, and no other has', () => {
    expect(Object.keys(PRODUCERS).sort()).toEqual(ENTRIES.map((e) => e.id).sort());
  });

  it.each(ENTRIES)('SEC-11 $id is answered with the code and the next step of its entry', async ({ id, answer }) => {
    const produce = PRODUCERS[id];
    if (produce === undefined) throw new Error(`no producer for ${id}`);
    const result = await produce();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: answer.code });
    const first = result.content[0];
    const text = first?.type === 'text' ? first.text : '';
    expect(splitNextStep(text)?.sentence, text).toBe(NEXT_STEP_TEXT[answer.next](answer.next === 'wait' ? SECONDS : CORRELATION));
  });
});
