// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The guards of a run step, asked again immediately before its change-set's first write (PRC-15,
 * ADR 0094). They held when the step was prepared; hours of approval may have passed since. The
 * reads they stand on are made again by the path of a step's read (`advance-step.ts`), as the
 * starter. When they no longer hold, the guard stops the run and answers why; nothing was written.
 * The stored results are not replaced: later steps were declared against the first read.
 */
import type { LoadedConfiguration } from '@mandate/config';
import {
  failedRequirement,
  guardSources,
  referencedFields,
  resolveArgs,
  type AuditLog,
  type ChangeSetRecord,
  type ChangeSetRepository,
  type ProcessRun,
  type ProcessRunRepository,
  type ProcessStep,
  type RateCounter,
  type RunGuardFailure,
  type RunStep,
  type StepResult,
  type StopCode,
  type UpstreamReader,
} from '@mandate/core';
import { authorizeAsStarter, isRateLimited, readStep, stopRun, takesList } from './advance-step.js';

export interface RunGuardDeps {
  readonly runs: Pick<ProcessRunRepository, 'get' | 'steps' | 'end'>;
  readonly repository: Pick<ChangeSetRepository, 'ofProcessStep'>;
  /** A reader carries the correlation ID of the run it reads for, so it is made per check. */
  readonly readerFor: (configuration: LoadedConfiguration, correlationId: string) => UpstreamReader;
  readonly audit: AuditLog;
  readonly rateCounter: RateCounter;
  readonly newId: () => string;
  readonly now: () => Date;
  /** Called after every upstream call, so the pages of a long list keep the activity alive. */
  readonly heartbeat?: () => void;
}

/** A guard's read failed or may not be made yet: nothing is decided, so the check is to be repeated. `code` is a fixed code, never a value. */
export class RunGuardReadError extends Error {
  constructor(readonly code: string) {
    super(`guard read: ${code}`);
    this.name = 'RunGuardReadError';
  }
}

export type RunGuardResult = { readonly ok: true } | { readonly ok: false; readonly outcome: RunGuardFailure };

export interface RunGuard {
  /** Whether the run step this change-set is may write now. A change-set outside a run may. */
  check(changeset: ChangeSetRecord): Promise<RunGuardResult>;
}

/** Why the guard stops a run: the stop code of the run, the code of its step, and the answer. */
interface Refusal {
  readonly stopCode: StopCode;
  readonly code: string;
  readonly outcome: RunGuardFailure;
}

const refusal = (outcome: Exclude<RunGuardFailure, 'process_ended'>, code: string): Refusal => ({ stopCode: outcome, code, outcome });

/** The answer that goes with a stop code the guard ends a run with; undefined for a run that ended otherwise. */
function outcomeOf(stopCode: StopCode | undefined): RunGuardFailure | undefined {
  switch (stopCode) {
    case 'requirement_failed':
    case 'policy_denied':
    case 'read_truncated':
      return stopCode;
    case 'operation_missing':
      return 'policy_denied';
    default:
      return undefined;
  }
}

/** Whether a run may still start a write: once someone asked to cancel it, none starts; its workflow ends it. */
function goesOn(run: ProcessRun | undefined): run is ProcessRun {
  return run?.status === 'running' && !run.cancelRequested;
}

export function createRunGuard(deps: RunGuardDeps): (configuration: LoadedConfiguration) => RunGuard {
  const { runs, repository, heartbeat } = deps;

  type Standing = { readonly ended: RunGuardFailure } | { readonly run: ProcessRun; readonly row: RunStep; readonly step: ProcessStep; readonly rows: readonly RunStep[] };

  /** The run and the waiting step the change-set is, or how that ended. */
  const standing = async (changesetId: string, runId: string, position: number): Promise<Standing> => {
    const run = await runs.get(runId);
    if (run === undefined) return { ended: 'process_ended' };
    const rows = await runs.steps(runId);
    const row = rows[position];
    // An earlier attempt stopped the run here and died before its answer was recorded: the same answer again.
    if (run.status === 'stopped' && row?.status === 'stopped') return { ended: outcomeOf(run.stopCode) ?? 'process_ended' };
    const step = run.definition.steps[position];
    if (!goesOn(run) || row?.status !== 'waiting' || step === undefined) return { ended: 'process_ended' };
    if ((await repository.ofProcessStep(runId, position))?.id !== changesetId) return { ended: 'process_ended' };
    return { run, row, step, rows };
  };

  /** Reads one source again, with the arguments it was first read with. */
  const readAgain = async (configuration: LoadedConfiguration, reader: UpstreamReader, run: ProcessRun, source: ProcessStep, stored: ReadonlyMap<string, StepResult>): Promise<StepResult | Refusal> => {
    // An operation that is no longer a read is not the one the guard asked; it is never called here.
    const operation = configuration.policy.operations.find((o) => o.id === source.call && o.risk === 'read');
    if (operation === undefined) return { stopCode: 'operation_missing', code: 'operation_missing', outcome: 'policy_denied' };
    const resolved = resolveArgs(source.args, { input: run.input, results: stored });
    if (!resolved.ok) return refusal('policy_denied', resolved.code);
    // As when the step was reached: an empty list argument reads nothing, and no requirement over it holds.
    if (resolved.empty) return { kind: 'skipped' };

    const authorization = await authorizeAsStarter(deps, run, configuration, operation, resolved.args);
    switch (authorization.kind) {
      case 'invalid_arguments':
        return refusal('policy_denied', authorization.kind);
      case 'denied':
        if (isRateLimited(authorization.decision)) throw new RunGuardReadError('rate_limited');
        return refusal('policy_denied', authorization.decision.reason ?? 'denied');
      case 'rate_limit_unavailable':
      case 'audit_unavailable':
        throw new RunGuardReadError(authorization.kind);
      case 'allowed':
        break;
    }
    // An operation whose pinned tool could not be checked is not called (CONN-4).
    if (authorization.derivedFrom !== undefined && authorization.derivedFrom.state !== 'ok') throw new RunGuardReadError('upstream_unavailable');

    const paging = configuration.paging.get(operation.id);
    // PRC-5: without a paging declaration a list would be one page of it.
    if (paging === undefined && takesList(run.definition.steps, source.id)) return refusal('read_truncated', 'paging_undeclared');
    const fields = referencedFields(run.definition.steps).get(source.id) ?? new Set<string>();
    const read = await readStep(reader, operation.id, authorization.args, paging, fields);
    if (!read.ok) {
      if (read.stopCode === 'read_truncated') return refusal('read_truncated', read.code);
      throw new RunGuardReadError(read.code);
    }
    if (source.poll !== undefined && read.result.kind !== 'record') throw new RunGuardReadError('not_one_record');
    return read.result;
  };

  return (configuration) => ({
    async check(changeset) {
      if (changeset.processRun === undefined) return { ok: true };
      const { id: runId, position } = changeset.processRun;
      const found = await standing(changeset.id, runId, position);
      if ('ended' in found) return { ok: false, outcome: found.ended };
      const { run, row, step, rows } = found;

      const stop = async ({ stopCode, code, outcome }: Refusal): Promise<RunGuardResult> => {
        if (await stopRun({ runs, configuration: () => configuration, newId: deps.newId }, run, row, stopCode, code, changeset.id)) return { ok: false, outcome };
        // Another attempt or a cancel was first: how it ended is the answer.
        const now = await standing(changeset.id, runId, position);
        if (!('ended' in now)) throw new Error('process run changed during the guard');
        return { ok: false, outcome: now.ended };
      };

      const upstream = deps.readerFor(configuration, run.correlationId);
      const reader: UpstreamReader = {
        read: async (operationId, args) => {
          const page = await upstream.read(operationId, args);
          heartbeat?.();
          return page;
        },
      };
      const stored: ReadonlyMap<string, StepResult> = new Map(rows.flatMap((r) => (r.result === undefined ? [] : [[r.stepId, r.result] as const])));
      const results = new Map(stored);
      for (const at of guardSources(run.definition, position)) {
        const source = run.definition.steps[at];
        if (source === undefined) continue; // guardSources answers positions of this definition
        const result = await readAgain(configuration, reader, run, source, stored);
        if ('outcome' in result) return stop(result);
        results.set(source.id, result);
      }
      const failed = failedRequirement(step.require, { input: run.input, results });
      if (failed !== undefined) return stop(refusal('requirement_failed', failed));
      // The reads take time: one more look narrows the window in which a cancel is missed; it cannot close it.
      return goesOn(await runs.get(runId)) ? { ok: true } : { ok: false, outcome: 'process_ended' };
    },
  });
}
