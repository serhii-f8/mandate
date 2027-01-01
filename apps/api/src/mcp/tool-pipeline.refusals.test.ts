// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** Every refusal of the tool surface as the pipeline serves it (SEC-11): its text of 1.6.0, its code and its next step. */
import { ProtocolError, type CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import { preparationErrorResult, READ_RESULT_TEXT, readErrorResult, type Caller, type ChangeSetStatus, type DecisionRefusal, type OperationInvoker, type RateCounter } from '@mandate/core';
import { FakeInvoker, InMemoryAuditLog, InMemoryChangeSetRepository, InMemoryExecutor, InMemoryFileStore, InMemoryRateCounter, InMemoryTaskRepository, ScriptedWriter } from '@mandate/testing';
import type { ApprovalService } from '../approvals/approval-service.js';
import { fileRefusalResult } from '../changesets/results.js';
import { riskNotSupportedResult } from '../upstream/risk-not-supported.js';
import { createBuiltinTools, type BuiltinToolDeps } from './builtin-tools.js';
import { splitNextStep } from './refusals.js';
import { isTaskAnswer } from './tasks/task-result.js';
import type { BuiltinTool } from './tool-catalog.js';
import { callTool, listTools, snapshotOf, type PipelineDeps, type PipelineRequest } from './tool-pipeline.js';
import { WidgetBundles } from './widget-bundles.js';

const SOURCE = `version: 1
connections:
  - { id: shop, adapter: openapi, base_url: https://shop.example.test/rest, credential_ref: shop, auth: { scheme: bearer } }
operations:
  - id: shop.search
    connection: shop
    risk: read
    description: Search the shop.
    upstream: { method: GET, path: /items, query: { brand: { arg: brand } }, response: { items: $, fields_from_arg: fields } }
    input_schema: { type: object, additionalProperties: false, required: [brand, fields], properties: { brand: { type: string }, fields: { type: array, items: { type: string } } } }
    fields_arg: fields
    paging: none
roles:
  - id: keeper
    limits: { calls_per_minute: 100 }
    grants: [{ operation: shop.search, id: acme, scope: { brand: [acme] } }]
  - id: guest
    grants: []
role_mapping:
  - { group: keepers, roles: [keeper] }
  - { group: guests, roles: [guest] }
`;
const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: SOURCE }]);
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const CONFIGURATION: LoadedConfiguration = loaded.configuration;

const CORRELATION = '7d0a4c52-3f0e-4e0f-9a53-1f0a7a0f0c11';
const NOW = new Date('2026-12-28T12:00:30.000Z');
const ID = '11111111-1111-4111-8111-111111111111';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const RUN = '33333333-3333-4333-8333-333333333333';
const HASH = `sha256:${'a'.repeat(64)}`;
const OTHER_HASH = `sha256:${'b'.repeat(64)}`;
const PAGE = `https://mandate.example.test/app/changesets/${ID}`;
const kim: Caller = { subject: 'kim-id', groups: ['keepers'] };
const guest: Caller = { subject: 'guest-id', groups: ['guests'] };
const SEARCH = { brand: 'acme', fields: ['id'] };

const OTHER_ARGUMENTS = 'Call it again with other arguments.';
const PREPARE_AGAIN = 'Prepare the change-set again.';
const ADMINISTRATOR = 'Ask whoever administers this installation.';
const OPERATOR = `Give the correlation ID ${CORRELATION} to the operator.`;

/** Every built-in, shown to every caller, over one change-set of kim's in `stage`. */
async function setup(options: { stage?: ChangeSetStatus; decision?: DecisionRefusal; invoker?: OperationInvoker; rateCounter?: RateCounter; extra?: BuiltinTool } = {}) {
  const audit = new InMemoryAuditLog();
  const repository = new InMemoryChangeSetRepository(new InMemoryAuditLog());
  const event = { id: 'a0', actor: 'kim-id', action: 'changeset.transition' as const, outcome: 'ok' as const, correlationId: 'c0', details: {} };
  await repository.create(
    { id: ID, operation: 'shop.rename', connection: 'shop', requester: 'kim-id', args: {}, configHash: 'h', correlationId: 'c0', createdAt: NOW, expiresAt: new Date('2026-12-29T12:00:00.000Z') },
    event,
  );
  await repository.completePreparation(
    ID,
    { status: 'prepared', hashVersion: 1, hash: HASH, stats: { total: 0, included: 0, excluded: {}, written: 0, failed: 0, skipped: 0 }, preparedAt: NOW },
    { ...event, id: 'a1' },
  );
  if (options.stage !== undefined) await repository.transition(ID, ['prepared'], options.stage, { ...event, id: 'a2' });
  let n = 0;
  const newId = (): string => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const builtinDeps: BuiltinToolDeps = {
    repository,
    newId,
    now: () => NOW,
    executor: new InMemoryExecutor({ repository, writer: new ScriptedWriter(), batchSizeOf: () => 100 }),
    tasks: new InMemoryTaskRepository(),
    audit,
    // Only the refusal matters here; the service has its own tests.
    approvals: { decide: () => Promise.resolve({ ok: false, reason: options.decision ?? 'not_found' }) } as unknown as ApprovalService,
    publicUrl: new URL('https://mandate.example.test'),
    files: new InMemoryFileStore(),
    processRuns: { view: () => Promise.resolve(undefined), cancel: (id) => Promise.resolve(id === RUN ? 'not_running' : 'not_found'), list: () => Promise.resolve({ runs: [] }) },
  };
  const builtins = createBuiltinTools(builtinDeps, { starter: { start: () => Promise.resolve() }, onStartFailure: () => undefined }).map((tool) => ({ ...tool, visibleTo: () => true }));
  const deps: PipelineDeps = {
    snapshot: () => snapshotOf(CONFIGURATION),
    builtins: options.extra === undefined ? builtins : [...builtins, options.extra],
    invokerFor: () => options.invoker ?? new FakeInvoker(),
    audit,
    newId,
    now: () => 0,
    rateCounter: options.rateCounter ?? new InMemoryRateCounter(),
    wallClock: () => NOW,
    widgets: WidgetBundles.empty(),
    publicUrl: new URL('https://mandate.example.test'),
  };
  const req = (caller: Caller): PipelineRequest => ({ caller, correlationId: CORRELATION, snapshot: deps.snapshot(), tasks: false });
  const call = async (name: string, args: unknown, caller: Caller = kim): Promise<CallToolResult> => {
    const answer = await callTool(deps, req(caller), name, args);
    if (isTaskAnswer(answer)) throw new Error('unexpected task answer');
    return answer;
  };
  return { deps, req, call, audit, builtins };
}

type Setup = NonNullable<Parameters<typeof setup>[0]>;

const first = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

/** What `result` says beyond the text it had in 1.6.0; the text must start with that, character for character. */
function added(result: CallToolResult, text160: string): string {
  expect(result.isError).toBe(true);
  expect(first(result).startsWith(text160), `${first(result)}\ndoes not start with\n${text160}`).toBe(true);
  return first(result).slice(text160.length);
}

const answering = (result: Awaited<ReturnType<OperationInvoker['invoke']>>): Setup => ({ invoker: { invoke: () => Promise.resolve(result) } });

/** Each refusal: the setup, the call, its text in 1.6.0 (`git show v1.6.0:<file>`), its code and the next step. */
const REFUSALS: readonly (readonly [name: string, options: Setup, tool: string, args: unknown, text160: string, code: string, next: string])[] = [
  ['a scope denial', {}, 'shop.search', { brand: 'initech', fields: [] }, "Denied by policy: argument 'brand' is outside your scope (rule role:keeper/grant:acme/scope:brand)", 'out_of_scope', ADMINISTRATOR],
  ['calls_per_minute', { rateCounter: { hit: () => Promise.resolve(101) } }, 'shop.search', SEARCH, 'Denied by policy: limit calls_per_minute reached (rule role:keeper/limit:calls_per_minute)', 'limit_exceeded', 'Wait 30 seconds and call it again.'],
  ['a failing counter', { rateCounter: { hit: () => Promise.reject(new Error('down')) } }, 'shop.search', SEARCH, 'Rate limit check unavailable; the call was not completed.', 'rate_limit_unavailable', OPERATOR],
  ['a handler that throws', { invoker: { invoke: () => Promise.reject(new Error('secret detail')) } }, 'shop.search', SEARCH, 'Tool failed.', 'handler_failed', OPERATOR],
  ['a failed read', answering({ ...readErrorResult('shop.search', 'http_status', 503), auditDetails: { errorCode: 'http_status' } }), 'shop.search', SEARCH, 'shop.search failed: the upstream system answered HTTP 503.', 'http_status', OPERATOR],
  ['a missing credential', answering({ ...readErrorResult('shop.search', 'credential_missing'), auditDetails: { errorCode: 'credential_missing' } }), 'shop.search', SEARCH, 'shop.search cannot run: the credential for its connection has not been entered.', 'credential_missing', ADMINISTRATOR],
  ['an unsupported risk', answering(riskNotSupportedResult({ id: 'shop.search', connection: 'shop', risk: 'write' } as never)), 'shop.search', SEARCH, 'shop.search cannot run: write operations are not supported yet.', 'risk_not_supported', ADMINISTRATOR],
  ['a file that is not there', answering({ ...fileRefusalResult('file_not_found', '/image', new URL('https://mandate.example.test')), auditDetails: { errorCode: 'file_not_found' } }), 'shop.search', SEARCH, 'The file at /image was not found. Upload it at https://mandate.example.test/app/files and pass its ID.', 'file_not_found', OTHER_ARGUMENTS],
  ['a failed preparation', answering(preparationErrorResult('shop.search', 'incomplete_read', ID)), 'shop.search', SEARCH, `shop.search could not prepare a change-set: the current state could not be read completely (change-set ${ID}).`, 'incomplete_read', PREPARE_AGAIN],
  ['an invoker that names no code', answering({ isError: true, text: READ_RESULT_TEXT.unknown('shop.search') }), 'shop.search', SEARCH, 'shop.search failed.', 'internal', OPERATOR],
  ['ping', {}, 'ping', { nope: 1 }, 'Input validation error: Invalid arguments for tool ping: ', 'invalid_arguments', OTHER_ARGUMENTS],
  ['list_my_operations', {}, 'list_my_operations', { nope: 1 }, 'Input validation error: Invalid arguments for tool list_my_operations: ', 'invalid_arguments', OTHER_ARGUMENTS],
  ['list_staged_files', {}, 'list_staged_files', { nope: 1 }, 'Input validation error: Invalid arguments for tool list_staged_files: ', 'invalid_arguments', OTHER_ARGUMENTS],
  ['list_process_runs', {}, 'list_process_runs', { status: 'nope' }, 'Input validation error: Invalid arguments for tool list_process_runs: ', 'invalid_arguments', OTHER_ARGUMENTS],
  ['get_changeset', {}, 'get_changeset', { changeset_id: UNKNOWN }, `Change-set ${UNKNOWN} was not found.`, 'not_found', OTHER_ARGUMENTS],
  ['get_changeset, a foreign one', {}, 'get_changeset', { changeset_id: ID }, `Change-set ${ID} was not found.`, 'not_found', OTHER_ARGUMENTS],
  ['get_changeset, its cursor', {}, 'get_changeset', { changeset_id: ID, cursor: '!' }, 'Input validation error: Invalid arguments for tool get_changeset: cursor is not valid', 'invalid_arguments', OTHER_ARGUMENTS],
  ['cancel_changeset', { stage: 'cancelled' }, 'cancel_changeset', { changeset_id: ID }, `Change-set ${ID} cannot be cancelled in status cancelled.`, 'not_cancellable', OTHER_ARGUMENTS],
  ['submit_for_approval', { stage: 'cancelled' }, 'submit_for_approval', { changeset_id: ID, hash: HASH }, `Change-set ${ID} cannot be submitted in status cancelled. Open: ${PAGE}`, 'wrong_status', OTHER_ARGUMENTS],
  ['submit_for_approval, its policy', {}, 'submit_for_approval', { changeset_id: ID, hash: HASH }, 'Denied by policy: the operation is not granted to you (rule default-deny)', 'no_grant', ADMINISTRATOR],
  ['exclude_changeset_items', {}, 'exclude_changeset_items', { changeset_id: ID, hash: OTHER_HASH, exclude: ['a'] }, `The change-set changed; review it again. Open: ${PAGE}`, 'hash_mismatch', OTHER_ARGUMENTS],
  ['rollback_changeset', {}, 'rollback_changeset', { changeset_id: ID, hash: OTHER_HASH }, `The change-set changed; review it again. Open: ${PAGE}`, 'hash_mismatch', OTHER_ARGUMENTS],
  ['create_plan', {}, 'create_plan', { title: 'x', changesets: [ID, UNKNOWN] }, `Change-set ${UNKNOWN} was not found.`, 'not_found', OTHER_ARGUMENTS],
  ['decide_changeset', { decision: 'separation_of_duties' }, 'decide_changeset', { changeset_id: ID, decision: 'approve', hash: HASH, count: 0 }, 'You cannot decide this step: you requested the change-set or decided an earlier step.', 'separation_of_duties', ADMINISTRATOR],
  ['review_changeset', {}, 'review_changeset', { changeset_id: UNKNOWN }, `Change-set ${UNKNOWN} was not found.`, 'not_found', OTHER_ARGUMENTS],
  ['get_process_run', {}, 'get_process_run', { run_id: 'x' }, 'Process run not found.', 'not_found', OTHER_ARGUMENTS],
  ['cancel_process_run', {}, 'cancel_process_run', { run_id: RUN }, `Process run ${RUN} has already ended.`, 'not_running', OTHER_ARGUMENTS],
];

describe('SEC-11 refusals as the pipeline serves them', () => {
  it.each(REFUSALS)('SEC-11 every refusal text starts with the text it had in 1.6.0: %s', async (name, options, tool, args, text160, code, next) => {
    const { call } = await setup(options);
    const result = await call(tool, args, name.endsWith('a foreign one') ? guest : kim);
    const more = added(result, text160);
    // The message of a schema error ends the text of 1.6.0; everything else of it is spelled out above.
    if (code === 'invalid_arguments') expect(splitNextStep(first(result))?.sentence).toBe(next);
    else expect(more).toBe(` ${next}`);
    expect(result.structuredContent).toMatchObject({ code });
  });

  it('SEC-11 an audit log that is down answers the text of 1.6.0, its code and the correlation ID', async () => {
    const { call, audit } = await setup();
    audit.failNext = new Error('down');
    const result = await call('shop.search', SEARCH);
    expect(added(result, 'Audit unavailable; the call was not completed.')).toBe(` ${OPERATOR}`);
    expect(result.structuredContent).toEqual({ code: 'audit_unavailable' });
  });

  it('SEC-11 no isError result leaves the pipeline without structuredContent.code', async () => {
    const { builtins } = await setup();
    // A built-in that is new has to be driven into a refusal above.
    const driven = new Set(REFUSALS.map(([, , tool]) => tool));
    expect(builtins.map((tool) => tool.name).filter((name) => !driven.has(name))).toEqual([]);

    const bare: BuiltinTool = {
      name: 'bare',
      title: 'Bare',
      hints: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Refuses without a code.',
      inputSchema: { type: 'object' },
      validate: () => ({ ok: true }),
      handler: () => Promise.resolve({ isError: true, content: [{ type: 'text', text: 'No.' }] }),
    };
    const { call } = await setup({ extra: bare });
    expect(await call('bare', {})).toEqual({ isError: true, content: [{ type: 'text', text: `No. ${OPERATOR}` }], structuredContent: { code: 'internal' } });
  });
});

describe('SEC-11 MCP-2 refusals that are JSON-RPC errors', () => {
  it('SEC-11 MCP-2 an unknown and an ungranted tool answer the same error, message and data.code', async () => {
    const { deps, req, audit } = await setup();
    const answers = await Promise.all(['shop.search', 'no.such.tool'].map((name) => callTool(deps, req(guest), name, {}).catch((e: unknown) => e)));
    const seen = answers.map((e) => {
      if (!(e instanceof ProtocolError)) throw new Error('expected a protocol error');
      return { code: e.code, message: e.message.replace(/^Tool \S+ /, 'Tool <name> '), data: e.data };
    });
    expect(seen[0]).toEqual({ code: -32602, message: 'Tool <name> not found', data: { code: 'unknown_tool' } });
    expect(seen[1]).toEqual(seen[0]);
    // The difference is in the audit only.
    expect(audit.events.map((e) => e.details.reason).sort()).toEqual(['no_grant', 'unknown_tool']);
  });

  it('SEC-11 tools/list without the audit log keeps its message and carries the code', async () => {
    const { deps, req, audit } = await setup();
    audit.failNext = new Error('down');
    const error: unknown = await listTools(deps, req(kim)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error).toMatchObject({ code: -32603, message: 'Audit unavailable; the request was not completed.', data: { code: 'audit_unavailable' } });
  });
});
