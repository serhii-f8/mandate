// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * A run of a declared process (PRC-7, ADR 0080): one row per run and one per step. A write step
 * is an ordinary change-set; the run only records which one and waits for it.
 */
import type { AuditEventInput } from '../audit.js';
import type { ChangeSetStatus } from '../changeset/model.js';
import type { ProcessDefinition, StepResult } from './model.js';

export type RunStatus = 'running' | 'completed' | 'stopped' | 'cancelled';

/** Why a run stopped (PRC-7). A closed set: an answer and an audit row carry one of these, never free text. */
export const STOP_CODES = [
  /** A write step's change-set ended in any state but `completed`. */
  'step_not_completed',
  'policy_denied',
  'invalid_arguments',
  'requirement_failed',
  /** A read answered part of a list, or more than a run may hold. */
  'read_truncated',
  'read_failed',
  /** The step's operation is not in the active configuration, or is disabled. */
  'operation_missing',
  'preparation_failed',
  'expired',
  /** PRC-12: the condition of a `wait_until` step did not hold before its timeout. */
  'wait_timeout',
  /** TRG-2: a write of a triggered run needed no approval, and nobody is there to confirm it. */
  'unconfirmed_write',
] as const;
export type StopCode = (typeof STOP_CODES)[number];

export type StepStatus = 'pending' | 'read_done' | 'skipped_empty' | 'waiting' | 'completed' | 'stopped';

/** Who started the run. Every step is authorized as this caller, with the configuration of that moment (PRC-4). */
export interface RunStarter {
  readonly subject: string;
  readonly groups: readonly string[];
  readonly clientId?: string;
}

export interface ProcessRun {
  readonly id: string;
  readonly processId: string;
  /** The definition as it was when the run started; a later configuration does not change a run's steps. */
  readonly definition: ProcessDefinition;
  readonly starter: RunStarter;
  readonly input: Readonly<Record<string, unknown>>;
  readonly configHash: string;
  readonly correlationId: string;
  readonly status: RunStatus;
  readonly stopCode?: StopCode;
  readonly cancelRequested: boolean;
  /** TRG-2: the ID of the trigger that started the run; absent when a caller started it with the process tool. */
  readonly trigger?: string;
  readonly createdAt: Date;
  /** The last time a step changed; expiry counts from here. */
  readonly progressedAt: Date;
}

/** A step of a run. The change-set of a write step is found through the change-set's own `processRun`, which moves with an exclusion (CS-5). */
export interface RunStep {
  readonly runId: string;
  readonly stepId: string;
  /** 0-based position in the definition. */
  readonly position: number;
  readonly status: StepStatus;
  /** What later steps may refer to: referenced fields of a read, written target IDs of a write. */
  readonly result?: StepResult;
  /** The requirement code or refusal reason of a stopped step. */
  readonly code?: string;
}

/**
 * What a write step's change-set means for its run: only `completed` lets the run go on
 * (no item failed and none unconfirmed, as for a plan step, EXE-13). Everything that can still
 * move toward it waits; every other state stops the run.
 */
export function stepOutcomeOf(status: ChangeSetStatus): 'wait' | 'completed' | 'stopped' {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'preparing':
    case 'prepared':
    case 'pending_approval':
    case 'approved':
    case 'executing':
      return 'wait';
    default:
      return 'stopped';
  }
}

/** The change-set of a write step, as the rollback rule sees it. */
export interface RunStepState {
  readonly position: number;
  readonly changesetId: string;
  readonly status: ChangeSetStatus;
  readonly written: number;
}

/**
 * PRC-8: the rule of a plan (CS-9), over the write steps of a run. A later step blocks the
 * rollback of an earlier one while it is `executing` or `rolling_back`, or when it wrote items
 * and is not `rolled_back`. The step itself must be among `steps`: a run that cannot be read
 * allows nothing.
 */
export function runAllowsRollback(position: number, steps: readonly RunStepState[]): boolean {
  if (!steps.some((s) => s.position === position)) return false;
  return steps.every(
    (s) => s.position <= position || (s.status !== 'executing' && s.status !== 'rolling_back' && (s.written === 0 || s.status === 'rolled_back')),
  );
}

/**
 * PRC-8: whether the write step at `position` may start executing: every earlier write step of
 * the run is `completed`. A step rolled back, failed or still open blocks the steps after it, so a
 * step never runs on what an earlier one no longer holds. The step itself must be among `steps`.
 */
export function runStepMayStart(position: number, steps: readonly RunStepState[]): boolean {
  if (!steps.some((s) => s.position === position)) return false;
  return steps.every((s) => s.position >= position || s.status === 'completed');
}

/**
 * PRC-7: whether a run may still start a write. An ended run may not, nor one somebody asked to
 * cancel: its workflow ends it at its next look, and until then no write starts. The start and the
 * guard before the first write (PRC-15) both ask here, so they cannot disagree.
 */
export function runGoesOn(run: Pick<ProcessRun, 'status' | 'cancelRequested'>): boolean {
  return run.status === 'running' && !run.cancelRequested;
}

/** PRC-9: an audit event of a run. Details are IDs, codes and counts; never an input or an argument value (SEC-3). */
export function processAuditEvent(input: {
  readonly id: string;
  readonly action: 'process.started' | 'process.step' | 'process.ended';
  readonly actor: string;
  readonly clientId?: string;
  readonly runId: string;
  readonly processId: string;
  readonly correlationId: string;
  readonly changesetId?: string;
  readonly details: Readonly<Record<string, string | number | boolean>>;
}): AuditEventInput {
  return {
    id: input.id,
    actor: input.actor,
    ...(input.clientId === undefined ? {} : { clientId: input.clientId }),
    action: input.action,
    subject: input.processId,
    outcome: 'ok',
    correlationId: input.correlationId,
    ...(input.changesetId === undefined ? {} : { changesetId: input.changesetId }),
    details: { run_id: input.runId, ...input.details },
  };
}

/** How long a run waits for the signal of a change before it looks by itself, so a lost signal delays a run and never strands it. */
export const PROCESS_LOOK_MS = 900_000;
/** How long a run waits after a `calls_per_minute` refusal of a step: the next minute window. */
export const PROCESS_RATE_RETRY_MS = 60_000;

/** The waits of a run; they travel with the answer of a step, never in workflow code. */
export interface ProcessTuning {
  readonly lookMs: number;
  readonly rateRetryMs: number;
}

/** What looking at a step of a run answered (PRC-7). */
export type StepAdvance =
  /** The step is done or was skipped: go on to the next position. */
  | { readonly kind: 'next' }
  /** The step's change-set waits for a person or runs: look again on the signal, or after `lookMs` without one. */
  | { readonly kind: 'wait'; readonly lookMs: number }
  /** `calls_per_minute` refused the step: try it again after `afterMs`. */
  | { readonly kind: 'retry_later'; readonly afterMs: number }
  /** The run ended; the look recorded it. */
  | { readonly kind: 'ended'; readonly status: Exclude<RunStatus, 'running'>; readonly stopCode?: StopCode };
