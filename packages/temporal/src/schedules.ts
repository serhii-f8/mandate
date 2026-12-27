// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The Temporal schedules of the schedule triggers (TRG-3): one schedule per trigger of the active
 * configuration, ID `mandate-trigger:<task queue>:<trigger id>`. A schedule carries the trigger ID only; the
 * process, the service account and the input are read from the configuration when it fires.
 */
import { ScheduleAlreadyRunning, ScheduleNotFoundError, ScheduleOverlapPolicy, type Client } from '@temporalio/client';
import { TRIGGER_WORKFLOW, type TriggerWorkflowInput } from './contract.js';

export const TRIGGER_SCHEDULE_PREFIX = 'mandate-trigger:';
/** The memo key that holds what a schedule was created from. */
const FINGERPRINT_MEMO = 'mandateSpec';

export interface TriggerSchedule {
  readonly triggerId: string;
  /** Five fields; checked by the configuration loader. */
  readonly cron: string;
  readonly timezone: string;
}

export interface SchedulePort {
  /** What the schedule with this ID was created from; undefined when there is none. */
  fingerprint(scheduleId: string): Promise<string | undefined>;
  /** The IDs of the schedules of the namespace. May lag behind a recent change. */
  list(): Promise<readonly string[]>;
  create(schedule: TriggerSchedule): Promise<void>;
  /** A schedule that is already gone is not an error. */
  delete(scheduleId: string): Promise<void>;
}

/**
 * The task queue is part of the ID: installations that share a Temporal namespace have different
 * task queues, and neither touches the other's schedules. A trigger ID holds no colon.
 */
export const scheduleIdOf = (taskQueue: string, triggerId: string): string => `${TRIGGER_SCHEDULE_PREFIX}${taskQueue}:${triggerId}`;

export const scheduleFingerprint = (schedule: TriggerSchedule): string => JSON.stringify([schedule.cron, schedule.timezone]);

/**
 * Makes the schedules match the triggers: creates the missing, replaces the changed (a schedule's
 * memo cannot be updated, so it is deleted and created), deletes those with the prefix that no
 * trigger names. Every trigger is handled even when one fails; any failure rejects at the end.
 */
export async function reconcileSchedules(port: SchedulePort, taskQueue: string, triggers: readonly TriggerSchedule[]): Promise<{ created: number; replaced: number; deleted: number }> {
  const result = { created: 0, replaced: 0, deleted: 0 };
  let attempted = 0;
  let failed = 0;
  const attempt = async (change: () => Promise<void>, count: 'created' | 'replaced' | 'deleted'): Promise<void> => {
    attempted += 1;
    try {
      await change();
      result[count] += 1;
    } catch {
      failed += 1;
    }
  };
  const wanted = new Set<string>();
  for (const trigger of triggers) {
    const id = scheduleIdOf(taskQueue, trigger.triggerId);
    wanted.add(id);
    const found = await port.fingerprint(id);
    if (found === undefined) await attempt(() => port.create(trigger), 'created');
    else if (found !== scheduleFingerprint(trigger))
      await attempt(async () => {
        await port.delete(id);
        await port.create(trigger);
      }, 'replaced');
  }
  const own = scheduleIdOf(taskQueue, '');
  for (const id of await port.list()) {
    // Ours: this task queue's prefix and then a trigger ID, which holds no colon (so not the queue `<ours>:x`).
    if (id.startsWith(own) && !id.slice(own.length).includes(':') && !wanted.has(id)) await attempt(() => port.delete(id), 'deleted');
  }
  if (failed > 0) throw new Error(`${String(failed)} of ${String(attempted)} schedule changes failed`);
  return result;
}

/** The schedules of a Temporal namespace. */
export class TemporalSchedulePort implements SchedulePort {
  constructor(private readonly deps: { readonly client: Client; readonly taskQueue: string }) {}

  async fingerprint(scheduleId: string): Promise<string | undefined> {
    try {
      const description = await this.deps.client.schedule.getHandle(scheduleId).describe();
      const memo = description.memo?.[FINGERPRINT_MEMO];
      // A schedule without the memo is not one this code created: it is replaced.
      return typeof memo === 'string' ? memo : '';
    } catch (error) {
      if (error instanceof ScheduleNotFoundError) return undefined;
      throw error;
    }
  }

  async list(): Promise<readonly string[]> {
    const ids: string[] = [];
    for await (const schedule of this.deps.client.schedule.list()) ids.push(schedule.scheduleId);
    return ids;
  }

  async create(schedule: TriggerSchedule): Promise<void> {
    const input: TriggerWorkflowInput = { triggerId: schedule.triggerId };
    try {
      await this.createSchedule(schedule, input);
    } catch (error) {
      // Another worker created it between the look and this call: the schedule exists, which is what was wanted.
      if (!(error instanceof ScheduleAlreadyRunning)) throw error;
    }
  }

  private async createSchedule(schedule: TriggerSchedule, input: TriggerWorkflowInput): Promise<void> {
    await this.deps.client.schedule.create({
      scheduleId: scheduleIdOf(this.deps.taskQueue, schedule.triggerId),
      spec: { cronExpressions: [schedule.cron], timezone: schedule.timezone },
      action: { type: 'startWorkflow', workflowType: TRIGGER_WORKFLOW, taskQueue: this.deps.taskQueue, args: [input] },
      // A firing while the last one still runs is dropped, and a firing missed while Temporal was down is not made up.
      policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: '1 minute' },
      memo: { [FINGERPRINT_MEMO]: scheduleFingerprint(schedule) },
    });
  }

  async delete(scheduleId: string): Promise<void> {
    try {
      await this.deps.client.schedule.getHandle(scheduleId).delete();
    } catch (error) {
      if (!(error instanceof ScheduleNotFoundError)) throw error;
    }
  }
}
