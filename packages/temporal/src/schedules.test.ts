// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { reconcileSchedules, scheduleFingerprint, scheduleIdOf, TRIGGER_SCHEDULE_PREFIX, type SchedulePort, type TriggerSchedule } from './schedules.js';

const QUEUE = 'mandate-operations';
const nightly: TriggerSchedule = { triggerId: 'nightly', cron: '0 2 * * *', timezone: 'UTC' };
const weekly: TriggerSchedule = { triggerId: 'weekly', cron: '0 6 * * 1', timezone: 'Europe/Berlin' };

function fakePort(existing: Record<string, string> = {}, fail: { create?: string } = {}) {
  const schedules = new Map(Object.entries(existing));
  const calls: string[] = [];
  const port: SchedulePort = {
    fingerprint: (id) => Promise.resolve(schedules.get(id)),
    list: () => Promise.resolve([...schedules.keys()]),
    create: (schedule) => {
      const id = scheduleIdOf(QUEUE, schedule.triggerId);
      calls.push(`create ${id}`);
      if (fail.create === schedule.triggerId) return Promise.reject(new Error('temporal unreachable'));
      schedules.set(id, scheduleFingerprint(schedule));
      return Promise.resolve();
    },
    delete: (id) => {
      calls.push(`delete ${id}`);
      schedules.delete(id);
      return Promise.resolve();
    },
  };
  return { port, schedules, calls };
}

describe('TRG-3 the schedules follow the triggers of the active configuration', () => {
  it('TRG-3 a schedule ID is the prefix, the task queue and the trigger ID', () => {
    expect(scheduleIdOf(QUEUE, 'nightly')).toBe('mandate-trigger:mandate-operations:nightly');
    expect(TRIGGER_SCHEDULE_PREFIX).toBe('mandate-trigger:');
  });

  it('TRG-3 the schedules of another installation in the same namespace (another task queue) are left alone, also when its queue name starts with this one', async () => {
    const t = fakePort({ 'mandate-trigger:other-queue:gone': 'x', 'mandate-trigger:mandate-operations:b:gone': 'y', 'mandate-trigger:mandate-operations:gone': 'z' });
    expect(await reconcileSchedules(t.port, QUEUE, [])).toEqual({ created: 0, replaced: 0, deleted: 1 });
    expect(t.calls).toEqual(['delete mandate-trigger:mandate-operations:gone']);
  });

  it('TRG-3 creates the schedule of a trigger that has none', async () => {
    const t = fakePort();
    expect(await reconcileSchedules(t.port, QUEUE, [nightly, weekly])).toEqual({ created: 2, replaced: 0, deleted: 0 });
    expect([...t.schedules.keys()].sort()).toEqual(['mandate-trigger:mandate-operations:nightly', 'mandate-trigger:mandate-operations:weekly']);
  });

  it('TRG-3 leaves a schedule alone whose cron and time zone did not change', async () => {
    const t = fakePort({ 'mandate-trigger:mandate-operations:nightly': scheduleFingerprint(nightly) });
    expect(await reconcileSchedules(t.port, QUEUE, [nightly])).toEqual({ created: 0, replaced: 0, deleted: 0 });
    expect(t.calls).toEqual([]);
  });

  it.each([
    ['cron', { ...nightly, cron: '0 3 * * *' }],
    ['time zone', { ...nightly, timezone: 'Europe/Berlin' }],
  ])('TRG-3 replaces a schedule whose %s changed', async (_name, changed) => {
    const t = fakePort({ 'mandate-trigger:mandate-operations:nightly': scheduleFingerprint(nightly) });
    expect(await reconcileSchedules(t.port, QUEUE, [changed])).toEqual({ created: 0, replaced: 1, deleted: 0 });
    expect(t.calls).toEqual(['delete mandate-trigger:mandate-operations:nightly', 'create mandate-trigger:mandate-operations:nightly']);
    expect(t.schedules.get('mandate-trigger:mandate-operations:nightly')).toBe(scheduleFingerprint(changed));
  });

  it('TRG-3 deletes the schedule of a trigger the configuration no longer has, and no schedule that is not a trigger\'s', async () => {
    const t = fakePort({ 'mandate-trigger:mandate-operations:gone': 'x', 'someone-elses-schedule': 'y', 'mandate-trigger:mandate-operations:nightly': scheduleFingerprint(nightly) });
    expect(await reconcileSchedules(t.port, QUEUE, [nightly])).toEqual({ created: 0, replaced: 0, deleted: 1 });
    expect(t.calls).toEqual(['delete mandate-trigger:mandate-operations:gone']);
    expect(t.schedules.has('someone-elses-schedule')).toBe(true);
  });

  it('TRG-3 a failure rejects, after the other triggers were still handled', async () => {
    const t = fakePort({ 'mandate-trigger:mandate-operations:gone': 'x' }, { create: 'nightly' });
    await expect(reconcileSchedules(t.port, QUEUE, [nightly, weekly])).rejects.toThrow('1 of 3 schedule changes failed');
    expect(t.schedules.has('mandate-trigger:mandate-operations:weekly')).toBe(true);
    expect(t.schedules.has('mandate-trigger:mandate-operations:gone')).toBe(false);
  });

  it('TRG-3 the fingerprint separates cron and time zone', () => {
    expect(scheduleFingerprint({ triggerId: 'a', cron: '0 2 * * *', timezone: 'UTC' })).not.toBe(scheduleFingerprint({ triggerId: 'a', cron: '0 2 * *', timezone: '* UTC' }));
  });
});
