// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `triggerWorkflow` (TRG-3, ADR 0081): one firing of a schedule trigger, started by the trigger's
 * Temporal schedule. It is one activity call: the activity reads the trigger from the active
 * configuration and starts a run of its process unless one of the trigger is still running. The
 * input carries the trigger ID only (EXE-2).
 *
 * Deterministic code (ADR 0006): imports only `@temporalio/workflow` and the contract. Any change
 * to its command sequence follows the versioning convention (EXE-10). No patches yet.
 */
import { proxyActivities } from '@temporalio/workflow';
import type { TriggerActivities, TriggerWorkflowInput, TriggerWorkflowResult } from '@mandate/temporal/contract';

export async function triggerWorkflow(input: TriggerWorkflowInput): Promise<TriggerWorkflowResult> {
  // A firing that keeps failing is given up: the next firing of the schedule is the retry.
  const { fireTrigger } = proxyActivities<TriggerActivities>({
    startToCloseTimeout: '1 minute',
    retry: { initialInterval: '1 second', maximumInterval: '30 seconds', maximumAttempts: 5 },
  });
  return fireTrigger(input.triggerId);
}
