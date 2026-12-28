// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { reconcileSchedules, scheduleIdOf, TemporalSchedulePort, TRIGGER_WORKFLOW, type TriggerSchedule, type TriggerWorkflowResult } from '@mandate/temporal';
import { contractRun, runEvent } from '@mandate/testing';
import { ScheduleNotFoundError } from '@temporalio/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { quietTemporalLogs, startInfrastructure, startTestWorker, type Infra, type TestWorker } from '../support/harness.js';
import { FOUND, processConfiguration, processReader, RENAME, TRIGGER_ID } from '../support/processes.js';
import { waitFor } from '../support/prepared-by-workflow.js';

quietTemporalLogs();

let infra: Infra;
let worker: TestWorker;

beforeAll(async () => {
  infra = await startInfrastructure();
  // NTF-1: the service account's role has a channel; nothing is delivered here.
  const configuration = { ...(await processConfiguration()), notify: new Map([['releaser', { approvalRequests: [], results: ['team-chat'] }]]) };
  worker = await startTestWorker(infra, { configuration, reader: processReader(3) });
}, 180_000);

afterAll(async () => {
  await worker.stop();
  await infra.close();
});

interface AuditRow {
  readonly action: string;
  readonly actor: string;
  readonly subject: string | null;
  readonly details: Record<string, unknown>;
}

async function auditOf(correlationId: string): Promise<AuditRow[]> {
  const found = await infra.database.pool.query<AuditRow>('SELECT action, actor, subject, details FROM audit_event WHERE correlation_id = $1 ORDER BY seq', [correlationId]);
  return found.rows;
}

describe('TRG-3 schedule triggers on a real Temporal server', () => {
  const schedule: TriggerSchedule = { triggerId: TRIGGER_ID, cron: '0 2 * * *', timezone: 'Europe/Berlin' };
  const port = () => new TemporalSchedulePort({ client: infra.client, taskQueue: worker.taskQueue });

  it('TRG-3 reconciling creates the schedule of a trigger, with overlap skipped and nothing caught up, and leaves it alone the second time', async () => {
    expect(await reconcileSchedules(port(), worker.taskQueue, [schedule])).toEqual({ created: 1, replaced: 0, deleted: 0 });
    const description = await infra.client.schedule.getHandle(scheduleIdOf(worker.taskQueue, TRIGGER_ID)).describe();
    expect(description.spec.timezone).toBe('Europe/Berlin');
    expect(description.policies.overlap).toBe('SKIP');
    expect(description.policies.catchupWindow).toBe(60_000);
    expect(description.action).toMatchObject({ type: 'startWorkflow', workflowType: TRIGGER_WORKFLOW, taskQueue: worker.taskQueue });
    expect(await reconcileSchedules(port(), worker.taskQueue, [schedule])).toEqual({ created: 0, replaced: 0, deleted: 0 });
  });

  it('TRG-3 a schedule another worker created a moment ago is not a failure: creating it again succeeds and changes nothing', async () => {
    await expect(port().create(schedule)).resolves.toBeUndefined();
    expect((await infra.client.schedule.getHandle(scheduleIdOf(worker.taskQueue, TRIGGER_ID)).describe()).spec.timezone).toBe('Europe/Berlin');
  });

  it('TRG-3 TRG-2 a firing of the schedule starts a run of the process as the service account, and the run goes through its steps', async () => {
    const handle = infra.client.schedule.getHandle(scheduleIdOf(worker.taskQueue, TRIGGER_ID));
    await handle.trigger();
    let workflowId = '';
    await waitFor('the schedule took its action', async () => {
      workflowId = (await handle.describe()).info.recentActions.at(-1)?.action.workflow.workflowId ?? '';
      return workflowId !== '';
    });
    const fired = (await infra.client.workflow.getHandle(workflowId).result()) as TriggerWorkflowResult;
    expect(fired.outcome).toBe('fired');
    const runId = fired.runId ?? '';
    await worker.processLinks.handle(runId).result();
    const run = await worker.runs.get(runId);
    expect(run).toMatchObject({ processId: 'release.close', trigger: TRIGGER_ID, status: 'completed', starter: { subject: 'service:release-bot', groups: [], clientId: 'release-bot' } });
    // What a retried firing recognizes its own run by.
    expect(run?.correlationId).toBe((await infra.client.workflow.getHandle(workflowId).describe()).runId);
    const events = await auditOf(run?.correlationId ?? '');
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(['policy.decision', 'process.started', 'trigger.fired', 'process.step', 'process.ended']));
    expect(events.find((e) => e.action === 'trigger.fired')).toMatchObject({ actor: 'service:release-bot', subject: TRIGGER_ID, details: { process: 'release.close', run_id: runId } });
  });

  it('TRG-2 NTF-1 a firing of the schedule behind a run that is still running is skipped and leaves one notice for the channel of the service account', async () => {
    // A run that waits for a write to be confirmed, so it is running for as long as the test looks.
    const held = contractRun();
    const run = { ...held, processId: 'release.close', trigger: TRIGGER_ID, definition: { ...held.definition, id: 'release.close', steps: [FOUND, RENAME] }, starter: { subject: 'service:release-bot', groups: [], clientId: 'release-bot' } };
    await worker.runs.create(run, runEvent(run, 'process.started'));
    const handle = infra.client.schedule.getHandle(scheduleIdOf(worker.taskQueue, TRIGGER_ID));
    const before = (await handle.describe()).info.recentActions.length;
    await handle.trigger();
    let workflowId = '';
    await waitFor('the schedule took its second action', async () => {
      const actions = (await handle.describe()).info.recentActions;
      workflowId = actions.length > before ? (actions.at(-1)?.action.workflow.workflowId ?? '') : '';
      return workflowId !== '';
    });
    expect(await infra.client.workflow.getHandle(workflowId).result()).toEqual({ outcome: 'skipped', reason: 'previous_run_running' });
    const stored = await infra.database.pool.query('SELECT trigger_id, process_id, reason, target, state, attempts FROM trigger_notification');
    expect(stored.rows).toEqual([{ trigger_id: TRIGGER_ID, process_id: 'release.close', reason: 'previous_run_running', target: 'team-chat', state: 'pending', attempts: 0 }]);
    const skipped = await infra.database.pool.query<AuditRow>("SELECT action, actor, subject, details FROM audit_event WHERE action = 'trigger.skipped'");
    expect(skipped.rows).toEqual([{ action: 'trigger.skipped', actor: 'service:release-bot', subject: TRIGGER_ID, details: { process: 'release.close', reason: 'previous_run_running', notified: 1 } }]);
  });

  it('TRG-3 a changed schedule is replaced, and the schedule of a trigger that is gone is deleted', async () => {
    expect(await reconcileSchedules(port(), worker.taskQueue, [{ ...schedule, cron: '30 3 * * *' }])).toEqual({ created: 0, replaced: 1, deleted: 0 });
    const handle = infra.client.schedule.getHandle(scheduleIdOf(worker.taskQueue, TRIGGER_ID));
    expect(JSON.stringify((await handle.describe()).spec)).toContain('30');
    // The list lags behind a change: reconcile until the schedule shows up there and is deleted.
    await waitFor('the schedule was deleted', async () => (await reconcileSchedules(port(), worker.taskQueue, [])).deleted === 1);
    await expect(handle.describe()).rejects.toBeInstanceOf(ScheduleNotFoundError);
  });
});
