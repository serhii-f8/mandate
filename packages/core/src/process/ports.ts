// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { AuditEventInput } from '../audit.js';
import type { ProcessRun, RunStatus, RunStep, StepStatus, StopCode } from './run.js';
import type { RunListFilter } from './visibility.js';

/** What a step becomes; its run, ID and position do not change. */
export type RunStepChange = Omit<RunStep, 'runId' | 'stepId' | 'position'>;

/**
 * Storage of runs (PRC-7). Every state change is written with its audit event in one
 * transaction. An ID that is not a UUID is "not found", never an error.
 */
export interface ProcessRunRepository {
  /** Stores the run with one `pending` step per step of its definition. */
  create(run: ProcessRun, audit: AuditEventInput): Promise<void>;
  get(id: string): Promise<ProcessRun | undefined>;
  /**
   * PRC-13: the runs the filter's `visibleTo` may see (`runVisibleTo`), newest first and then by ID
   * descending, after `before` in that order, at most `limit`.
   */
  list(filter: RunListFilter): Promise<readonly ProcessRun[]>;
  /** In position order. */
  steps(id: string): Promise<readonly RunStep[]>;
  /**
   * Compare-and-set on the step's status, only while the run is `running`; undefined when another
   * writer was first or the run ended. Marks progress on the run.
   */
  recordStep(runId: string, stepId: string, from: readonly StepStatus[], next: RunStepChange, audit: AuditEventInput): Promise<RunStep | undefined>;
  /**
   * Ends a running run; false when it had already ended (nothing is written then). With `step`, the
   * step that stopped the run changes in the same transaction, by compare-and-set on its status;
   * when that loses, nothing is written and the answer is false.
   *
   * NTF-1: `notify` names the notification targets that are told the run ended (`runResultTargets`).
   * One notification per target, of the kind of `status`, is queued in the same transaction, and
   * only when this call ended the run: a run cannot be ended and untold, nor told twice.
   */
  end(
    runId: string,
    status: Exclude<RunStatus, 'running'>,
    stopCode: StopCode | undefined,
    audit: AuditEventInput,
    step?: { readonly stepId: string; readonly from: readonly StepStatus[]; readonly change: RunStepChange },
    notify?: readonly string[],
  ): Promise<boolean>;
  requestCancel(runId: string): Promise<'requested' | 'not_running' | 'not_found'>;
  /** IDs of running runs without progress since `before`, oldest first. */
  expired(before: Date, limit: number): Promise<readonly string[]>;
  /** TRG-3: the run the trigger started that is still running, if any. A firing is skipped while one is. */
  runningOfTrigger(triggerId: string): Promise<string | undefined>;
}

/** TRG-3: `create` was given a run of a trigger that already has a running run. Nothing was stored. */
export class TriggerRunExistsError extends Error {
  constructor() {
    super('a run of this trigger is still running');
    this.name = 'TriggerRunExistsError';
  }
}
