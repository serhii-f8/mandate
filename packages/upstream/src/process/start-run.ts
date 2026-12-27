// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The start of a process run (PRC-7, TRG-2): the run is stored with its audit event, then its one
 * workflow is started. The same function serves the process tool of the api and a trigger firing
 * in the worker, so a triggered run is created exactly as a called one. The authorization to
 * start is the caller's of this function (PRC-3, PRC-4).
 */
import { processAuditEvent, type Caller, type ProcessDefinition, type ProcessRun, type ProcessRunRepository } from '@mandate/core';

export interface StartRunDeps {
  readonly runs: Pick<ProcessRunRepository, 'create' | 'end'>;
  /** Starts the run's workflow (workflow ID = run ID). */
  readonly links: { startProcess(runId: string): Promise<void> };
  readonly newId: () => string;
  readonly now: () => Date;
  /** Called with the error when a run's workflow could not be started; log the class only. */
  readonly onStartFailure?: (runId: string, error: unknown) => void;
}

export interface StartRunInput {
  readonly definition: ProcessDefinition;
  readonly caller: Caller;
  readonly correlationId: string;
  /** Validated against the process's `input_schema`. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The configuration the start was authorized under. */
  readonly configHash: string;
  /** TRG-2: the trigger that fires the start; absent for a call of the process tool. */
  readonly trigger?: string;
  /**
   * NTF-1: who is told when the run's workflow cannot be started. Given for a trigger only: a
   * caller of the process tool holds the refusal in the answer, a schedule holds nothing.
   */
  readonly notifyTargets?: (run: ProcessRun) => readonly string[];
}

export type StartedRun = { readonly ok: true; readonly run: ProcessRun } | { readonly ok: false; readonly reason: 'executor_unavailable'; readonly runId: string };

export async function startRun(deps: StartRunDeps, input: StartRunInput): Promise<StartedRun> {
  const { caller, definition } = input;
  const at = deps.now();
  const run: ProcessRun = {
    id: deps.newId(),
    processId: definition.id,
    definition,
    starter: { subject: caller.subject, groups: caller.groups, ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }) },
    input: input.input,
    configHash: input.configHash,
    correlationId: input.correlationId,
    status: 'running',
    cancelRequested: false,
    ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
    createdAt: at,
    progressedAt: at,
  };
  const event = (action: 'process.started' | 'process.ended', details: Readonly<Record<string, string | number>>) =>
    processAuditEvent({
      id: deps.newId(),
      action,
      actor: caller.subject,
      ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }),
      runId: run.id,
      processId: run.processId,
      correlationId: run.correlationId,
      details,
    });
  await deps.runs.create(run, event('process.started', { steps: definition.steps.length, ...(input.trigger === undefined ? {} : { trigger: input.trigger }) }));
  try {
    await deps.links.startProcess(run.id);
  } catch (error) {
    // A run without a workflow would stay `running` until it expires: end it now.
    deps.onStartFailure?.(run.id, error);
    const notify = input.notifyTargets?.(run);
    await deps.runs.end(
      run.id,
      'stopped',
      'preparation_failed',
      event('process.ended', { status: 'stopped', stop_code: 'preparation_failed', ...(notify === undefined ? {} : { notified: notify.length }) }),
      undefined,
      notify,
    );
    return { ok: false, reason: 'executor_unavailable', runId: run.id };
  }
  return { ok: true, run };
}
