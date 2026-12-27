// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Process runs as the api sees them (PRC-7, ADR 0080): it stores a run and starts its one
 * workflow, shows a run to its starter and takes the starter's cancel request. Everything a run
 * does afterwards happens in the worker. The authorization to start is the caller's of this
 * service (the tool pipeline, PRC-3 and PRC-4); a run is shown to and cancelled by its starter
 * only, and any other caller learns nothing, not even that it exists (SEC-1).
 */
import { startRun, type StartRunInput } from '@mandate/upstream';

export type { StartRunInput };
import {
  type Caller,
  type ChangeSetRepository,
  type ProcessRun,
  type ProcessRunRepository,
  type RunStatus,
  type StepStatus,
  type StopCode,
} from '@mandate/core';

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
}

export interface RunStepView {
  readonly id: string;
  readonly status: StepStatus;
  /** Of a stopped step only: a fixed code or the code of the requirement that failed. */
  readonly code?: string;
  /** The change-set that holds the step now (after an exclusion, the derived one). */
  readonly changesetId?: string;
}

/** What the starter sees of a run: identifiers, statuses and codes. Never an input or anything a step read. */
export interface RunView {
  readonly runId: string;
  readonly processId: string;
  readonly status: RunStatus;
  readonly stopCode?: StopCode;
  /** TRG-2: the trigger that started the run. */
  readonly trigger?: string;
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

  /** The run, for its starter; `undefined` for anyone else and for an unknown or malformed ID. */
  async view(runId: string, caller: Pick<Caller, 'subject' | 'groups'>): Promise<RunView | undefined> {
    const run = await this.own(runId, caller);
    return run === undefined ? undefined : this.viewOf(run);
  }

  /** `not_found` for anyone but the starter and for an unknown or malformed ID. */
  async cancel(runId: string, caller: Pick<Caller, 'subject' | 'groups'>): Promise<'requested' | 'not_running' | 'not_found'> {
    const run = await this.own(runId, caller);
    if (run === undefined) return 'not_found';
    const outcome = await this.deps.runs.requestCancel(run.id);
    if (outcome !== 'requested') return outcome;
    try {
      await this.deps.links.signalRun(run.id);
    } catch {
      // The request is stored; a missed signal only delays the run's reaction to its next look.
    }
    return 'requested';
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
    if (run.starter.subject === caller.subject) return run;
    return run.trigger !== undefined && this.deps.listsProcess?.(caller, run.processId) === true ? run : undefined;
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
      });
    }
    return { runId: run.id, processId: run.processId, status: run.status, ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }), ...(run.trigger === undefined ? {} : { trigger: run.trigger }), steps };
  }
}
