// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What the trusted pages and the approval views show of a process run (UI-8, APR-5, ADR 0080):
 * identifiers, titles, statuses and codes. Never an input, an argument or anything a step read
 * (SEC-3). A run's page is for its starter, for roles with `view_audit` and, when a trigger
 * started the run, for roles that list its process (TRG-2); anyone else, an unknown ID and a
 * malformed ID are answered alike (SEC-1).
 */
import {
  canView,
  runGoesOn,
  runVisibleTo,
  type ChangeSetRecord,
  type ChangeSetRepository,
  type ChangeSetStatus,
  type ProcessRun,
  type ProcessRunRepository,
  type ProcessStep,
  type RunStep,
  type RunStatus,
  type StepStatus,
  type StopCode,
} from '@mandate/core';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RunViewer {
  readonly subject: string;
  readonly roles: readonly string[];
}

export interface RunAccess {
  readonly runs: Pick<ProcessRunRepository, 'get' | 'steps'>;
  /** Whether one of the roles has `view_audit` in the current configuration. */
  readonly mayViewAudit: (roles: readonly string[]) => boolean;
  /** TRG-2: whether one of the roles lists the process. Absent: a triggered run is shown to audit viewers only. */
  readonly listsProcess?: (roles: readonly string[], processId: string) => boolean;
}

export interface RunPageStep {
  readonly id: string;
  readonly operation: string;
  readonly status: StepStatus;
  /** Of a stopped step only: a fixed code or the code of the requirement that failed. */
  readonly code?: string;
  /** PRC-11, PRC-12: the step waits for a time (it has no operation) or for a condition over what its operation reads. */
  readonly wait?: 'time' | 'condition';
  /** PRC-14: while the step waits, when the timer ends or the condition is given up (ISO time). */
  readonly until?: string;
  /** PRC-14: while a condition is waited for, the seconds between two looks. */
  readonly every?: number;
  /** The change-set that holds a write step now; `visible` when the viewer may open its page. */
  readonly changeset?: { readonly id: string; readonly status: ChangeSetStatus; readonly visible: boolean };
}

export interface RunPage {
  readonly id: string;
  readonly processId: string;
  readonly title: string;
  readonly status: RunStatus;
  readonly stopCode?: StopCode;
  readonly startedAt: string;
  /** When the run last moved: a step changed, or it ended. */
  readonly progressedAt: string;
  /** TRG-2: the trigger that started the run. */
  readonly trigger?: string;
  readonly steps: readonly RunPageStep[];
}

/** APR-5: the run a change-set is a step of. `visible` is present on answers for a viewer: whether the run's page is theirs to open. */
export interface RunBlock {
  readonly id: string;
  readonly processId: string;
  readonly title: string;
  /** The step's ID in the process. */
  readonly step: string;
  /** 1-based. */
  readonly position: number;
  readonly of: number;
  readonly visible?: boolean;
  /** PRC-7: the run ended, or was asked to cancel, before the change-set was started, so it will not be. Absent otherwise. */
  readonly ended?: true;
}

/** The rule is `runVisibleTo` of core, which the list of runs filters by as well (PRC-13). */
const maySee = (access: RunAccess, run: ProcessRun, viewer: RunViewer): boolean =>
  runVisibleTo(
    {
      subject: viewer.subject,
      // TRG-2: a triggered run's starter is a service account; those who could start the process look after it.
      triggerProcessIds: access.listsProcess?.(viewer.roles, run.processId) === true ? [run.processId] : [],
      all: access.mayViewAudit(viewer.roles),
    },
    run,
  );

/**
 * What a wait step waits for and, while it waits, until when (PRC-14). The deadline is in the
 * step's result, which is cleared when the run ends (PRC-10): an ended run has none to show.
 */
export function waitOf(step: ProcessStep | undefined, row: Pick<RunStep, 'status' | 'result'>): Pick<RunPageStep, 'wait' | 'until' | 'every'> {
  const wait = step?.wait !== undefined ? ('time' as const) : step?.poll !== undefined ? ('condition' as const) : undefined;
  if (wait === undefined) return {};
  const until = row.status === 'waiting' && row.result?.kind === 'wait' ? row.result.until : undefined;
  return { wait, ...(until === undefined ? {} : { until }), ...(until === undefined || step?.poll === undefined ? {} : { every: step.poll.everySeconds }) };
}

/** Steps whose change-set, if any, is worth naming. */
const HOLDS_CHANGESET: readonly StepStatus[] = ['waiting', 'completed', 'stopped'];

/** The run for its page, or undefined when the viewer may not see it or it does not exist. */
export async function runPage(
  deps: RunAccess & { readonly repository: Pick<ChangeSetRepository, 'ofProcessStep' | 'approvals'> },
  runId: string,
  viewer: RunViewer,
): Promise<RunPage | undefined> {
  if (!UUID.test(runId)) return undefined;
  const run = await deps.runs.get(runId);
  if (run === undefined || !maySee(deps, run, viewer)) return undefined;
  const rows = await deps.runs.steps(run.id);
  const steps: RunPageStep[] = [];
  for (const row of rows) {
    const holder = HOLDS_CHANGESET.includes(row.status) ? await deps.repository.ofProcessStep(run.id, row.position) : undefined;
    const step = run.definition.steps[row.position];
    steps.push({
      id: row.stepId,
      operation: step?.call ?? '',
      status: row.status,
      ...waitOf(step, row),
      // A waiting step's code is the run's own marker, not something to show.
      ...(row.status === 'stopped' && row.code !== undefined ? { code: row.code } : {}),
      ...(holder === undefined ? {} : { changeset: { id: holder.id, status: holder.status, visible: canView(holder, await deps.repository.approvals(holder.id), viewer) } }),
    });
  }
  return {
    id: run.id,
    processId: run.processId,
    title: run.definition.title,
    status: run.status,
    ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }),
    startedAt: run.createdAt.toISOString(),
    progressedAt: run.progressedAt.toISOString(),
    ...(run.trigger === undefined ? {} : { trigger: run.trigger }),
    steps,
  };
}

/** The statuses of a change-set whose execution has not been asked for yet, so the end of its run still stops it. */
const NOT_STARTED: readonly ChangeSetStatus[] = ['preparing', 'prepared', 'pending_approval', 'approved'];

/** The run block of `record`; undefined outside a run and when the run or the step cannot be read. */
export async function runBlock(deps: RunAccess, record: Pick<ChangeSetRecord, 'processRun' | 'status'>, viewer?: RunViewer): Promise<RunBlock | undefined> {
  if (record.processRun === undefined) return undefined;
  const run = await deps.runs.get(record.processRun.id);
  const step = run?.definition.steps[record.processRun.position];
  if (run === undefined || step === undefined) return undefined;
  return {
    id: run.id,
    processId: run.processId,
    title: run.definition.title,
    step: step.id,
    position: record.processRun.position + 1,
    of: run.definition.steps.length,
    ...(viewer === undefined ? {} : { visible: maySee(deps, run, viewer) }),
    ...(NOT_STARTED.includes(record.status) && !runGoesOn(run) ? { ended: true as const } : {}),
  };
}
