// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { Logger } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProcessJobs, RUN_EXPIRY_BATCH, RUN_EXPIRY_INTERVAL_MS, RUN_EXPIRY_MAX_ROUNDS } from './process-jobs.js';

interface LogLine {
  readonly level: 'info' | 'error';
  readonly obj: unknown;
  readonly msg: unknown;
}

let lines: LogLine[];

function recordingLogger(): Pick<Logger, 'info' | 'error'> {
  const at = (level: LogLine['level']) => (obj: unknown, msg?: unknown) => {
    lines.push({ level, obj, msg });
  };
  return { info: at('info'), error: at('error') };
}

beforeEach(() => {
  lines = [];
  // Fake timers: "no further pass" is not a wall-clock window.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PRC-7 run expiry job', () => {
  it('PRC-7 the constants are fifteen minutes and a batch of 100', () => {
    expect(RUN_EXPIRY_INTERVAL_MS).toBe(900_000);
    expect(RUN_EXPIRY_BATCH).toBe(100);
  });

  it('PRC-7 a pass runs at start and then every interval, and logs how many runs it stopped', async () => {
    const results = [2, 0];
    let calls = 0;
    const jobs = createProcessJobs({ expire: () => Promise.resolve(results[calls++] ?? 0), logger: recordingLogger(), intervalMs: 100 }).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    await jobs.stop();
    expect(lines).toEqual([{ level: 'info', obj: { expired: 2 }, msg: 'idle process runs stopped' }]);
  });

  it('PRC-7 a full batch is followed at once by another pass, at most RUN_EXPIRY_MAX_ROUNDS times in one tick', async () => {
    let calls = 0;
    const jobs = createProcessJobs({ expire: () => Promise.resolve((calls += 1, RUN_EXPIRY_BATCH)), logger: recordingLogger(), intervalMs: 10_000 }).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(RUN_EXPIRY_MAX_ROUNDS);
    await jobs.stop();
  });

  it('PRC-7 SEC-3 a failing pass is logged by its error name only and the job keeps going', async () => {
    let calls = 0;
    const expire = (): Promise<number> => ((calls += 1) === 1 ? Promise.reject(new Error('row content zz-secret')) : Promise.resolve(0));
    const jobs = createProcessJobs({ expire, logger: recordingLogger(), intervalMs: 100 }).start();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    await jobs.stop();
    expect(lines).toEqual([{ level: 'error', obj: { error: 'Error' }, msg: 'process run expiry failed' }]);
    expect(JSON.stringify(lines)).not.toContain('zz-secret');
  });

  it('PRC-7 stop() waits for a running pass and starts no other', async () => {
    let release: (n: number) => void = () => undefined;
    let calls = 0;
    const expire = (): Promise<number> => ((calls += 1), new Promise<number>((resolve) => (release = resolve)));
    const jobs = createProcessJobs({ expire, logger: recordingLogger(), intervalMs: 100 }).start();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = jobs.stop();
    release(RUN_EXPIRY_BATCH);
    await stopped;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(1);
  });
});
