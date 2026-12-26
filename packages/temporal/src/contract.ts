// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The contract between `changesetWorkflow` and its starters and activities (EXE-1, EXE-2).
 * Imported by workflow code through `@mandate/temporal/contract`: it must stay pure, with
 * type-only imports, so the workflow bundle pulls in nothing non-deterministic (EXE-10).
 * Workflow code imports the core types it needs from here, never from `@mandate/core`.
 */
import type { ChangeSetStatus, FinishOutcome, RollbackCounts, RollbackOutcome, RunStatus, StopCode, VerificationEnd } from '@mandate/core';

export type { ChangeSetStatus, FinishOutcome, RollbackCounts, RollbackOutcome, RunStatus, StopCode, VerificationEnd } from '@mandate/core';

export const CHANGESET_WORKFLOW = 'changesetWorkflow';
export const DEFAULT_TASK_QUEUE = 'mandate-operations';
export const WAKE_SIGNAL = 'wake';
export const PROGRESS_QUERY = 'progress';
export const PREPARE_MAX_ATTEMPTS = 5;

export interface ExecutionCounts {
  readonly done: number;
  readonly failed: number;
  readonly skipped: number;
}

/** Carried through continue-as-new: where the next run resumes (identifiers and counters only). */
export interface ExecutionResume {
  readonly nextBatch: number;
  readonly counts: ExecutionCounts;
  readonly verified: true;
  /** EXE-12: the last verification round a previous run looked at; absent before verification began. */
  readonly verificationRound?: number;
}

export interface ChangesetWorkflowInput {
  readonly changesetId: string;
  readonly resume?: ExecutionResume;
}

export interface ChangesetWorkflowResult {
  readonly status: ChangeSetStatus;
}

export interface WorkflowProgress extends ExecutionCounts {
  readonly status: ChangeSetStatus;
  readonly total: number;
}

export interface ActivityTuning {
  /** Start-to-close of one `prepare` attempt: the ceiling of a whole preparation (NFR-7). */
  readonly prepareTimeoutMs: number;
  readonly batchHeartbeatMs: number;
  readonly batchTimeoutMs: number;
  readonly batchMaxAttempts: number;
  readonly retryInitialMs: number;
  readonly retryMaxMs: number;
}

/** Heartbeat timeout of `prepare` (fixed): a lost worker is noticed within it. */
export const PREPARE_HEARTBEAT_MS = 60_000;

export const DEFAULT_TUNING: ActivityTuning = {
  prepareTimeoutMs: 3_600_000,
  batchHeartbeatMs: 30_000,
  batchTimeoutMs: 900_000,
  batchMaxAttempts: 10,
  retryInitialMs: 1_000,
  retryMaxMs: 30_000,
};

export interface InspectResult extends ExecutionCounts {
  readonly status: ChangeSetStatus;
  readonly expiresAtMs: number;
  readonly total: number;
  readonly tuning: ActivityTuning;
}

export type BeginResult =
  | ({
      readonly ok: true;
      readonly total: number;
      readonly batchSize: number;
      readonly itemsPerRun: number;
      readonly cancelRequested: boolean;
      /** EXE-12: true when the operation's manifest has `verify_after`; absent means no verification. */
      readonly verifyAfter?: boolean;
      /** EXE-13: true when the change-set is a plan step; absent means outside a plan (no advance). */
      readonly inPlan?: boolean;
      /** PRC-7: true when the change-set is a step of a process run; absent means outside a run (no notification). */
      readonly inRun?: boolean;
      /**
       * EXE-12, EXE-7: true when the change-set's verification began (a stored schedule), so every write
       * happened and a stored cancel stops verification rather than execution; absent otherwise.
       */
      readonly verificationBegun?: boolean;
    } & ExecutionCounts)
  | { readonly ok: false; readonly outcome: 'hash_mismatch' | 'policy_denied' | 'approval_missing'; /** PRC-7: as on the other answer. */ readonly inRun?: boolean };

export interface BatchResult {
  readonly written: number;
  readonly failed: number;
  readonly skipped: number;
  readonly remaining: number;
  readonly cancelRequested: boolean;
  readonly thresholdExceeded: boolean;
}

/** EXE-8: the end of the rollback window in epoch milliseconds, or null when none opens. */
export interface RollbackWindow {
  readonly untilMs: number | null;
}

export type BeginRollbackResult =
  | { readonly ok: true; readonly nextBatch: number; readonly itemsPerRun: number }
  | { readonly ok: false; readonly outcome: 'hash_mismatch' | 'executor_error' };

/** Counts of one rollback batch; `remaining` is the rollbackable count after it, `empty` an empty claim. */
export interface RollbackBatchResult extends RollbackCounts {
  readonly remaining: number;
  readonly empty: boolean;
}

/**
 * EXE-12: the stored verification schedule in epoch milliseconds, the wait between looks, the last
 * round in which an item missed (0 when none) and the pending count; `ok: false` when there is
 * nothing to verify (the change-set is no longer executing, or no schedule is stored and the
 * operation has no `verify_after`). A verification that began keeps its stored schedule even when
 * the operation lost `verify_after` since; `everyMs` is then 30000.
 */
export type BeginVerificationResult =
  | {
      readonly ok: true;
      readonly firstAtMs: number;
      readonly untilMs: number;
      readonly everyMs: number;
      readonly round: number;
      readonly pending: number;
    }
  | { readonly ok: false };

/** EXE-12: one chunk of a verification round. */
export interface VerifyBatchResult {
  /** Items this chunk confirmed. */
  readonly confirmed: number;
  /** Pending items this round has not looked at yet; 0 when `cancelRequested`. */
  readonly left: number;
  /** Pending items in total. */
  readonly pending: number;
  /** A stored cancel request: nothing was read, verification stops (EXE-7). */
  readonly cancelRequested: boolean;
}

export interface ChangesetActivities {
  inspect(changesetId: string): Promise<InspectResult>;
  prepare(changesetId: string): Promise<{ status: ChangeSetStatus }>;
  expire(changesetId: string): Promise<void>;
  beginExecution(changesetId: string, options: { verified: boolean }): Promise<BeginResult>;
  executeBatch(changesetId: string, batchNo: number): Promise<BatchResult>;
  finishExecution(changesetId: string, outcome: FinishOutcome): Promise<{ status: ChangeSetStatus }>;
  openRollbackWindow(changesetId: string): Promise<RollbackWindow>;
  beginRollback(changesetId: string): Promise<BeginRollbackResult>;
  rollbackBatch(changesetId: string, batchNo: number): Promise<RollbackBatchResult>;
  finishRollback(changesetId: string, outcome: RollbackOutcome): Promise<{ status: ChangeSetStatus }>;
  beginVerification(changesetId: string): Promise<BeginVerificationResult>;
  verifyBatch(changesetId: string, round: number): Promise<VerifyBatchResult>;
  finishVerification(changesetId: string, end: VerificationEnd): Promise<void>;
  /**
   * EXE-13: starts the next step of the finished change-set's plan when this one is `completed` and
   * the next one `approved`, through the executor's start with actor `system`; `started: false` for
   * every other case and every refusal (the start's own audit rows are the record).
   */
  advancePlan(changesetId: string): Promise<{ started: boolean }>;
}

/** The workflow of one process run (PRC-7, ADR 0080); its workflow ID is the run ID. */
export const PROCESS_WORKFLOW = 'processWorkflow';
/** Tells a run that a change-set of it changed. It carries no data: the run reads the state through an activity. */
export const PROCESS_STEP_SIGNAL = 'stepChanged';
/** How long a run waits for that signal before it looks by itself, so a lost signal delays a run and never strands it. */
export const PROCESS_LOOK_MS = 900_000;
/** How long a run waits after a `calls_per_minute` refusal of a step: the next minute window. */
export const PROCESS_RATE_RETRY_MS = 60_000;

/** The waits of a run. The activity hands them to the workflow with its answer, as `inspect` hands the tuning to `changesetWorkflow`. */
export interface ProcessTuning {
  readonly lookMs: number;
  readonly rateRetryMs: number;
}

/** Identifiers only. `nextStep` is where a continued run resumes. */
export interface ProcessWorkflowInput {
  readonly runId: string;
  readonly nextStep?: number;
}

export interface ProcessWorkflowResult {
  readonly status: Exclude<RunStatus, 'running'>;
  readonly stopCode?: StopCode;
}

export type StepAdvance =
  /** The step is done or was skipped: go on to the next position. */
  | { readonly kind: 'next' }
  /** The step's change-set waits for a person or runs: look again on the signal, or after `lookMs` without one. */
  | { readonly kind: 'wait'; readonly lookMs: number }
  /** `calls_per_minute` refused the step: try it again after `afterMs`. */
  | { readonly kind: 'retry_later'; readonly afterMs: number }
  /** The run ended; the activity recorded it. */
  | { readonly kind: 'ended'; readonly status: Exclude<RunStatus, 'running'>; readonly stopCode?: StopCode };

export interface ProcessActivities {
  /**
   * Looks at step `position` of the run and moves it as far as it goes now: prepares it when it
   * was not yet, or looks at its change-set. Idempotent. `changesetId` is drawn by the workflow,
   * so a repeated attempt of a write step names the same change-set. A position past the last
   * step completes the run.
   */
  advanceStep(runId: string, position: number, changesetId: string): Promise<StepAdvance>;
}

/** Added to the change-set activities: tells the run of a change-set, if it has one, that the change-set changed. */
export interface ProcessNotifyActivities {
  notifyRun(changesetId: string): Promise<void>;
}
