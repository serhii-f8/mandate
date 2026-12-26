// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `processWorkflow` (PRC-7, ADR 0080): one workflow per process run, workflow ID = run ID. It
 * walks the run's steps in order and owns no change-set workflow (EXE-1): a write step is an
 * ordinary change-set with its own workflow, and the run learns of a change by a signal without
 * data, or by looking again on a timer when no signal came. Every turn reads the truth from
 * PostgreSQL through `advanceStep`, so a lost wake, a continue-as-new or a race resolves itself.
 * Input, signal and activity arguments carry identifiers and a position only (EXE-2).
 *
 * Deterministic code (ADR 0006): imports only `@temporalio/workflow` and the contract. Any change
 * to its command sequence follows the versioning convention (EXE-10). No patches yet.
 */
import { condition, continueAsNew, defineSignal, proxyActivities, setHandler, sleep, uuid4, workflowInfo } from '@temporalio/workflow';
import { PROCESS_STEP_SIGNAL, type ProcessActivities, type ProcessWorkflowInput, type ProcessWorkflowResult } from '@mandate/temporal/contract';

/** Turns (one `advanceStep` and its wait) per run before continuing as new; keeps a run's history small. */
const MAX_TURNS_PER_RUN = 50;

const stepSignal = defineSignal(PROCESS_STEP_SIGNAL);

export async function processWorkflow(input: ProcessWorkflowInput): Promise<ProcessWorkflowResult> {
  // Must eventually happen: unlimited attempts. A run that does not exist fails non-retryably.
  const { advanceStep } = proxyActivities<ProcessActivities>({
    startToCloseTimeout: '15 minutes',
    retry: { initialInterval: '1 second', maximumInterval: '1 minute' },
  });

  let signalled = false;
  setHandler(stepSignal, () => {
    signalled = true;
  });

  let position = input.nextStep ?? 0;
  // The ID of the change-set a write step would create. An attempt repeated after the change-set
  // exists finds it by run and position, so a new draw after a continue-as-new creates no second one.
  let changesetId = uuid4();
  for (let turns = 1; ; turns += 1) {
    // Cleared before the look: a signal that arrives during it is kept for the wait after it.
    signalled = false;
    const advance = await advanceStep(input.runId, position, changesetId);
    if (advance.kind === 'ended') {
      return { status: advance.status, ...(advance.stopCode === undefined ? {} : { stopCode: advance.stopCode }) };
    }
    if (advance.kind === 'next') {
      position += 1;
      changesetId = uuid4();
    } else if (advance.kind === 'wait') {
      await condition(() => signalled, advance.lookMs);
    } else {
      await sleep(advance.afterMs);
    }
    if (turns >= MAX_TURNS_PER_RUN || workflowInfo().continueAsNewSuggested) {
      // A signal lost here costs nothing: the continued run looks first.
      await continueAsNew<typeof processWorkflow>({ runId: input.runId, nextStep: position });
    }
  }
}
