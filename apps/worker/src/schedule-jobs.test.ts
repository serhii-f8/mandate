// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { Logger } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScheduleJobs, SCHEDULE_RECONCILE_INTERVAL_MS } from './schedule-jobs.js';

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

describe('TRG-3 schedule reconciliation job', () => {
  it('TRG-3 the schedules are compared with the configuration every minute', () => {
    expect(SCHEDULE_RECONCILE_INTERVAL_MS).toBe(60_000);
  });

  it('TRG-3 a pass runs at start and then every interval; only a pass that changed something is logged', async () => {
    const results = [{ created: 1, replaced: 0, deleted: 0 }, { created: 0, replaced: 0, deleted: 0 }];
    let calls = 0;
    const job = createScheduleJobs({ reconcile: () => Promise.resolve(results[calls++] ?? { created: 0, replaced: 0, deleted: 0 }), logger: recordingLogger() }).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(SCHEDULE_RECONCILE_INTERVAL_MS);
    expect(calls).toBe(2);
    await job.stop();
    expect(lines).toEqual([{ level: 'info', obj: { created: 1, replaced: 0, deleted: 0 }, msg: 'trigger schedules changed' }]);
  });

  it('TRG-3 SEC-3 a failing pass is logged by its error name only and the job goes on', async () => {
    let calls = 0;
    const job = createScheduleJobs({
      reconcile: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new TypeError('secret-looking detail')) : Promise.resolve({ created: 0, replaced: 0, deleted: 0 });
      },
      logger: recordingLogger(),
    }).start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SCHEDULE_RECONCILE_INTERVAL_MS);
    expect(calls).toBe(2);
    await job.stop();
    expect(lines).toEqual([{ level: 'error', obj: { error: 'TypeError' }, msg: 'trigger schedule reconciliation failed' }]);
    expect(JSON.stringify(lines)).not.toContain('secret-looking');
  });

  it('TRG-3 stop cuts the pause short and starts no other pass', async () => {
    let calls = 0;
    const job = createScheduleJobs({ reconcile: () => (calls++, Promise.resolve({ created: 0, replaced: 0, deleted: 0 })), logger: recordingLogger() }).start();
    await vi.advanceTimersByTimeAsync(0);
    await job.stop();
    await vi.advanceTimersByTimeAsync(SCHEDULE_RECONCILE_INTERVAL_MS * 3);
    expect(calls).toBe(1);
  });
});
