// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { processAuditEvent, type ProcessRun, type ProcessRunRepository } from '@mandate/core';

const HOUR_MS = 3_600_000;

export interface ExpireRunsDeps {
  readonly runs: ProcessRunRepository;
  /** `process_runs.expire_after_hours`, read on every pass so a reload changes it (CFG-2). */
  readonly expireAfterHours: () => number;
  /** Tells the run's workflow, so it ends at once instead of at its next look; a workflow that is gone is not an error. */
  readonly signalRun: (runId: string) => Promise<void>;
  readonly newId: () => string;
  readonly now: () => Date;
  /** NTF-1: who is told that a run ended (`runResultTargets` under the active configuration). Absent: nobody. */
  readonly notifyTargets?: (run: ProcessRun) => readonly string[];
}

/**
 * PRC-7: stops, as `expired`, at most `limit` running runs without progress for longer than
 * `process_runs.expire_after_hours`, oldest first, and answers how many it stopped. The run's own
 * workflow does the same at each look; this pass covers a run whose workflow never started or is
 * gone, so no run stays `running` for ever. A run that ended meanwhile is not counted.
 */
export async function expireIdleRuns(deps: ExpireRunsDeps, limit: number): Promise<number> {
  const before = new Date(deps.now().getTime() - deps.expireAfterHours() * HOUR_MS);
  let stopped = 0;
  for (const id of await deps.runs.expired(before, limit)) {
    const run = await deps.runs.get(id);
    if (run === undefined) continue;
    const notify = deps.notifyTargets?.(run) ?? [];
    const ended = await deps.runs.end(
      id,
      'stopped',
      'expired',
      processAuditEvent({
        id: deps.newId(),
        action: 'process.ended',
        actor: run.starter.subject,
        ...(run.starter.clientId === undefined ? {} : { clientId: run.starter.clientId }),
        runId: run.id,
        processId: run.processId,
        correlationId: run.correlationId,
        details: { status: 'stopped', stop_code: 'expired', notified: notify.length },
      }),
      undefined,
      notify,
    );
    if (!ended) continue;
    stopped += 1;
    await deps.signalRun(id).catch(() => undefined);
  }
  return stopped;
}
