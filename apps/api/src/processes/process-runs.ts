// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Process runs as the api sees them (PRC-7, ADR 0080): it stores a run and starts its one
 * workflow, shows a run to its starter and takes the starter's cancel request. Everything a run
 * does afterwards happens in the worker. The authorization to start is the caller's of this
 * service (the tool pipeline, PRC-3 and PRC-4); a run is shown to and cancelled by its starter
 * only, and any other caller learns nothing, not even that it exists (SEC-1).
 */
import {
  processAuditEvent,
  type Caller,
  type ChangeSetRepository,
  type ProcessDefinition,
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
  readonly steps: readonly RunStepView[];
}

export interface StartRunInput {
  readonly definition: ProcessDefinition;
  readonly caller: Caller;
  readonly correlationId: string;
  /** Validated against the process's `input_schema`. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The configuration the start was authorized under. */
  readonly configHash: string;
}

export type StartRunResult = { readonly ok: true; readonly view: RunView } | { readonly ok: false; readonly reason: 'executor_unavailable'; readonly runId: string };

/** Steps whose change-set, if any, is worth naming. */
const HOLDS_CHANGESET: readonly StepStatus[] = ['waiting', 'completed', 'stopped'];

export class ProcessRuns {
  constructor(private readonly deps: ProcessRunsDeps) {}

  async start(input: StartRunInput): Promise<StartRunResult> {
    const { runs, newId } = this.deps;
    const { caller, definition } = input;
    const at = this.deps.now();
    const run: ProcessRun = {
      id: newId(),
      processId: definition.id,
      definition,
      starter: { subject: caller.subject, groups: caller.groups, ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }) },
      input: input.input,
      configHash: input.configHash,
      correlationId: input.correlationId,
      status: 'running',
      cancelRequested: false,
      createdAt: at,
      progressedAt: at,
    };
    const event = (action: 'process.started' | 'process.ended', details: Readonly<Record<string, string | number>>) =>
      processAuditEvent({
        id: newId(),
        action,
        actor: caller.subject,
        ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }),
        runId: run.id,
        processId: run.processId,
        correlationId: run.correlationId,
        details,
      });
    await runs.create(run, event('process.started', { steps: definition.steps.length }));
    try {
      await this.deps.links.startProcess(run.id);
    } catch (error) {
      // A run without a workflow would stay `running` until it expires: end it now.
      this.deps.onStartFailure?.(run.id, error);
      await runs.end(run.id, 'stopped', 'preparation_failed', event('process.ended', { status: 'stopped', stop_code: 'preparation_failed' }));
      return { ok: false, reason: 'executor_unavailable', runId: run.id };
    }
    return { ok: true, view: await this.viewOf(run) };
  }

  /** The run, for its starter; `undefined` for anyone else and for an unknown or malformed ID. */
  async view(runId: string, caller: Pick<Caller, 'subject'>): Promise<RunView | undefined> {
    const run = await this.own(runId, caller);
    return run === undefined ? undefined : this.viewOf(run);
  }

  /** `not_found` for anyone but the starter and for an unknown or malformed ID. */
  async cancel(runId: string, caller: Pick<Caller, 'subject'>): Promise<'requested' | 'not_running' | 'not_found'> {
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

  private async own(runId: string, caller: Pick<Caller, 'subject'>): Promise<ProcessRun | undefined> {
    if (!UUID.test(runId)) return undefined;
    const run = await this.deps.runs.get(runId);
    return run?.starter.subject === caller.subject ? run : undefined;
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
    return { runId: run.id, processId: run.processId, status: run.status, ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }), steps };
  }
}
