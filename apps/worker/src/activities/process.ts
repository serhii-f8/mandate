// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The activities of `processWorkflow` (PRC-4 to PRC-7, ADR 0080) over the shared step logic of
 * `@mandate/upstream`, and the change-set activities that tell a run.
 */
import { stepOutcomeOf, type ChangeSetStatus } from '@mandate/core';
import type { ProcessActivities, ProcessNotifyActivities } from '@mandate/temporal';
import { createStepAdvancer, ProcessRunMissingError, type StepAdvancerDeps } from '@mandate/upstream';
import { ApplicationFailure } from '@temporalio/common';

export type ProcessActivityDeps = StepAdvancerDeps;

/** A run or a step that does not exist fails the activity for good: no attempt can find it. */
export function createProcessActivities(deps: ProcessActivityDeps): ProcessActivities & ProcessNotifyActivities {
  const advancer = createStepAdvancer(deps);
  return {
    async advanceStep(runId, position, changesetId) {
      try {
        return await advancer.advanceStep(runId, position, changesetId);
      } catch (error) {
        if (error instanceof ProcessRunMissingError) throw ApplicationFailure.nonRetryable(error.code);
        throw error;
      }
    },
    notifyRun: (changesetId) => advancer.notifyRun(changesetId),
  };
}

/**
 * The change-set activities that see a change-set sealed or ended outside its execution tell its
 * run afterwards (PRC-7): the end of a preparation (so a `submit: auto` step is submitted then and
 * not at the next look), an expiry, and a look that finds the change-set ended. The last covers
 * a rejection and a cancellation, which happen in the api and only wake the change-set's workflow.
 * Activity bodies only: `changesetWorkflow` records no new command for it. Best effort: the run
 * looks by itself on its timer, so a notification that fails delays it and no more.
 */
export function withRunNotification<
  A extends {
    inspect(changesetId: string): Promise<{ readonly status: ChangeSetStatus }>;
    prepare(changesetId: string): Promise<unknown>;
    expire(changesetId: string): Promise<unknown>;
  },
>(
  activities: A,
  notifyRun: (changesetId: string) => Promise<void>,
  onError: (error: unknown) => void,
): A {
  const told = async <T>(changesetId: string, result: T): Promise<T> => {
    try {
      await notifyRun(changesetId);
    } catch (error) {
      onError(error);
    }
    return result;
  };
  return {
    ...activities,
    inspect: async (changesetId: string) => {
      const seen = await activities.inspect(changesetId);
      return stepOutcomeOf(seen.status) === 'stopped' ? told(changesetId, seen) : seen;
    },
    prepare: async (changesetId: string) => told(changesetId, await activities.prepare(changesetId)),
    expire: async (changesetId: string) => told(changesetId, await activities.expire(changesetId)),
  };
}
