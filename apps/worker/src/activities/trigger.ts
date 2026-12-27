// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** The activity of `triggerWorkflow` (TRG-3, ADR 0081) over the shared firing logic of `@mandate/upstream`. */
import type { TriggerActivities } from '@mandate/temporal';
import { fireTrigger, type FireTriggerDeps } from '@mandate/upstream';

export type TriggerActivityDeps = FireTriggerDeps;

export function createTriggerActivities(deps: TriggerActivityDeps): TriggerActivities {
  return {
    async fireTrigger(triggerId) {
      const outcome = await fireTrigger(deps, triggerId);
      return outcome.kind === 'fired' ? { outcome: 'fired', runId: outcome.runId } : { outcome: outcome.kind, reason: outcome.reason };
    },
  };
}
