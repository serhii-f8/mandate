// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `processWorkflow` (PRC-4 to PRC-7, ADR 0080) on a real Temporal test server and PostgreSQL: a
 * run prepares its steps in order through the shared call path, waits on a write step's ordinary
 * change-set without owning its workflow (EXE-1), is told of a change by a signal without data
 * and looks by itself when no signal comes. The change-set workflow's notification is behind
 * `patched('changeset-workflow-process-notify-20261226')`, reached only by a change-set of a run
 * (EXE-10). The tests wait on observable state (history, database), never on the wall clock.
 */
import { CHANGESET_WORKFLOW } from '@mandate/temporal';
import { recordApproval, ScriptedWriter } from '@mandate/testing';
import type { LoadedConfiguration } from '@mandate/config';
import type { ProcessStep, UpstreamReader } from '@mandate/core';
import type { WorkflowHandle } from '@temporalio/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { changesetWorkflow } from '../../src/workflows/changeset.js';
import { createPrepared } from '../support/changesets.js';
import { startInfrastructure, startTestWorker, type Infra, type TestWorker, type TestWorkerOptions } from '../support/harness.js';
import { waitFor } from '../support/prepared-by-workflow.js';
import {
  AFTER,
  APPROVING_RELEASE_GROUP,
  CLOSED,
  FOUND,
  LIMITED_RELEASE_GROUP,
  manyReads,
  processConfiguration,
  processReader,
  RENAME,
  RENAME_AUTO,
  reviewerStart,
  scriptedRateCounter,
  starterStart,
  startRun,
  stepChangeSet,
  stepsOf,
} from '../support/processes.js';

let infra: Infra;
let configuration: LoadedConfiguration;

beforeAll(async () => {
  infra = await startInfrastructure();
  configuration = await processConfiguration();
});

afterAll(async () => {
  await infra.close();
});

type History = Awaited<ReturnType<WorkflowHandle['fetchHistory']>>;

const NOTIFY_PATCH = 'changeset-workflow-process-notify-20261226';

async function withWorker<T>(opts: TestWorkerOptions, fn: (worker: TestWorker) => Promise<T>): Promise<T> {
  const worker = await startTestWorker(infra, { configuration, reader: processReader(3), ...opts });
  try {
    return await fn(worker);
  } finally {
    await worker.stop();
  }
}

function activities(history: History): string[] {
  return (history.events ?? []).flatMap((e) => {
    const name = e.activityTaskScheduledEventAttributes?.activityType?.name;
    return name === undefined || name === null ? [] : [name];
  });
}

function patchIds(history: History): string[] {
  return (history.events ?? []).flatMap((e) => {
    const data = e.markerRecordedEventAttributes?.details?.['patch-data']?.payloads?.[0]?.data;
    if (data === undefined || data === null) return [];
    return [(JSON.parse(Buffer.from(data).toString('utf8')) as { id: string }).id];
  });
}

const signals = (history: History): number => (history.events ?? []).filter((e) => e.workflowExecutionSignaledEventAttributes != null).length;
const timers = (history: History): number => (history.events ?? []).filter((e) => e.timerStartedEventAttributes != null).length;
const historyOf = (id: string): Promise<History> => infra.client.workflow.getHandle(id).fetchHistory();

async function decisionsOf(correlationId: string): Promise<{ decision: string | null; reason: unknown }[]> {
  const result = await infra.database.pool.query<{ decision: string | null; details: Record<string, unknown> }>(
    `SELECT decision, details FROM audit_event WHERE correlation_id = $1 AND action = 'policy.decision' ORDER BY seq`,
    [correlationId],
  );
  return result.rows.map((row) => ({ decision: row.decision, reason: row.details.reason }));
}

describe('PRC-7 process workflow', () => {
  it('PRC-7 a run of two reads and a write completes when the change-set completes', async () => {
    await withWorker({}, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, CLOSED, RENAME]);
      const prepared = await stepChangeSet(infra, runId, 2, 'prepared');
      expect(prepared).toMatchObject({ requester: 'alice', operation: 'catalog.update_content', processRun: { id: runId, position: 2 }, args: { skus: ['sku-1', 'sku-2', 'sku-3'] } });
      // The run owns no change-set workflow (EXE-1): the change-set has its own, with its own ID.
      expect((await infra.client.workflow.getHandle(prepared.id).describe()).type).toBe(CHANGESET_WORKFLOW);
      expect((await handle.describe()).status.name).toBe('RUNNING');

      const started = await worker.executor.start(starterStart(prepared));
      expect(started.ok).toBe(true);
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });

      expect(await worker.runs.get(runId)).toMatchObject({ status: 'completed' });
      // PRC-10: what the steps read and wrote is cleared with the end of the run; the statuses stay.
      expect((await stepsOf(worker, runId)).map((s) => [s.stepId, s.status, s.result])).toEqual([
        ['found', 'read_done', undefined],
        ['closed', 'read_done', undefined],
        ['rename', 'completed', undefined],
      ]);
      expect((await worker.runs.get(runId))?.input).toEqual({});
      // The write took its targets from the first read while the run was going.
      expect((await infra.repository.itemsPage(prepared.id, { limit: 10 })).map((i) => i.targetId)).toEqual(['sku-1', 'sku-2', 'sku-3']);
      // EXE-10: the change-set of a run tells the run behind the patch.
      const changesetHistory = await historyOf(prepared.id);
      expect(patchIds(changesetHistory)).toContain(NOTIFY_PATCH);
      expect(activities(changesetHistory)).toContain('notifyRun');
      // EXE-2: the run's workflow called nothing but its one activity.
      expect(new Set(activities(await handle.fetchHistory()))).toEqual(new Set(['advanceStep']));
    });
  });

  it('PRC-6 the run waits while the change-set is prepared and continues on the signal', async () => {
    await withWorker({}, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, RENAME_AUTO], [APPROVING_RELEASE_GROUP]);
      // Nobody acts: the end of the preparation tells the run, and the run submits as its starter.
      const pending = await stepChangeSet(infra, runId, 1, 'pending_approval');
      expect(pending).toMatchObject({ awaitingRole: 'reviewer', submission: { actor: 'alice', role: 'approving_releaser' } });
      const beforeApproval = await handle.fetchHistory();
      expect(signals(beforeApproval)).toBeGreaterThanOrEqual(1);
      // Signalled, not timed out: the look of this worker comes after a minute.
      expect((beforeApproval.events ?? []).filter((e) => e.timerFiredEventAttributes != null)).toHaveLength(0);

      const approved = await recordApproval(infra.repository, pending, { approver: 'rita' });
      expect(approved.status).toBe('approved');
      expect((await handle.describe()).status.name).toBe('RUNNING');
      expect((await worker.executor.start(reviewerStart(approved))).ok).toBe(true);
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
      expect((await stepsOf(worker, runId))[1]).toMatchObject({ status: 'completed' });
    });
  });

  it('PRC-7 a lost signal delays the run until the slow look', async () => {
    await withWorker({ signalRun: () => Promise.resolve(), processTuning: { lookMs: 1_000 } }, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, RENAME_AUTO], [APPROVING_RELEASE_GROUP]);
      const pending = await stepChangeSet(infra, runId, 1, 'pending_approval');
      const approved = await recordApproval(infra.repository, pending, { approver: 'rita' });
      expect((await worker.executor.start(reviewerStart(approved))).ok).toBe(true);
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
      const history = await handle.fetchHistory();
      expect(signals(history)).toBe(0);
      expect(timers(history)).toBeGreaterThanOrEqual(1);
    });
  });

  it('PRC-7 a rejected step stops the run and prepares nothing later', async () => {
    await withWorker({}, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, RENAME_AUTO, AFTER], [APPROVING_RELEASE_GROUP]);
      const pending = await stepChangeSet(infra, runId, 1, 'pending_approval');
      const rejected = await recordApproval(infra.repository, pending, { approver: 'rita', decision: 'rejected', comment: 'no' });
      expect(rejected.status).toBe('rejected');
      // A rejection happens in the api, which wakes the change-set's workflow; its look tells the run.
      await worker.executor.wake(pending.id);
      await expect(handle.result()).resolves.toEqual({ status: 'stopped', stopCode: 'step_not_completed' });
      expect(await worker.runs.get(runId)).toMatchObject({ status: 'stopped', stopCode: 'step_not_completed' });
      expect((await stepsOf(worker, runId)).map((s) => [s.stepId, s.status, s.code])).toEqual([
        ['found', 'read_done', undefined],
        ['rename', 'stopped', 'rejected'],
        ['after', 'pending', undefined],
      ]);
      expect(await infra.repository.ofProcessStep(runId, 2)).toBeUndefined();
    });
  });

  it('PRC-4 calls_per_minute delays a step and does not stop the run', async () => {
    await withWorker({ rateCounter: scriptedRateCounter([1, 2]) }, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, CLOSED], [LIMITED_RELEASE_GROUP]);
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
      expect(timers(await handle.fetchHistory())).toBe(1);
      expect(await decisionsOf(`corr-${runId}`)).toEqual([
        { decision: 'allow', reason: undefined },
        { decision: 'deny', reason: 'limit_exceeded' },
        { decision: 'allow', reason: undefined },
      ]);
    });
  });

  it('PRC-4 PRC-7 a starter without the grant stops the run policy_denied at the first step', async () => {
    await withWorker({}, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, RENAME], ['nobody']);
      await expect(handle.result()).resolves.toEqual({ status: 'stopped', stopCode: 'policy_denied' });
      expect(await infra.repository.ofProcessStep(runId, 1)).toBeUndefined();
    });
  });

  it('PRC-7 cancel stops before the next step', async () => {
    await withWorker({}, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, RENAME, AFTER]);
      const prepared = await stepChangeSet(infra, runId, 1, 'prepared');
      expect(await worker.runs.requestCancel(runId)).toBe('requested');
      await worker.processLinks.signalRun(runId);
      await expect(handle.result()).resolves.toEqual({ status: 'cancelled' });
      expect(await worker.runs.get(runId)).toMatchObject({ status: 'cancelled' });
      expect(await infra.repository.ofProcessStep(runId, 2)).toBeUndefined();
      // The change-set stays the starter's to cancel; it does not start any more (PRC-7, the repository contract).
      expect((await infra.repository.get(prepared.id))?.status).toBe('prepared');
    });
  });

  it('PRC-11 a run waits at a wait step for its time and then goes on, with no new workflow command', async () => {
    await withWorker({}, async (worker) => {
      const settle: ProcessStep = { id: 'settle', wait: { seconds: 2 }, args: {}, require: [], submit: 'manual' };
      const { runId, handle } = await startRun(worker, configuration, [settle, FOUND]);
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
      expect((await stepsOf(worker, runId)).map((s) => [s.stepId, s.status])).toEqual([['settle', 'completed'], ['found', 'read_done']]);
      // The wait is the timer the workflow already sets for a rate retry: one timer, started once.
      const history = await handle.fetchHistory();
      expect((history.events ?? []).filter((e) => e.timerStartedEventAttributes != null)).toHaveLength(1);
      const rows = await infra.database.pool.query<{ details: Record<string, unknown> }>("select details from audit_event where action = 'process.step' and details->>'run_id' = $1 order by seq", [runId]);
      expect(rows.rows.map((r) => [r.details.step, r.details.status])).toEqual([['settle', 'waiting'], ['settle', 'completed'], ['found', 'read_done']]);
    });
  });

  it('EXE-9 a long run continues as new and resumes at its step', async () => {
    await withWorker({}, async (worker) => {
      const steps = [...manyReads(55), FOUND];
      const { runId, handle } = await startRun(worker, configuration, steps);
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
      const first = await infra.client.workflow.getHandle(runId, (await handle.describe()).raw.workflowExecutionInfo?.firstRunId ?? undefined).fetchHistory();
      expect((first.events ?? []).some((e) => e.workflowExecutionContinuedAsNewEventAttributes != null)).toBe(true);
      const done = await stepsOf(worker, runId);
      expect(done).toHaveLength(56);
      expect(done.every((s) => s.status === 'read_done')).toBe(true);
      // Every step was authorized once: the continued run did not repeat one.
      expect(await decisionsOf(`corr-${runId}`)).toHaveLength(56);
    });
  });

  it('PRC-7 a run that does not exist fails its workflow instead of retrying for ever', async () => {
    await withWorker({}, async (worker) => {
      const runId = '99999999-9999-4999-8999-999999999999';
      await worker.processLinks.startProcess(runId);
      await expect(worker.processLinks.handle(runId).result()).rejects.toThrow();
    });
  });
});

describe('PRC-15 the guards of a step are asked again before its first write', () => {
  /** `rename` only while no `closed` issue is found. */
  const GUARDED: ProcessStep = { ...RENAME_AUTO, require: [{ code: 'issues_still_open', require: [{ equals: [{ from: 'closed', count: true }, { value: 0 }] }] }] };

  /** As `processReader`, but `closed` issues can appear, and reads of them can fail, while the run waits. */
  function changingUpstream() {
    const base = processReader(3);
    const state = { closed: [] as Record<string, unknown>[], failures: 0, searches: 0 };
    const reader: UpstreamReader = {
      read: (operationId, args) => {
        if (operationId !== 'issues.search' || args.state !== 'closed') return base.read(operationId, args);
        state.searches += 1;
        if (state.failures > 0) {
          state.failures -= 1;
          return Promise.resolve({ ok: false, code: 'timeout' });
        }
        return Promise.resolve({ ok: true, items: Number(args.page) === 1 ? state.closed : [], truncated: false });
      },
    };
    return { state, reader };
  }

  /** The configuration with a results channel for the starter's role (NTF-1). */
  const notifying = (): LoadedConfiguration => ({ ...configuration, notify: new Map([['approving_releaser', { approvalRequests: [], results: ['ops'] }]]) });

  it('PRC-15 a guard that no longer holds when the change-set starts ends it without a write', async () => {
    const { state, reader } = changingUpstream();
    const writer = new ScriptedWriter();
    const current = notifying();
    await withWorker({ configuration: current, reader, writer }, async (worker) => {
      const { runId, handle } = await startRun(worker, current, [FOUND, CLOSED, GUARDED], [APPROVING_RELEASE_GROUP]);
      const approved = await recordApproval(infra.repository, await stepChangeSet(infra, runId, 2, 'pending_approval'), { approver: 'rita' });
      state.closed = [{ id: 'late' }];
      expect((await worker.executor.start(reviewerStart(approved))).ok).toBe(true);

      await expect(handle.result()).resolves.toEqual({ status: 'stopped', stopCode: 'requirement_failed' });
      // The guard ends the run first; the change-set follows.
      const failed = await stepChangeSet(infra, runId, 2, 'failed');
      expect(failed).toMatchObject({ errorCode: 'requirement_failed', stats: { written: 0 } });
      expect(writer.calls).toBe(0);
      expect(await worker.runs.get(runId)).toMatchObject({ status: 'stopped', stopCode: 'requirement_failed' });
      expect((await stepsOf(worker, runId))[2]).toMatchObject({ stepId: 'rename', status: 'stopped', code: 'issues_still_open' });
      const told = await infra.database.pool.query<{ kind: string; target: string }>('SELECT kind, target FROM notification_outbox WHERE process_run_id = $1', [runId]);
      expect(told.rows).toEqual([{ kind: 'run_stopped', target: 'ops' }]);
      const ended = await infra.database.pool.query("SELECT 1 FROM audit_event WHERE action = 'process.ended' AND details->>'run_id' = $1", [runId]);
      expect(ended.rows).toHaveLength(1);
    });
  });

  it('PRC-15 NFR-2 a fresh workflow of a change-set that already wrote does not ask the guards again: its own writes made them false, and it goes on', async () => {
    const { state, reader } = changingUpstream();
    const writer = new ScriptedWriter();
    let batches = 0;
    // The first worker writes batch 0 and then fails every attempt at batch 1, before it is claimed.
    const spy = (activity: string): void => {
      if (activity !== 'executeBatch') return;
      batches += 1;
      if (batches > 1) throw new Error('worker lost');
    };
    const first = await startTestWorker(infra, { configuration, reader, writer, spy, tuning: { batchMaxAttempts: 1000 } });
    let runId: string;
    let handle: Awaited<ReturnType<typeof startRun>>['handle'];
    let id: string;
    try {
      ({ runId, handle } = await startRun(first, configuration, [FOUND, CLOSED, GUARDED], [APPROVING_RELEASE_GROUP]));
      const approved = await recordApproval(infra.repository, await stepChangeSet(infra, runId, 2, 'pending_approval'), { approver: 'rita' });
      id = approved.id;
      expect((await first.executor.start(reviewerStart(approved))).ok).toBe(true);
      await waitFor('the second batch attempted', () => Promise.resolve(batches > 1));
      expect((await infra.repository.stats(id)).written).toBe(2);
      await infra.client.workflow.getHandle(id).terminate('operator reset');
    } finally {
      await first.stop();
    }
    // What the change-set wrote is what its own guard was asked about.
    state.closed = [{ id: 'sku-1' }, { id: 'sku-2' }];
    const searches = state.searches;
    await withWorker({ reader, writer, taskQueue: first.taskQueue }, async (worker) => {
      await infra.client.workflow.signalWithStart<typeof changesetWorkflow>(CHANGESET_WORKFLOW, { workflowId: id, taskQueue: worker.taskQueue, args: [{ changesetId: id }], signal: 'wake', signalArgs: [] });
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
    });
    expect(state.searches).toBe(searches);
    expect(await infra.repository.get(id)).toMatchObject({ status: 'completed', stats: { written: 3 } });
  });

  it('PRC-15 a guard read that fails is tried again, and the change-set executes once the guard was seen to hold', async () => {
    const { state, reader } = changingUpstream();
    const writer = new ScriptedWriter();
    await withWorker({ reader, writer }, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, CLOSED, GUARDED], [APPROVING_RELEASE_GROUP]);
      const approved = await recordApproval(infra.repository, await stepChangeSet(infra, runId, 2, 'pending_approval'), { approver: 'rita' });
      const searches = state.searches;
      state.failures = 1;
      expect((await worker.executor.start(reviewerStart(approved))).ok).toBe(true);
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
      expect(state.searches).toBe(searches + 2);
      expect((await infra.repository.get(approved.id))?.stats.written).toBe(3);
      expect(writer.calls).toBeGreaterThan(0);
    });
  });
});

describe('PRC-15 an attempt of beginExecution that fails', () => {
  const CLOSED_COUNT = [{ equals: [{ from: 'closed', count: true }, { value: 0 }] }] satisfies ProcessStep['require'][number]['require'];
  /** `rename` only while no `closed` issue is found; the starter starts it by hand. */
  const GUARDED: ProcessStep = { ...RENAME, require: [{ code: 'issues_still_open', require: CLOSED_COUNT }] };
  const LIMITED_ROLE = 'limited_releaser';
  /** A counter that refuses the next call when `limit()` was called. */
  function limitable() {
    let refuse = false;
    let refused = 0;
    return {
      limit: () => (refuse = true),
      refused: () => refused,
      counter: {
        hit: () => {
          if (!refuse) return Promise.resolve(1);
          refuse = false;
          refused += 1;
          return Promise.resolve(2);
        },
      },
    };
  }
  /** `seconds` into the current minute. */
  const intoMinute = (seconds: number) => (): Date => new Date(Math.floor(Date.now() / 60_000) * 60_000 + seconds * 1000);

  async function startLimited(worker: TestWorker, limited: ReturnType<typeof limitable>) {
    const { runId, handle } = await startRun(worker, configuration, [FOUND, CLOSED, GUARDED], [LIMITED_RELEASE_GROUP]);
    const prepared = await stepChangeSet(infra, runId, 2, 'prepared');
    limited.limit();
    expect((await worker.executor.start(starterStart(prepared, [LIMITED_RELEASE_GROUP], LIMITED_ROLE))).ok).toBe(true);
    return { runId, handle, id: prepared.id };
  }

  it('PRC-15 POL-4 a rate limited guard read is tried again in the next window, past the longest interval of the retry policy, and the change-set executes', async () => {
    const limited = limitable();
    const writer = new ScriptedWriter();
    const begins: number[] = [];
    // Three seconds before the window ends, so the delay (with its second of margin) is 4 s; the test server's shortest wait between attempts is 1 s.
    await withWorker({ writer, rateCounter: limited.counter, now: intoMinute(57), spy: (a) => (a === 'beginExecution' ? begins.push(Date.now()) : undefined) }, async (worker) => {
      const { handle, id } = await startLimited(worker, limited);
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
      expect(limited.refused()).toBe(1);
      expect(begins).toHaveLength(2);
      expect((begins[1] ?? 0) - (begins[0] ?? 0)).toBeGreaterThanOrEqual(3_900);
      expect(await infra.repository.get(id)).toMatchObject({ status: 'completed', stats: { written: 3 } });
    });
  });

  it('PRC-15 POL-4 the server holds that retry for the rest of the minute', async () => {
    const limited = limitable();
    await withWorker({ rateCounter: limited.counter, now: intoMinute(5) }, async (worker) => {
      const { runId, id } = await startLimited(worker, limited);
      const handle = infra.client.workflow.getHandle(id);
      const pending = async () => (await handle.describe()).raw.pendingActivities?.find((a) => a.activityType?.name === 'beginExecution' && a.lastFailure != null);
      await waitFor('the refused attempt', async () => (await pending()) !== undefined);
      const activity = await pending();
      expect(Number(activity?.currentRetryInterval?.seconds)).toBe(56);
      expect(activity?.attempt).toBe(2);
      await handle.terminate('test over');
      await infra.client.workflow.getHandle(runId).terminate('test over');
    });
  });

  it('PRC-15 five guard reads that fail end the change-set executor_error without a write; the run learns it at its look', async () => {
    const base = processReader(3);
    let failing = false;
    let failed = 0;
    const reader: UpstreamReader = {
      read: (operationId, args) => {
        if (!failing || operationId !== 'issues.search' || args.state !== 'closed') return base.read(operationId, args);
        failed += 1;
        return Promise.resolve({ ok: false, code: 'timeout' });
      },
    };
    const writer = new ScriptedWriter();
    // Every signal to the run is lost, so only its own look can tell it.
    await withWorker({ reader, writer, signalRun: () => Promise.resolve(), processTuning: { lookMs: 500 } }, async (worker) => {
      const { runId, handle } = await startRun(worker, configuration, [FOUND, CLOSED, GUARDED]);
      const prepared = await stepChangeSet(infra, runId, 2, 'prepared');
      failing = true;
      expect((await worker.executor.start(starterStart(prepared))).ok).toBe(true);
      await expect(handle.result()).resolves.toMatchObject({ status: 'stopped', stopCode: 'step_not_completed' });
      expect(failed).toBe(5);
      expect(writer.calls).toBe(0);
      expect(await infra.repository.get(prepared.id)).toMatchObject({ status: 'failed', errorCode: 'executor_error', stats: { written: 0 } });
    });
  });

  it('PRC-15 NFR-2 an attempt lost after the guard stopped the run answers the same on the retry: one process.ended row, one notification', async () => {
    const base = processReader(3);
    let closed: Record<string, unknown>[] = [];
    const reader: UpstreamReader = {
      read: (operationId, args) =>
        operationId === 'issues.search' && args.state === 'closed' ? Promise.resolve({ ok: true, items: Number(args.page) === 1 ? closed : [], truncated: false }) : base.read(operationId, args),
    };
    const writer = new ScriptedWriter();
    const current: LoadedConfiguration = { ...configuration, notify: new Map([['releaser', { approvalRequests: [], results: ['ops'] }]]) };
    let answers = 0;
    const afterBeginExecution = (): void => {
      answers += 1;
      if (answers === 1) throw new Error('answer lost');
    };
    await withWorker({ configuration: current, reader, writer, afterBeginExecution }, async (worker) => {
      const { runId, handle } = await startRun(worker, current, [FOUND, CLOSED, GUARDED]);
      const prepared = await stepChangeSet(infra, runId, 2, 'prepared');
      closed = [{ id: 'late' }];
      expect((await worker.executor.start(starterStart(prepared))).ok).toBe(true);
      await expect(handle.result()).resolves.toEqual({ status: 'stopped', stopCode: 'requirement_failed' });
      expect(await stepChangeSet(infra, runId, 2, 'failed')).toMatchObject({ errorCode: 'requirement_failed', stats: { written: 0 } });
      expect(answers).toBe(2);
      expect(writer.calls).toBe(0);
      const ended = await infra.database.pool.query("SELECT 1 FROM audit_event WHERE action = 'process.ended' AND details->>'run_id' = $1", [runId]);
      expect(ended.rows).toHaveLength(1);
      const told = await infra.database.pool.query<{ kind: string; target: string }>('SELECT kind, target FROM notification_outbox WHERE process_run_id = $1', [runId]);
      expect(told.rows).toEqual([{ kind: 'run_stopped', target: 'ops' }]);
    });
  });
});

describe('EXE-1 change-sets outside a run', () => {
  it('EXE-1 EXE-10 a change-set outside a run executes as before: no notification, no patch marker', async () => {
    await withWorker({ configuration: infra.configuration }, async (worker) => {
      const cs = await createPrepared(infra.repository, 2, { execute: {} });
      const handle = await infra.client.workflow.signalWithStart<typeof changesetWorkflow>(CHANGESET_WORKFLOW, {
        workflowId: cs.id,
        taskQueue: worker.taskQueue,
        args: [{ changesetId: cs.id }],
        signal: 'wake',
        signalArgs: [],
      });
      await waitFor('completed', async () => (await infra.repository.get(cs.id))?.status === 'completed');
      const history = await handle.fetchHistory();
      expect(patchIds(history)).not.toContain(NOTIFY_PATCH);
      expect(activities(history)).not.toContain('notifyRun');
    });
  });
});
