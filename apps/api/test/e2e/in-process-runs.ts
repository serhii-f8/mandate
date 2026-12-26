// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { setTimeout as sleep } from 'node:timers/promises';
import { createStepAdvancer, type StepAdvancerDeps } from '@mandate/upstream';

/** How often a waiting run looks again here; the worker's run waits for a signal or 15 minutes. */
const LOOK_MS = 50;

/**
 * Stands in for the Temporal links of a process run in the api e2e tests: `startProcess` returns
 * at once, as a workflow start does, and the run is driven in this process afterwards by the same
 * step logic the worker's `advanceStep` activity runs, in the order `processWorkflow` runs it
 * (next step, wait and look again, retry after a rate refusal, end). No Temporal involved.
 */
export class InProcessRuns {
  private readonly driven = new Set<Promise<void>>();
  private readonly failures: Error[] = [];
  private readonly advancer;
  private closed = false;

  constructor(
    deps: Omit<StepAdvancerDeps, 'signalRun' | 'tuning'>,
    private readonly onError: (error: Error) => void,
  ) {
    // A signal has nobody to wake here: a waiting run looks again by itself.
    this.advancer = createStepAdvancer({ ...deps, signalRun: () => Promise.resolve(), tuning: { lookMs: LOOK_MS, rateRetryMs: LOOK_MS } });
  }

  startProcess(runId: string): Promise<void> {
    const run = this.drive(runId)
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error('process run failed');
        this.failures.push(failure);
        this.onError(failure);
      })
      .finally(() => {
        this.driven.delete(run);
      });
    this.driven.add(run);
    return Promise.resolve();
  }

  signalRun(): Promise<void> {
    return Promise.resolve();
  }

  /** Stops driving; runs still waiting are left as they are. Rejects with the first run that threw. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.driven]);
    const [failure] = this.failures;
    if (failure !== undefined) throw failure;
  }

  private async drive(runId: string): Promise<void> {
    for (let position = 0; !this.closed; ) {
      const advance = await this.advancer.advanceStep(runId, position, crypto.randomUUID());
      if (advance.kind === 'ended') return;
      if (advance.kind === 'next') position += 1;
      else await sleep(advance.kind === 'wait' ? advance.lookMs : advance.afterMs);
    }
  }
}
