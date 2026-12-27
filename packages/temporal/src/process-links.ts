// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError, type Client, type Workflow, type WorkflowHandle } from '@temporalio/client';
import { PROCESS_STEP_SIGNAL, PROCESS_WORKFLOW, type ProcessWorkflowInput } from './contract.js';
import { TemporalWorkflowStarter } from './workflow-starter.js';

export interface TemporalProcessLinksDeps {
  readonly client: Client;
  readonly taskQueue: string;
}

/**
 * What a process run needs of Temporal (PRC-7, ADR 0080): the start of its own workflow, the
 * signal that tells it to look again, and the repeated start of a change-set workflow. The run's
 * workflow owns no change-set workflow (EXE-1): it is told by a signal without data.
 */
export class TemporalProcessLinks {
  private readonly changesets: TemporalWorkflowStarter;

  constructor(private readonly deps: TemporalProcessLinksDeps) {
    this.changesets = new TemporalWorkflowStarter(deps);
  }

  /** One workflow per run, ever: the workflow ID is the run ID; a second start rejects. */
  async startProcess(runId: string): Promise<void> {
    const input: ProcessWorkflowInput = { runId };
    await this.deps.client.workflow.start(PROCESS_WORKFLOW, {
      workflowId: runId,
      taskQueue: this.deps.taskQueue,
      args: [input],
      workflowIdReusePolicy: 'REJECT_DUPLICATE',
      workflowIdConflictPolicy: 'FAIL',
    });
  }

  /** TRG-3: starts the workflow of a run that may have none; one that was started, running or ended, is left alone. */
  async ensureProcessStarted(runId: string): Promise<void> {
    try {
      await this.startProcess(runId);
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  }

  /** The handle of a run's workflow, for its result and its history. */
  handle<T extends Workflow>(runId: string): WorkflowHandle<T> {
    return this.deps.client.workflow.getHandle<T>(runId);
  }

  /** Tells the run to look at its step again. A run whose workflow ended or never started has nothing to be told. */
  async signalRun(runId: string): Promise<void> {
    try {
      await this.deps.client.workflow.getHandle(runId).signal(PROCESS_STEP_SIGNAL);
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
    }
  }

  /** Starts a change-set's workflow when an earlier attempt may not have: one that was started is left alone. */
  async ensureChangesetStarted(changesetId: string): Promise<void> {
    try {
      await this.changesets.start(changesetId);
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  }
}
