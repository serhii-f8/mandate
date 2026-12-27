// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { Logger } from 'pino';

/** Pause between two comparisons of the schedules with the triggers of the active configuration (TRG-3). */
export const SCHEDULE_RECONCILE_INTERVAL_MS = 60_000;

export interface ScheduleJobsDeps {
  /** Makes the Temporal schedules match the triggers of the active configuration. */
  readonly reconcile: () => Promise<{ readonly created: number; readonly replaced: number; readonly deleted: number }>;
  readonly logger: Pick<Logger, 'info' | 'error'>;
  readonly intervalMs?: number;
}

/**
 * The worker's schedule job beside the Temporal worker (TRG-3): at start and every `intervalMs` it
 * makes the schedules match the triggers, so a trigger added, changed or removed by a reload takes
 * effect within that time on whichever worker looks first. A failing pass is logged by its error
 * name only (SEC-3) and the job keeps going; `stop()` cuts the pause short, waits for a running
 * pass and starts no other.
 */
export function createScheduleJobs(deps: ScheduleJobsDeps): { start(): { stop(): Promise<void> } } {
  const intervalMs = deps.intervalMs ?? SCHEDULE_RECONCILE_INTERVAL_MS;
  const { logger } = deps;

  async function passOnce(): Promise<void> {
    try {
      const { created, replaced, deleted } = await deps.reconcile();
      if (created + replaced + deleted > 0) logger.info({ created, replaced, deleted }, 'trigger schedules changed');
    } catch (error) {
      logger.error({ error: error instanceof Error ? error.name : typeof error }, 'trigger schedule reconciliation failed');
    }
  }

  return {
    start() {
      // An object, so the loop re-reads the flag that stop() sets across the awaits.
      const state: { stopping: boolean; timer?: ReturnType<typeof setTimeout>; wake?: () => void } = { stopping: false };
      const pause = (): Promise<void> =>
        new Promise<void>((resolve) => {
          state.wake = resolve;
          state.timer = setTimeout(resolve, intervalMs);
        });
      const loop = (async () => {
        do {
          await passOnce();
          if (!state.stopping) await pause();
        } while (!state.stopping);
      })();
      return {
        async stop() {
          state.stopping = true;
          clearTimeout(state.timer);
          state.wake?.();
          await loop;
        },
      };
    },
  };
}
