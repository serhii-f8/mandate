// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { Logger } from 'pino';

/** Pause between two expiry passes: the interval at which a run looks by itself (PRC-7). */
export const RUN_EXPIRY_INTERVAL_MS = 900_000;
/** Runs stopped per call; a result at this size means a backlog. */
export const RUN_EXPIRY_BATCH = 100;
/** Most calls in one tick, so a stop is honoured within a bounded time under a long backlog. */
export const RUN_EXPIRY_MAX_ROUNDS = 100;

export interface ProcessJobsDeps {
  /** One pass over at most `RUN_EXPIRY_BATCH` idle runs; returns how many it stopped. */
  readonly expire: () => Promise<number>;
  readonly logger: Pick<Logger, 'info' | 'error'>;
  readonly intervalMs?: number;
}

/** The thrown value's class name, and the PostgreSQL SQLSTATE when it carries one; the message is never logged (SEC-3). */
function errorFields(error: unknown): { error: string; code?: string } {
  const name = error instanceof Error ? error.name : typeof error;
  const code: unknown = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? { error: name, code } : { error: name };
}

/**
 * The worker's process job beside the Temporal worker: stops runs without progress for longer than
 * `process_runs.expire_after_hours` (PRC-7) at start and every `intervalMs`, repeating while a pass
 * filled a batch. It covers a run whose workflow never started or is gone. A failing pass is logged
 * by its error name and SQLSTATE only and the job keeps going; `stop()` cuts the pause short, waits
 * for a running pass and starts no other.
 */
export function createProcessJobs(deps: ProcessJobsDeps): { start(): { stop(): Promise<void> } } {
  const intervalMs = deps.intervalMs ?? RUN_EXPIRY_INTERVAL_MS;
  const { logger } = deps;

  async function passOnce(stopping: () => boolean): Promise<void> {
    try {
      let total = 0;
      for (let round = 0; round < RUN_EXPIRY_MAX_ROUNDS; round += 1) {
        const expired = await deps.expire();
        total += expired;
        if (expired < RUN_EXPIRY_BATCH || stopping()) break;
      }
      if (total > 0) logger.info({ expired: total }, 'idle process runs stopped');
    } catch (error) {
      logger.error(errorFields(error), 'process run expiry failed');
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
          await passOnce(() => state.stopping);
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
