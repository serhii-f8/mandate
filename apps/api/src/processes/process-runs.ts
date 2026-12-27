// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Process runs as the api sees them (PRC-7, ADR 0080): it stores a run and starts its one
 * workflow, shows a run and takes a cancel request. Everything a run does afterwards happens in
 * the worker. The authorization to start is the caller's of this service (the tool pipeline,
 * PRC-3 and PRC-4). A run is shown to and cancelled by its starter, and a run a trigger started
 * by a caller one of whose roles lists the process (TRG-2); any other caller learns nothing, not
 * even that it exists (SEC-1).
 */
import { startRun, type StartRunInput } from '@mandate/upstream';

export type { StartRunInput };
import {
  runVisibleTo,
  processAuditEvent,
  type Caller,
  type ChangeSetRepository,
  type ProcessRun,
  type ProcessRunRepository,
  type RunStatus,
  type StepStatus,
  type StopCode,
} from '@mandate/core';

import { listRuns, type RunListPage, type RunListQuery } from './run-list.js';
import { waitOf } from './run-view.js';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProcessRunsDeps {
  readonly runs: ProcessRunRepository;
  readonly repository: Pick<ChangeSetRepository, 'ofProcessStep'>;
  /** The run's links to Temporal: the start of its workflow and the signal that makes it look again. */
  readonly links: { startProcess(runId: string): Promise<void>; signalRun(runId: string): Promise<void> };
  readonly newId: () => string;
  readonly now: () => Date;
  /** Called with the error class only when a run's workflow could not be started. */
  readonly onStartFailure?: (runId: string, error: unknown) => void;
  /** TRG-2: whether a role of the caller lists the process, under the active configuration. Absent: nobody but the starter sees a run. */
  readonly listsProcess?: (caller: Pick<Caller, 'subject' | 'groups'>, processId: string) => boolean;
  /** NTF-1: who is told that a run ended (`runResultTargets` under the active configuration). Absent: nobody. */
  readonly notifyTargets?: (run: ProcessRun) => readonly string[];
  /** PRC-13: the processes a role of the caller lists, under the active configuration. Absent: a list holds the caller's own runs only. */
  readonly listedProcessIds?: (caller: Pick<Caller, 'subject' | 'groups'>) => readonly string[];
}

export interface RunStepView {
  readonly id: string;
  readonly status: StepStatus;
  /** Of a stopped step only: a fixed code or the code of the requirement that failed. */
  readonly code?: string;
  /** The change-set that holds the step now (after an exclusion, the derived one). */
  readonly changesetId?: string;
  /** PRC-11, PRC-12: the step waits for a time or for a condition. */
  readonly wait?: 'time' | 'condition';
  /** PRC-14: while the step waits, when the timer ends or the condition is given up (ISO time). */
  readonly until?: string;
  /** PRC-14: while a condition is waited for, the seconds between two looks. */
  readonly every?: number;
}

/** What a caller who may see a run sees of it: identifiers, statuses and codes. Never an input or anything a step read. */
export interface RunView {
  readonly runId: string;
  readonly processId: string;
  readonly status: RunStatus;
  readonly stopCode?: StopCode;
  /** TRG-2: the trigger that started the run. */
  readonly trigger?: string;
  /** PRC-14: when the run last moved (ISO time). */
  readonly progressedAt?: string;
  readonly steps: readonly RunStepView[];
}


export type StartRunResult = { readonly ok: true; readonly view: RunView } | { readonly ok: false; readonly reason: 'executor_unavailable'; readonly runId: string };

/** Steps whose change-set, if any, is worth naming. */
const HOLDS_CHANGESET: readonly StepStatus[] = ['waiting', 'completed', 'stopped'];

export class ProcessRuns {
  constructor(private readonly deps: ProcessRunsDeps) {}

  async start(input: StartRunInput): Promise<StartRunResult> {
    const started = await startRun(this.deps, input);
    return started.ok ? { ok: true, view: await this.viewOf(started.run) } : started;
  }

  /** The run, for a caller who may see it (`own`); `undefined` for anyone else and for an unknown or malformed ID. */
  async view(runId: string, caller: Pick<Caller, 'subject' | 'groups'>): Promise<RunView | undefined> {
    const run = await this.own(runId, caller);
    return run === undefined ? undefined : this.viewOf(run);
  }

  /** `not_found` for a caller who may not see the run (`own`) and for an unknown or malformed ID. */
  async cancel(runId: string, caller: Pick<Caller, 'subject' | 'groups'>): Promise<'requested' | 'not_running' | 'not_found'> {
    const run = await this.own(runId, caller);
    if (run === undefined) return 'not_found';
    const outcome = await this.deps.runs.requestCancel(run.id);
    if (outcome !== 'requested') return outcome;
    await this.endIfWaiting(run);
    try {
      await this.deps.links.signalRun(run.id);
    } catch {
      // The request is stored; a missed signal only delays the run's reaction to its next look.
    }
    return 'requested';
  }

  /**
   * PRC-11, PRC-12: the workflow of a run that waits at a wait step sleeps until the wait's next
   * look, which may be days away, so the cancel ends the run here. The step is ended with it in one
   * transaction, only while it still waits: when the worker finished the wait first, the run goes on
   * to its next look, which sees the request.
   */
  private async endIfWaiting(run: ProcessRun): Promise<void> {
    const rows = await this.deps.runs.steps(run.id);
    const row = rows.find((r) => r.status !== 'completed' && r.status !== 'read_done' && r.status !== 'skipped_empty');
    const step = row === undefined ? undefined : run.definition.steps[row.position];
    if (row?.status !== 'waiting' || row.result?.kind !== 'wait' || step === undefined || (step.wait === undefined && step.poll === undefined)) return;
    // NTF-1: told here as any other end is, since no look of the worker will end this run.
    const notify = this.deps.notifyTargets?.(run) ?? [];
    await this.deps.runs.end(
      run.id,
      'cancelled',
      undefined,
      processAuditEvent({
        id: this.deps.newId(),
        action: 'process.ended',
        actor: run.starter.subject,
        ...(run.starter.clientId === undefined ? {} : { clientId: run.starter.clientId }),
        runId: run.id,
        processId: run.processId,
        correlationId: run.correlationId,
        details: { status: 'cancelled', step: row.stepId, notified: notify.length },
      }),
      { stepId: row.stepId, from: ['waiting'], change: { status: 'stopped', code: 'cancelled' } },
      notify,
    );
  }

  /**
   * The run when it is the caller's: the caller started it, or (TRG-2) a trigger started it and a
   * role of the caller lists its process. A triggered run's starter is a service account, which
   * can open no page; the people who could have started the process look after it.
   */
  private async own(runId: string, caller: Pick<Caller, 'subject' | 'groups'>): Promise<ProcessRun | undefined> {
    if (!UUID.test(runId)) return undefined;
    const run = await this.deps.runs.get(runId);
    if (run === undefined) return undefined;
    // The rule of the list (`runVisibleTo`), without the audit viewer: the audit log is a page.
    const triggerProcessIds = this.deps.listsProcess?.(caller, run.processId) === true ? [run.processId] : [];
    return runVisibleTo({ subject: caller.subject, triggerProcessIds, all: false }, run) ? run : undefined;
  }

  /**
   * PRC-13: one page of the runs the caller may see, by the rule `own` applies to one run: those
   * the caller started and the triggered runs of processes a role of the caller lists. Never
   * every run: the audit log, which opens them all, is a page.
   */
  list(query: RunListQuery, caller: Pick<Caller, 'subject' | 'groups'>): Promise<RunListPage> {
    const triggerProcessIds = this.deps.listedProcessIds?.(caller) ?? [];
    return listRuns(this.deps.runs, { subject: caller.subject, triggerProcessIds, all: false }, query, { starter: false });
  }

  private async viewOf(run: ProcessRun): Promise<RunView> {
    const rows = await this.deps.runs.steps(run.id);
    const steps: RunStepView[] = [];
    for (const row of rows) {
      const holder = HOLDS_CHANGESET.includes(row.status) ? await this.deps.repository.ofProcessStep(run.id, row.position) : undefined;
      steps.push({
        id: row.stepId,
        status: row.status,
        // A waiting step's code is the run's own marker, not something to show.
        ...(row.status === 'stopped' && row.code !== undefined ? { code: row.code } : {}),
        ...(holder === undefined ? {} : { changesetId: holder.id }),
        ...waitOf(run.definition.steps[row.position], row),
      });
    }
    return {
      runId: run.id,
      processId: run.processId,
      status: run.status,
      ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }),
      ...(run.trigger === undefined ? {} : { trigger: run.trigger }),
      progressedAt: run.progressedAt.toISOString(),
      steps,
    };
  }
}
