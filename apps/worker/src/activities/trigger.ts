// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** The activity of `triggerWorkflow` (TRG-3, ADR 0081) over the shared firing logic of `@mandate/upstream`. */
import type { TriggerActivities } from '@mandate/temporal';
import { fireTrigger, type FireTriggerDeps } from '@mandate/upstream';
import { Context } from '@temporalio/activity';

export type TriggerActivityDeps = FireTriggerDeps;

export function createTriggerActivities(deps: TriggerActivityDeps): TriggerActivities {
  return {
    async fireTrigger(triggerId) {
      // The run ID of the firing's workflow is the same for every attempt of this activity.
      const outcome = await fireTrigger(deps, triggerId, Context.current().info.workflowExecution?.runId);
      return outcome.kind === 'fired' ? { outcome: 'fired', runId: outcome.runId } : { outcome: outcome.kind, reason: outcome.reason };
    },
  };
}
