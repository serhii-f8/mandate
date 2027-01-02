// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * One look at a step of a process run (PRC-4 to PRC-7, ADR 0080): what the worker's `advanceStep`
 * activity does, free of Temporal so it runs wherever a run is driven. A step goes through the
 * same call path as a tool call (ADR 0079): arguments, policy with its audit row,
 * `calls_per_minute`, then the read or the change-set. Each look reads the truth from the
 * repositories and is idempotent, so it may be repeated. Nothing here uses a model, and upstream
 * content is data.
 */
import { pageWalk } from '../repeated-page.js';
import { isCursorPaging, type LoadedConfiguration, type OperationPaging } from '@mandate/config';
import {
  PROCESS_LOOK_MS,
  PROCESS_RATE_RETRY_MS,
  failedRequirement,
  processAuditEvent,
  referencedFields,
  resolveArgs,
  rolesOf,
  runResultTargets,
  stepOutcomeOf,
  stepReferences,
  type AuditEventInput,
  type AuditLog,
  type Caller,
  type ChangeSetRecord,
  type ChangeSetRepository,
  type OperationDefinition,
  type PolicyDecision,
  type ProcessRun,
  type ProcessRunRepository,
  type ProcessStep,
  type ProcessTuning,
  type RateCounter,
  type ResolveContext,
  type RunStatus,
  type RunStep,
  type RunStepChange,
  type StepAdvance,
  type StepResult,
  type StepStatus,
  type StopCode,
  type Submission,
  type UpstreamReader,
  type WorkflowStarter,
} from '@mandate/core';
import { authorizeOperationCall, type CallAuthorization } from '../call/authorize.js';
import { recordDecision } from '../call/decision.js';
import { openChangeSet } from '../call/open-changeset.js';
import { sendForApproval } from '../call/send-for-approval.js';
import { snapshotOf } from '../call/snapshot.js';
import { submissionPlan } from '../call/submission.js';

/** The most records a read step keeps, and the most written targets a write step hands on (PRC-5). */
export const MAX_STEP_RECORDS = 5000;
/** The decision row of a submission carries this tool name on every channel. */
const SUBMIT_TOOL = 'submit_for_approval';
const ITEMS_PAGE = 500;
const HOUR_MS = 3_600_000;

/** The run or the step a look names does not exist: repeating the look cannot help. */
export class ProcessRunMissingError extends Error {
  constructor(readonly code: 'process_run_not_found' | 'process_step_not_found') {
    super(code);
    this.name = 'ProcessRunMissingError';
  }
}

export interface StepAdvancerDeps {
  readonly runs: ProcessRunRepository;
  readonly repository: ChangeSetRepository;
  /** The current configuration (it changes on a reload): policy and operations are always the current ones. */
  readonly configuration: () => LoadedConfiguration;
  readonly audit: AuditLog;
  readonly rateCounter: RateCounter;
  readonly readerFor: (configuration: LoadedConfiguration, correlationId: string) => UpstreamReader;
  /** Starts the workflow of a new change-set (EXE-1). */
  readonly starter: WorkflowStarter;
  /** Starts the workflow of a change-set an earlier attempt created, unless it was started already. */
  readonly ensureStarted: (changesetId: string) => Promise<void>;
  /** Signals the workflow of a run; a run whose workflow is gone is not an error. */
  readonly signalRun: (runId: string) => Promise<void>;
  readonly newId: () => string;
  readonly now: () => Date;
  /** The waits handed to whoever drives the run. Default: a look every 15 minutes, a rate retry after one minute. */
  readonly tuning?: ProcessTuning;
}

type Details = Readonly<Record<string, string | number | boolean>>;

function callerOf(run: ProcessRun): Caller {
  const { subject, groups, clientId } = run.starter;
  return { subject, groups, ...(clientId === undefined ? {} : { clientId }) };
}

function runEvent(newId: () => string, run: ProcessRun, action: 'process.step' | 'process.ended', details: Details, changesetId?: string): AuditEventInput {
  return processAuditEvent({
    id: newId(),
    action,
    actor: run.starter.subject,
    ...(run.starter.clientId === undefined ? {} : { clientId: run.starter.clientId }),
    runId: run.id,
    processId: run.processId,
    correlationId: run.correlationId,
    ...(changesetId === undefined ? {} : { changesetId }),
    details,
  });
}

export interface StopRunDeps {
  readonly runs: Pick<ProcessRunRepository, 'end'>;
  /** NTF-1: who is told is decided under the configuration that is current now. */
  readonly configuration: () => LoadedConfiguration;
  readonly newId: () => string;
}

/**
 * Stops the run at a step: the step and the run change in one transaction (PRC-7), and its
 * notification targets are told (NTF-1). `code` is a fixed code or a requirement's code, never a
 * value. False when another attempt or a cancel was first; nothing is written then.
 */
export async function stopRun(deps: StopRunDeps, run: ProcessRun, row: RunStep, stopCode: StopCode, code: string, changesetId?: string): Promise<boolean> {
  const notify = runResultTargets(deps.configuration(), run);
  return deps.runs.end(
    run.id,
    'stopped',
    stopCode,
    runEvent(deps.newId, run, 'process.ended', { status: 'stopped', stop_code: stopCode, step: row.stepId, code, notified: notify.length }, changesetId),
    { stepId: row.stepId, from: [row.status], change: { status: 'stopped', code } },
    notify,
  );
}

/** PRC-4: authorizes a call of a run as its starter, by the path of a tool call, with the run's correlation ID. */
export function authorizeAsStarter(
  deps: Pick<StepAdvancerDeps, 'audit' | 'rateCounter' | 'newId' | 'now'>,
  run: ProcessRun,
  configuration: LoadedConfiguration,
  operation: OperationDefinition,
  rawArgs: unknown,
): Promise<CallAuthorization> {
  return authorizeOperationCall(
    { audit: deps.audit, rateCounter: deps.rateCounter, newId: deps.newId, wallClock: deps.now },
    { caller: callerOf(run), correlationId: run.correlationId, snapshot: snapshotOf(configuration), operation, tool: operation.toolName, rawArgs },
  );
}

/** POL-4: a refusal the next minute window may lift; a run is not stopped by its own pace. */
export function isRateLimited(decision: PolicyDecision): boolean {
  return decision.reason === 'limit_exceeded' && decision.detail === 'calls_per_minute';
}

function pick(item: Readonly<Record<string, unknown>>, fields: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) if (Object.hasOwn(item, field)) out[field] = item[field];
  return out;
}

type ReadStep = { readonly ok: true; readonly result: StepResult; readonly items: number } | { readonly ok: false; readonly stopCode: 'read_truncated' | 'read_failed'; readonly code: string };

/**
 * Runs a read step (PRC-5): one call, or every page of an operation that declares its paging.
 * A page the upstream cut short, more than `MAX_STEP_RECORDS` records, or a walk by cursor that ends
 * below the largest total the upstream named, as a report's source would (RPT-4), is `read_truncated`:
 * a process never acts on part of a list as if it were all of it. Only `fields` are kept.
 */
export async function readStep(
  reader: UpstreamReader,
  operationId: string,
  args: Readonly<Record<string, unknown>>,
  paging: OperationPaging | undefined,
  fields: ReadonlySet<string>,
): Promise<ReadStep> {
  const items: Record<string, unknown>[] = [];
  const walk = paging !== undefined && paging !== 'none' ? pageWalk(paging, args) : undefined;
  let total = 0;
  for (;;) {
    const read = await reader.read(operationId, walk === undefined ? args : walk.args());
    if (!read.ok) return { ok: false, stopCode: 'read_failed', code: read.code };
    // Also when the page answers a next cursor: following it would skip the records that were cut.
    if (read.truncated) return { ok: false, stopCode: 'read_truncated', code: 'truncated' };
    const next = walk === undefined ? 'end' : walk.take(read);
    // Acting on such a list would act on each record many times over, so the read fails, as a
    // report's does (RPT-4).
    if (next === 'ignored') return { ok: false, stopCode: 'read_failed', code: 'paging_ignored' };
    for (const item of read.items) items.push(pick(item, fields));
    if (items.length > MAX_STEP_RECORDS) return { ok: false, stopCode: 'read_truncated', code: 'too_many_records' };
    if (read.total !== undefined) total = Math.max(total, read.total);
    if (next === 'end') break;
  }
  // A page without a next cursor is the end only if the cursor is looked for in the right place.
  if (paging !== undefined && isCursorPaging(paging) && total > items.length) return { ok: false, stopCode: 'read_truncated', code: 'total_not_reached' };
  const [only] = items;
  // An operation that declares no paging answers one record; anything else is kept as a list, which a `value` reference does not resolve.
  if (paging === undefined && items.length === 1 && only !== undefined) return { ok: true, result: { kind: 'record', value: only }, items: 1 };
  return { ok: true, result: { kind: 'list', items }, items: items.length };
}

/** Whether a step after `stepId` takes its items or their count: only then must the read be the whole list. */
export function takesList(steps: readonly ProcessStep[], stepId: string): boolean {
  return steps.some((s) => stepReferences(s).some((ref) => 'from' in ref && ref.from === stepId && ('items' in ref || 'count' in ref)));
}

export interface StepAdvancer {
  /**
   * Looks at step `position` of the run and moves it as far as it goes now. `changesetId` is the ID a
   * write step's change-set gets when this look creates it. A position past the last step completes the run.
   */
  advanceStep(runId: string, position: number, changesetId: string): Promise<StepAdvance>;
  /** Tells the run of a change-set, if it has one, that the change-set changed. */
  notifyRun(changesetId: string): Promise<void>;
}

export function createStepAdvancer(deps: StepAdvancerDeps): StepAdvancer {
  const { runs, repository } = deps;
  const wait: StepAdvance = { kind: 'wait', lookMs: deps.tuning?.lookMs ?? PROCESS_LOOK_MS };
  const retryLater: StepAdvance = { kind: 'retry_later', afterMs: deps.tuning?.rateRetryMs ?? PROCESS_RATE_RETRY_MS };

  const event = (run: ProcessRun, action: 'process.step' | 'process.ended', details: Details, changesetId?: string): AuditEventInput => runEvent(deps.newId, run, action, details, changesetId);

  /** The run as it ended, when another attempt or a cancel was first. */
  const asEnded = async (runId: string): Promise<StepAdvance> => {
    const run = await runs.get(runId);
    if (run === undefined || run.status === 'running') throw new Error('process run changed during the step');
    return { kind: 'ended', status: run.status, ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }) };
  };

  /**
   * NTF-1: who is told that the run ended, under the configuration that is current now. The
   * audit row of the end carries how many, so a run that told nobody says so.
   */
  const targetsOf = (run: ProcessRun): readonly string[] => runResultTargets(deps.configuration(), run);

  const end = async (run: ProcessRun, status: Exclude<RunStatus, 'running'>, stopCode?: StopCode): Promise<StepAdvance> => {
    const notify = targetsOf(run);
    const ended = await runs.end(run.id, status, stopCode, event(run, 'process.ended', { status, ...(stopCode === undefined ? {} : { stop_code: stopCode }), notified: notify.length }), undefined, notify);
    return ended ? { kind: 'ended', status, ...(stopCode === undefined ? {} : { stopCode }) } : asEnded(run.id);
  };

  /** Stops the run at a step (`stopRun`). */
  const stop = async (run: ProcessRun, row: RunStep, stopCode: StopCode, code: string, changesetId?: string): Promise<StepAdvance> =>
    (await stopRun(deps, run, row, stopCode, code, changesetId)) ? { kind: 'ended', status: 'stopped', stopCode } : asEnded(run.id);

  /** Records a step change; when another attempt was first, the workflow looks again. */
  const record = async (run: ProcessRun, row: RunStep, from: StepStatus, change: RunStepChange, details: Details, changesetId?: string): Promise<boolean> => {
    const recorded = await runs.recordStep(run.id, row.stepId, [from], change, event(run, 'process.step', { step: row.stepId, status: change.status, ...details }, changesetId));
    return recorded !== undefined;
  };

  /** The target IDs a completed change-set wrote, in target order; undefined when there are more than a run hands on. */
  const writtenTargets = async (changesetId: string): Promise<string[] | undefined> => {
    const written: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await repository.itemsPage(changesetId, { limit: ITEMS_PAGE, status: 'written', ...(after === undefined ? {} : { after }) });
      for (const item of page) written.push(item.targetId);
      if (written.length > MAX_STEP_RECORDS) return undefined;
      const last = page.at(-1);
      if (page.length < ITEMS_PAGE || last === undefined) return written;
      after = last.targetId;
    }
  };

  /**
   * `submit: auto` (PRC-6): submits a prepared change-set as the starter when approval is required
   * for it now; otherwise leaves it for the starter to confirm, so nothing executes that no person
   * confirmed or approved. Policy is evaluated again, as for any submission (POL-6).
   */
  const autoSubmit = async (run: ProcessRun, row: RunStep, changeset: ChangeSetRecord): Promise<StepAdvance | 'submitted' | 'direct' | 'unroutable' | 'refused'> => {
    const configuration = deps.configuration();
    const caller = callerOf(run);
    const decision = snapshotOf(configuration).engine.evaluate({ caller, operationId: changeset.operation, args: changeset.args });
    const recorded = await recordDecision(deps, { caller, correlationId: run.correlationId }, SUBMIT_TOOL, decision, { operation: changeset.operation, changesetId: changeset.id });
    if (decision.effect === 'deny') return stop(run, row, 'policy_denied', decision.reason ?? 'denied', changeset.id);
    if (!recorded) throw new Error('audit_unavailable');
    const planned = submissionPlan(configuration, decision, changeset);
    if (planned.kind !== 'approval') return planned.kind;
    if (changeset.hash === undefined) return 'refused';
    const submission: Submission = {
      actor: caller.subject,
      groups: caller.groups,
      ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }),
      correlationId: run.correlationId,
      at: deps.now(),
      role: planned.role,
      rule: decision.rule,
    };
    // A refusal means someone moved the change-set meanwhile; the next look sees what it became.
    const sent = await sendForApproval(deps, { notify: configuration.notify, caller, correlationId: run.correlationId, record: changeset, hash: changeset.hash, submission, plan: planned.plan });
    return sent.ok ? 'submitted' : 'refused';
  };

  /** A step whose change-set exists: what the change-set's state means for the run. */
  const follow = async (run: ProcessRun, step: ProcessStep, row: RunStep): Promise<StepAdvance> => {
    const position = row.position;
    const changeset = await repository.ofProcessStep(run.id, position);
    if (changeset === undefined) return stop(run, row, 'step_not_completed', 'changeset_missing');
    const outcome = stepOutcomeOf(changeset.status);
    if (outcome === 'stopped') return stop(run, row, 'step_not_completed', changeset.status, changeset.id);
    if (outcome === 'completed') {
      const written = await writtenTargets(changeset.id);
      if (written === undefined) return stop(run, row, 'read_truncated', 'too_many_records', changeset.id);
      await record(run, row, 'waiting', { status: 'completed', result: { kind: 'write', written } }, { written: written.length }, changeset.id);
      return { kind: 'next' };
    }
    // Looked at once per change-set: after an exclusion the derived one is looked at in its turn.
    const looked = `auto:${changeset.id}`;
    // A change-set that was submitted before (an approver returned it) is the starter's again, whatever was recorded here.
    if (step.submit === 'auto' && changeset.status === 'prepared' && changeset.approvalRound === 0 && row.code !== looked) {
      const submitted = await autoSubmit(run, row, changeset);
      if (typeof submitted !== 'string') return submitted;
      if (run.trigger !== undefined) {
        // TRG-2: nobody is at a chat to confirm a write that needs no approval, or one nobody can approve.
        // The change-set stays prepared and expires by its own rule.
        if (submitted === 'direct') return stop(run, row, 'unconfirmed_write', 'no_approval_required', changeset.id);
        if (submitted === 'unroutable') return stop(run, row, 'unconfirmed_write', 'approval_unroutable', changeset.id);
        // Someone moved the change-set meanwhile (another attempt may have submitted it): the next look sees what it became.
        if (submitted === 'refused') return wait;
      }
      await record(run, row, 'waiting', { status: 'waiting', code: looked }, { submitted: submitted === 'submitted' }, changeset.id);
    }
    return wait;
  };

  /** PRC-4: the step's call, authorized as the starter by the path of a tool call; a refusal is the step's answer. */
  const authorize = async (
    run: ProcessRun,
    row: RunStep,
    configuration: LoadedConfiguration,
    operation: OperationDefinition,
    rawArgs: unknown,
  ): Promise<{ readonly args: Readonly<Record<string, unknown>> } | StepAdvance> => {
    const authorization = await authorizeAsStarter(deps, run, configuration, operation, rawArgs);
    switch (authorization.kind) {
      case 'invalid_arguments':
        return stop(run, row, 'invalid_arguments', 'invalid_arguments');
      case 'denied':
        if (isRateLimited(authorization.decision)) return retryLater;
        return stop(run, row, 'policy_denied', authorization.decision.reason ?? 'denied');
      case 'rate_limit_unavailable':
      case 'audit_unavailable':
        // Retried by the workflow's activity policy; nothing ran.
        throw new Error(authorization.kind);
      case 'allowed':
        break;
    }
    // An operation whose pinned tool could not be checked is not called (CONN-4).
    if (authorization.derivedFrom !== undefined && authorization.derivedFrom.state !== 'ok') return stop(run, row, 'preparation_failed', 'upstream_unavailable');
    return { args: authorization.args };
  };

  /** Half the expiry period: how often a waiting step shows that its run is alive (PRC-7). */
  const keepAliveMs = (): number => (deps.configuration().processRuns.expireAfterHours * HOUR_MS) / 2;

  /** The deadline a waiting wait step holds, or undefined when the row holds none. */
  const deadlineOf = (row: RunStep): number | undefined => {
    if (row.status !== 'waiting' || row.result?.kind !== 'wait') return undefined;
    const until = Date.parse(row.result.until);
    return Number.isNaN(until) ? undefined : until;
  };

  /**
   * A long wait records that it still waits, so the sweep does not take the run for idle. The run is
   * asked back at least every half expiry period and records from a quarter on, so a look that is
   * a little early or late still leaves a margin before the period ends.
   */
  const keepAlive = async (run: ProcessRun, row: RunStep): Promise<void> => {
    if (deps.now().getTime() - run.progressedAt.getTime() < keepAliveMs() / 2 || row.result === undefined) return;
    await record(run, row, 'waiting', { status: 'waiting', result: row.result }, { kept: true });
  };

  /** PRC-11: a step that waits a number of seconds and then lets the run go on. */
  const timer = async (run: ProcessRun, seconds: number, row: RunStep): Promise<StepAdvance> => {
    const now = deps.now().getTime();
    if (row.status === 'pending') {
      const until = now + seconds * 1000;
      await record(run, row, 'pending', { status: 'waiting', result: { kind: 'wait', until: new Date(until).toISOString() } }, { seconds });
      return { kind: 'retry_later', afterMs: Math.min(until - now, keepAliveMs()) };
    }
    const until = deadlineOf(row);
    // A waiting timer without its deadline cannot be finished honestly.
    if (until === undefined) return stop(run, row, 'preparation_failed', 'wait_lost');
    if (now >= until) {
      await record(run, row, 'waiting', { status: 'completed' }, {});
      return { kind: 'next' };
    }
    await keepAlive(run, row);
    return { kind: 'retry_later', afterMs: Math.min(until - now, keepAliveMs()) };
  };

  /**
   * PRC-12: a read of one record, repeated until the step's requirements hold over it. Every poll
   * is authorized and audited as the starter's read. The timeout counts from the first look.
   */
  const poll = async (run: ProcessRun, step: ProcessStep, wait: NonNullable<ProcessStep['poll']>, pending: RunStep, steps: readonly RunStep[]): Promise<StepAdvance> => {
    const now = deps.now().getTime();
    let row = pending;
    let until = deadlineOf(row);
    if (row.status === 'pending') {
      until = now + wait.timeoutSeconds * 1000;
      const result: StepResult = { kind: 'wait', until: new Date(until).toISOString() };
      await record(run, row, 'pending', { status: 'waiting', result }, { timeout_seconds: wait.timeoutSeconds });
      row = { ...row, status: 'waiting', result };
    }
    if (until === undefined) return stop(run, row, 'preparation_failed', 'wait_lost');

    const configuration = deps.configuration();
    const operation = configuration.policy.operations.find((o) => o.id === step.call);
    if (operation === undefined) return stop(run, row, 'operation_missing', 'operation_missing');
    const results = new Map(steps.flatMap((s) => (s.result === undefined || s.stepId === step.id ? [] : [[s.stepId, s.result] as const])));
    const resolved = resolveArgs(step.args, { input: run.input, results });
    if (!resolved.ok) return stop(run, row, 'invalid_arguments', resolved.code);
    // A list argument that is empty leaves nothing to wait for.
    if (resolved.empty) return stop(run, row, 'invalid_arguments', 'empty_list');
    const authorization = await authorize(run, row, configuration, operation, resolved.args);
    if (!('args' in authorization)) return authorization;

    const fields = referencedFields(run.definition.steps).get(step.id) ?? new Set<string>();
    const read = await readStep(deps.readerFor(configuration, run.correlationId), operation.id, authorization.args, configuration.paging.get(operation.id), fields);
    if (!read.ok) return stop(run, row, read.stopCode, read.code);
    if (read.result.kind !== 'record') return stop(run, row, 'read_failed', 'not_one_record');

    const failed = failedRequirement(step.require, { input: run.input, results: new Map([...results, [step.id, read.result]]) });
    if (failed === undefined) {
      await record(run, row, 'waiting', { status: 'completed', result: read.result }, {});
      return { kind: 'next' };
    }
    if (now >= until) return stop(run, row, 'wait_timeout', 'condition_not_met');
    await keepAlive(run, row);
    // Never longer than the keep-alive: a poll interval above it would let the sweep take the run for idle.
    return { kind: 'retry_later', afterMs: Math.min(wait.everySeconds * 1000, until - now, keepAliveMs()) };
  };

  /** A step that was not yet prepared. */
  const prepare = async (run: ProcessRun, step: ProcessStep, row: RunStep, steps: readonly RunStep[], changesetId: string): Promise<StepAdvance> => {
    // An earlier attempt created the change-set and died before recording it: the call was authorized then.
    const existing = await repository.ofProcessStep(run.id, row.position);
    if (existing !== undefined) {
      if (existing.status === 'preparing') await deps.ensureStarted(existing.id);
      await record(run, row, 'pending', { status: 'waiting' }, {}, existing.id);
      return wait;
    }

    const configuration = deps.configuration();
    const operation: OperationDefinition | undefined = configuration.policy.operations.find((o) => o.id === step.call);
    if (operation === undefined) return stop(run, row, 'operation_missing', 'operation_missing');

    const ctx: ResolveContext = { input: run.input, results: new Map(steps.flatMap((s) => (s.result === undefined ? [] : [[s.stepId, s.result] as const]))) };
    const failed = failedRequirement(step.require, ctx);
    if (failed !== undefined) return stop(run, row, 'requirement_failed', failed);
    const resolved = resolveArgs(step.args, ctx);
    if (!resolved.ok) return stop(run, row, 'invalid_arguments', resolved.code);
    if (resolved.empty) {
      await record(run, row, 'pending', { status: 'skipped_empty', result: { kind: 'skipped' } }, {});
      return { kind: 'next' };
    }

    const caller = callerOf(run);
    const authorization = await authorize(run, row, configuration, operation, resolved.args);
    if (!('args' in authorization)) return authorization;

    if (operation.risk === 'read') {
      // PRC-5: the loader checked the paging declaration when the run started; without one now, a list would be one page.
      if (configuration.paging.get(operation.id) === undefined && takesList(run.definition.steps, step.id)) return stop(run, row, 'read_truncated', 'paging_undeclared');
      const fields = referencedFields(run.definition.steps).get(step.id) ?? new Set<string>();
      const read = await readStep(deps.readerFor(configuration, run.correlationId), operation.id, authorization.args, configuration.paging.get(operation.id), fields);
      if (!read.ok) return stop(run, row, read.stopCode, read.code);
      await record(run, row, 'pending', { status: 'read_done', result: read.result }, { items: read.items });
      return { kind: 'next' };
    }

    const opened = await openChangeSet(
      { repository, starter: deps.starter, newId: deps.newId, now: deps.now },
      { configuration, operation, args: authorization.args, caller, correlationId: run.correlationId, processRun: { id: run.id, position: row.position, changesetId } },
    );
    if (!opened.ok) return stop(run, row, 'preparation_failed', opened.code, opened.changeset?.id);
    await record(run, row, 'pending', { status: 'waiting' }, {}, opened.changeset.id);
    return wait;
  };

  return {
    async advanceStep(runId, position, changesetId) {
      const run = await runs.get(runId);
      if (run === undefined) throw new ProcessRunMissingError('process_run_not_found');
      if (run.status !== 'running') return { kind: 'ended', status: run.status, ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }) };
      if (run.cancelRequested) return end(run, 'cancelled');

      const step = run.definition.steps[position];
      const steps = await runs.steps(runId);
      const row = steps[position];
      const idleMs = deps.now().getTime() - run.progressedAt.getTime();
      // PRC-11, PRC-12: a step that waits with a deadline is not idleness. Before the deadline the run
      // waits as declared; a look that comes after it ends the wait by its own rule, not by expiry.
      const waits = row !== undefined && deadlineOf(row) !== undefined;
      if (!(idleMs <= deps.configuration().processRuns.expireAfterHours * HOUR_MS) && !waits) return end(run, 'stopped', 'expired');
      if (step === undefined || row === undefined) {
        // Past the last step: every step is done or skipped.
        if (Number.isInteger(position) && position >= run.definition.steps.length) return end(run, 'completed');
        throw new ProcessRunMissingError('process_step_not_found');
      }
      if (row.status === 'pending' || row.status === 'waiting') {
        // PRC-3: a run goes on only while a role of its starter lists the process.
        const configuration = deps.configuration();
        const listed = rolesOf(callerOf(run), configuration.policy).some((role) => configuration.processGrants.get(role)?.has(run.processId) === true);
        if (!listed) return stop(run, row, 'policy_denied', 'process_not_granted');
      }
      if (row.status === 'pending') {
        // PRC-8: no step is prepared on what an earlier write step no longer holds.
        const earlier = await repository.processRunSteps(run.id);
        if (earlier.some((s) => s.position < position && s.status !== 'completed')) return stop(run, row, 'step_not_completed', 'earlier_step_not_completed');
      }
      switch (row.status) {
        case 'read_done':
        case 'skipped_empty':
        case 'completed':
          return { kind: 'next' };
        case 'stopped':
          // A stopped step ends its run in the same transaction; a running run with one is not expected.
          return end(run, 'stopped', 'step_not_completed');
        case 'waiting':
          if (step.wait !== undefined) return timer(run, step.wait.seconds, row);
          if (step.poll !== undefined) return poll(run, step, step.poll, row, steps);
          return follow(run, step, row);
        case 'pending':
          if (step.wait !== undefined) return timer(run, step.wait.seconds, row);
          if (step.poll !== undefined) return poll(run, step, step.poll, row, steps);
          return prepare(run, step, row, steps, changesetId);
      }
    },

    async notifyRun(changesetId) {
      const changeset = await repository.get(changesetId);
      if (changeset?.processRun === undefined) return;
      await deps.signalRun(changeset.processRun.id);
    },
  };
}
