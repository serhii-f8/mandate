// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The activities of `processWorkflow` (PRC-4 to PRC-7, ADR 0080). A step goes through the same
 * call path as a tool call (ADR 0079): arguments, policy with its audit row, `calls_per_minute`,
 * then the read or the change-set. Each call reads the truth from PostgreSQL and is idempotent,
 * so the workflow may repeat it. Nothing here uses a model, and upstream content is data.
 */
import type { LoadedConfiguration, OperationPaging } from '@mandate/config';
import {
  failedRequirement,
  processAuditEvent,
  referencedFields,
  resolveArgs,
  stepOutcomeOf,
  type AuditEventInput,
  type AuditLog,
  type Caller,
  type ChangeSetRecord,
  type ChangeSetRepository,
  type OperationDefinition,
  type ProcessRun,
  type ProcessRunRepository,
  type ProcessStep,
  type RateCounter,
  type ResolveContext,
  type RunStatus,
  type RunStep,
  type RunStepChange,
  type StepResult,
  type StepStatus,
  type StopCode,
  type Submission,
  type UpstreamReader,
  type WorkflowStarter,
} from '@mandate/core';
import { PROCESS_LOOK_MS, PROCESS_RATE_RETRY_MS, type ProcessActivities, type ProcessNotifyActivities, type ProcessTuning, type StepAdvance } from '@mandate/temporal';
import { authorizeOperationCall, openChangeSet, recordDecision, sendForApproval, snapshotOf, submissionPlan } from '@mandate/upstream';
import { ApplicationFailure } from '@temporalio/common';

/** The most records a read step keeps, and the most written targets a write step hands on (PRC-5). */
export const MAX_STEP_RECORDS = 5000;
/** The decision row of a submission carries this tool name on every channel. */
const SUBMIT_TOOL = 'submit_for_approval';
const ITEMS_PAGE = 500;
const HOUR_MS = 3_600_000;

export interface ProcessActivityDeps {
  readonly runs: ProcessRunRepository;
  readonly repository: ChangeSetRepository;
  /** The worker's current configuration (it changes on SIGHUP): policy and operations are always the current ones. */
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
  /** The waits handed to the workflow. Default: a look every 15 minutes, a rate retry after one minute. */
  readonly tuning?: ProcessTuning;
}

type Details = Readonly<Record<string, string | number | boolean>>;

function callerOf(run: ProcessRun): Caller {
  const { subject, groups, clientId } = run.starter;
  return { subject, groups, ...(clientId === undefined ? {} : { clientId }) };
}

function pick(item: Readonly<Record<string, unknown>>, fields: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) if (Object.hasOwn(item, field)) out[field] = item[field];
  return out;
}

type ReadStep = { readonly ok: true; readonly result: StepResult; readonly items: number } | { readonly ok: false; readonly stopCode: 'read_truncated' | 'read_failed'; readonly code: string };

/**
 * Runs a read step (PRC-5): one call, or every page of an operation that declares its paging.
 * A page the upstream cut short, or more than `MAX_STEP_RECORDS` records, is `read_truncated`:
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
  const walk = paging !== undefined && paging !== 'none' ? paging : undefined;
  for (let page = 1; ; page += 1) {
    const read = await reader.read(operationId, walk === undefined ? args : { ...args, [walk.pageArg]: page, [walk.pageSizeArg]: walk.pageSize });
    if (!read.ok) return { ok: false, stopCode: 'read_failed', code: read.code };
    if (read.truncated) return { ok: false, stopCode: 'read_truncated', code: 'truncated' };
    for (const item of read.items) items.push(pick(item, fields));
    if (items.length > MAX_STEP_RECORDS) return { ok: false, stopCode: 'read_truncated', code: 'too_many_records' };
    // A short page is the last one; a full one is followed until an empty page.
    if (walk === undefined || read.items.length < walk.pageSize) break;
  }
  const [only] = items;
  // An operation that declares no paging answers one record; anything else is kept as a list, which a `value` reference does not resolve.
  if (paging === undefined && items.length === 1 && only !== undefined) return { ok: true, result: { kind: 'record', value: only }, items: 1 };
  return { ok: true, result: { kind: 'list', items }, items: items.length };
}

export function createProcessActivities(deps: ProcessActivityDeps): ProcessActivities & ProcessNotifyActivities {
  const { runs, repository } = deps;
  const wait: StepAdvance = { kind: 'wait', lookMs: deps.tuning?.lookMs ?? PROCESS_LOOK_MS };
  const retryLater: StepAdvance = { kind: 'retry_later', afterMs: deps.tuning?.rateRetryMs ?? PROCESS_RATE_RETRY_MS };

  const event = (run: ProcessRun, action: 'process.step' | 'process.ended', details: Details, changesetId?: string): AuditEventInput =>
    processAuditEvent({
      id: deps.newId(),
      action,
      actor: run.starter.subject,
      ...(run.starter.clientId === undefined ? {} : { clientId: run.starter.clientId }),
      runId: run.id,
      processId: run.processId,
      correlationId: run.correlationId,
      ...(changesetId === undefined ? {} : { changesetId }),
      details,
    });

  /** The run as it ended, when another attempt or a cancel was first. */
  const asEnded = async (runId: string): Promise<StepAdvance> => {
    const run = await runs.get(runId);
    if (run === undefined || run.status === 'running') throw new Error('process run changed during the step');
    return { kind: 'ended', status: run.status, ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }) };
  };

  const end = async (run: ProcessRun, status: Exclude<RunStatus, 'running'>, stopCode?: StopCode): Promise<StepAdvance> => {
    const ended = await runs.end(run.id, status, stopCode, event(run, 'process.ended', { status, ...(stopCode === undefined ? {} : { stop_code: stopCode }) }));
    return ended ? { kind: 'ended', status, ...(stopCode === undefined ? {} : { stopCode }) } : asEnded(run.id);
  };

  /** Stops the run at a step: the step and the run change in one transaction (PRC-7). `code` is a fixed code or a requirement's code, never a value. */
  const stop = async (run: ProcessRun, row: RunStep, stopCode: StopCode, code: string, changesetId?: string): Promise<StepAdvance> => {
    const ended = await runs.end(
      run.id,
      'stopped',
      stopCode,
      event(run, 'process.ended', { status: 'stopped', stop_code: stopCode, step: row.stepId, code }, changesetId),
      { stepId: row.stepId, from: [row.status], change: { status: 'stopped', code } },
    );
    return ended ? { kind: 'ended', status: 'stopped', stopCode } : asEnded(run.id);
  };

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
  const autoSubmit = async (run: ProcessRun, row: RunStep, changeset: ChangeSetRecord): Promise<StepAdvance | 'submitted' | 'left'> => {
    const configuration = deps.configuration();
    const caller = callerOf(run);
    const decision = snapshotOf(configuration).engine.evaluate({ caller, operationId: changeset.operation, args: changeset.args });
    const recorded = await recordDecision(deps, { caller, correlationId: run.correlationId }, SUBMIT_TOOL, decision, { operation: changeset.operation, changesetId: changeset.id });
    if (decision.effect === 'deny') return stop(run, row, 'policy_denied', decision.reason ?? 'denied', changeset.id);
    if (!recorded) throw new Error('audit_unavailable');
    const planned = submissionPlan(configuration, decision, changeset);
    if (planned.kind !== 'approval' || changeset.hash === undefined) return 'left';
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
    return sent.ok ? 'submitted' : 'left';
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
    if (step.submit === 'auto' && changeset.status === 'prepared' && row.code !== looked) {
      const submitted = await autoSubmit(run, row, changeset);
      if (typeof submitted !== 'string') return submitted;
      await record(run, row, 'waiting', { status: 'waiting', code: looked }, { submitted: submitted === 'submitted' }, changeset.id);
    }
    return wait;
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
    const authorization = await authorizeOperationCall(
      { audit: deps.audit, rateCounter: deps.rateCounter, newId: deps.newId, wallClock: deps.now },
      { caller, correlationId: run.correlationId, snapshot: snapshotOf(configuration), operation, tool: operation.toolName, rawArgs: resolved.args },
    );
    switch (authorization.kind) {
      case 'invalid_arguments':
        return stop(run, row, 'invalid_arguments', 'invalid_arguments');
      case 'denied':
        // POL-4: the next minute window may allow it; a run is not stopped by its own pace.
        if (authorization.decision.reason === 'limit_exceeded' && authorization.decision.detail === 'calls_per_minute') return retryLater;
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

    if (operation.risk === 'read') {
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
      if (run === undefined) throw ApplicationFailure.nonRetryable('process_run_not_found');
      if (run.status !== 'running') return { kind: 'ended', status: run.status, ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }) };
      if (run.cancelRequested) return end(run, 'cancelled');
      const idleMs = deps.now().getTime() - run.progressedAt.getTime();
      if (!(idleMs <= deps.configuration().processRuns.expireAfterHours * HOUR_MS)) return end(run, 'stopped', 'expired');

      const step = run.definition.steps[position];
      const steps = await runs.steps(runId);
      const row = steps[position];
      if (step === undefined || row === undefined) {
        // Past the last step: every step is done or skipped.
        if (Number.isInteger(position) && position >= run.definition.steps.length) return end(run, 'completed');
        throw ApplicationFailure.nonRetryable('process_step_not_found');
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
          return follow(run, step, row);
        case 'pending':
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

/**
 * The change-set activities that seal or end a change-set outside its execution tell its run
 * afterwards (PRC-7), so a `submit: auto` step is submitted when its preparation ends and not at
 * the next look. Activity bodies only: `changesetWorkflow` records no new command for it. Best
 * effort: the run looks by itself on its timer, so a notification that fails delays it and no more.
 */
export function withRunNotification<A extends { prepare(changesetId: string): Promise<unknown>; expire(changesetId: string): Promise<unknown> }>(
  activities: A,
  notifyRun: (changesetId: string) => Promise<void>,
  onError: (error: unknown) => void,
): A {
  const told = async <T>(changesetId: string, result: T): Promise<T> => {
    try {
      await notifyRun(changesetId);
    } catch (error) {
      onError(error);
    }
    return result;
  };
  return {
    ...activities,
    prepare: async (changesetId: string) => told(changesetId, await activities.prepare(changesetId)),
    expire: async (changesetId: string) => told(changesetId, await activities.expire(changesetId)),
  };
}
