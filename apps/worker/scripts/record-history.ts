// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Records `changesetWorkflow`, `processWorkflow` and `triggerWorkflow` history fixtures for the replay gate (ADR 0006, EXE-10):
 *   pnpm --filter @mandate/worker record-history <scenario>
 * Runs the scenario with the CURRENT code on the Temporal test server and a Testcontainers
 * PostgreSQL (the integration harness), with payloads encrypted under the fixed test key
 * (TEST_TEMPORAL_KEYS, never a real key), and writes
 * test/workflow-histories/changesetWorkflow/<name>.json (a fixture named `<type>/<name>` goes to
 * that type's directory). Existing files are never overwritten:
 * fixtures are not regenerated to make a replay pass (`--force` only when a patch is removed).
 * smokeWorkflow's plaintext fixture predates the codec and is never re-recorded.
 *
 * `--traced` records as production runs (NFR-11): a registered tracer provider, the OpenTelemetry
 * client interceptor on the starting client and the worker's tracing plugin, so the history carries
 * the `_tracer-data` headers and the interceptors' SDK flags. Its files are `<name>-traced.json`.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  BatchFenced,
  createChangeSet,
  type ExecutionGuard,
  type ItemOutcome,
  OpaqueCallWriter,
  type ReadPage,
  ROLLBACK_REQUEST_MARGIN_MS,
  rollbackRequestEvents,
  type UpstreamReader,
} from '@mandate/core';
import { CHANGESET_WORKFLOW, PROGRESS_QUERY, TRIGGER_WORKFLOW, WAKE_SIGNAL, type TriggerWorkflowInput, type TriggerWorkflowResult, type WorkflowProgress } from '@mandate/temporal';
import { recordApproval, ScriptedWriter } from '@mandate/testing';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { WorkflowHandle, WorkflowHandleWithSignaledRunId } from '@temporalio/client';
import { OpenTelemetryWorkflowClientInterceptor } from '@temporalio/interceptors-opentelemetry';
import { historyToJSON } from '@temporalio/common/lib/proto-utils';
import { createTracingPlugin } from '../src/telemetry/tracing.js';
import type { changesetWorkflow } from '../src/workflows/changeset.js';
import { createPrepared, startExecutionOf } from '../test/support/changesets.js';
import { APPROVING_GROUP, EDITOR_GROUP, OPAQUE_OPERATION, REVIEWER_GROUP } from '../test/support/configuration.js';
import { ScriptedOpaqueCaller } from '../test/support/opaque.js';
import {
  created,
  preparedByWorkflow,
  SHORT_EXPIRY_MS,
  statusOf,
  submitted,
  waitFor,
  waitForWorkflowStatus,
} from '../test/support/prepared-by-workflow.js';
import { startInfrastructure, startTestWorker, type Infra, type TestWorker, type TestWorkerOptions } from '../test/support/harness.js';
import { approvedPlan, approverStart } from '../test/support/plans.js';
import {
  APPROVING_RELEASE_GROUP,
  CLOSED,
  FOUND,
  LIMITED_RELEASE_GROUP,
  manyReads,
  processConfiguration,
  processReader,
  TRIGGER_ID,
  RENAME,
  RENAME_AUTO,
  scriptedRateCounter,
  starterStart,
  startRun,
  stepChangeSet,
} from '../test/support/processes.js';
import { LiveFromReader, withVerifyAfter, type VerifyTiming } from '../test/support/verification.js';

type History = Awaited<ReturnType<WorkflowHandle['fetchHistory']>>;
type Recorded = Readonly<Record<string, History>>;

interface Scenario {
  /** Fixture names this scenario writes (without `.json`); `<workflowType>/<name>` for a type other than `changesetWorkflow`. */
  readonly files: readonly string[];
  run(infra: Infra): Promise<Recorded>;
}

const historiesDir = fileURLToPath(new URL('../test/workflow-histories/', import.meta.url));
/** The committed path of a fixture: traced recordings get their own files. */
const targetOf = (file: string): string => `${historiesDir}${file.includes('/') ? file : `changesetWorkflow/${file}`}${traced ? '-traced' : ''}.json`;

/** Reads answer every requested SKU with brand `acme`. */
const catalogReader: UpstreamReader = {
  read(_operationId, args): Promise<ReadPage> {
    const skus = Array.isArray(args.skus) ? args.skus.filter((s): s is string => typeof s === 'string') : [];
    return Promise.resolve({ ok: true, items: skus.map((sku) => ({ sku, brand: 'acme', name: `old ${sku}` })), truncated: false });
  },
};

/**
 * Temporal identity of the recording client and worker. The SDK default (`<pid>@<hostname>`)
 * would put the recording machine's name into the committed histories (identities and sticky
 * task queue names); identity is not replay-relevant.
 */
const RECORDER_IDENTITY = 'mandate-recorder';

const args = process.argv.slice(2);
const force = args.includes('--force');
/** Record with the production tracing plugin and client interceptor (NFR-11). */
const traced = args.includes('--traced');
const spans = new InMemorySpanExporter();

async function withWorker<T>(infra: Infra, opts: TestWorkerOptions, fn: (worker: TestWorker) => Promise<T>): Promise<T> {
  const plugins = traced ? { plugins: [createTracingPlugin({ spanProcessor: new SimpleSpanProcessor(spans), serviceName: 'mandate-worker' })] } : {};
  const worker = await startTestWorker(infra, { ...opts, ...plugins, identity: RECORDER_IDENTITY });
  try {
    return await fn(worker);
  } finally {
    await worker.stop();
  }
}

/** Starts (or wakes) the change-set's workflow, as the Temporal executor's start does. */
function signalWithStart(infra: Infra, worker: TestWorker, changesetId: string): Promise<WorkflowHandleWithSignaledRunId<typeof changesetWorkflow>> {
  return infra.client.workflow.signalWithStart<typeof changesetWorkflow>(CHANGESET_WORKFLOW, {
    workflowId: changesetId,
    taskQueue: worker.taskQueue,
    args: [{ changesetId }],
    signal: WAKE_SIGNAL,
    signalArgs: [],
  });
}

const WINDOW_1H = { rollbackWindowHours: 1 };

/** Waits until execution has finished and the rollback window is open (observable state). */
async function windowOpen(infra: Infra, changesetId: string, status = 'completed'): Promise<void> {
  await waitFor(`the rollback window after ${status}`, async () => {
    const cs = await infra.repository.get(changesetId);
    return cs?.status === status && cs.rollbackUntil !== undefined;
  });
}

/** Stores a rollback request and wakes the workflow, as the executor's request does (EXE-8). */
async function requestRollback(infra: Infra, worker: TestWorker, changesetId: string): Promise<void> {
  const cs = await infra.repository.get(changesetId);
  if (cs === undefined) throw new Error('change-set not found');
  const request = { actor: 'alice', correlationId: 'corr-rollback', requestedAt: new Date() };
  const requested = await infra.repository.requestRollback({
    changesetId,
    request,
    marginMs: ROLLBACK_REQUEST_MARGIN_MS,
    audit: rollbackRequestEvents({ newId: randomUUID, changeset: cs, request, channel: 'page', count: cs.stats.written }),
  });
  if (!requested.ok) throw new Error(`rollback request refused: ${requested.reason}`);
  await worker.executor.wake(changesetId);
}

/** Completed with a one-hour window, then rolled back; returns the history fetched by `beforeRequest`. */
async function completedThenRolledBack(
  infra: Infra,
  items: number,
  beforeRequest?: (handle: WorkflowHandle<typeof changesetWorkflow>) => Promise<History>,
): Promise<History[]> {
  const cs = await createPrepared(infra.repository, items, { execute: {} });
  return withWorker(infra, { settings: WINDOW_1H }, async (worker) => {
    const handle = await signalWithStart(infra, worker, cs.id);
    await windowOpen(infra, cs.id);
    const parked = beforeRequest === undefined ? [] : [await beforeRequest(handle)];
    await requestRollback(infra, worker, cs.id);
    await expectResult(handle, 'rolled_back');
    return [...parked, await handle.fetchHistory()];
  });
}

async function expectResult(handle: WorkflowHandle<typeof changesetWorkflow>, status: string): Promise<void> {
  const result = await handle.result();
  if (result.status !== status) throw new Error(`expected ${status}, got ${result.status}`);
}

/** Runs an executing change-set to its end and returns its single run's history. */
async function executeToEnd(infra: Infra, opts: TestWorkerOptions, items: number, status: string): Promise<History> {
  const cs = await createPrepared(infra.repository, items, { execute: {} });
  return withWorker(infra, opts, async (worker) => {
    const handle = await signalWithStart(infra, worker, cs.id);
    await expectResult(handle, status);
    return handle.fetchHistory();
  });
}

/** EXE-12: looks at 0, 10, ... s until confirmed or `timeoutSeconds`. */
const VERIFY_TIMING: VerifyTiming = { afterSeconds: 0, everySeconds: 10, timeoutSeconds: 60 };

/** True when the history's last event starts a timer after at least `looks` verifyBatch calls: parked in a verification wait. */
function parkedInVerifyWait(history: History, looks: number): boolean {
  const verifyBatches = history.events?.filter((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === 'verifyBatch').length ?? 0;
  return history.events?.at(-1)?.timerStartedEventAttributes != null && verifyBatches >= looks;
}

const SCENARIOS: Readonly<Record<string, Scenario>> = {
  /** Prepared by its workflow, parked at the wake condition (history fetched while it waits). */
  'parked-prepared': {
    files: ['parked-prepared'],
    run: (infra) =>
      withWorker(infra, { reader: catalogReader }, async (worker) => {
        const cs = await preparedByWorkflow(infra, worker, ['t-0001', 't-0002']);
        const history = await infra.client.workflow.getHandle(cs.id).fetchHistory();
        await worker.executor.cancel({ changesetId: cs.id, actor: 'alice', correlationId: 'corr-cleanup' });
        await worker.executor.settled(cs.id);
        return { 'parked-prepared': history };
      }),
  },

  /** The whole lifecycle: prepare, wait, start and wake, two batches, done. */
  completed: {
    files: ['completed'],
    run: (infra) =>
      withWorker(infra, { reader: catalogReader }, async (worker) => {
        const cs = await preparedByWorkflow(infra, worker, ['t-0001', 't-0002', 't-0003']);
        const prepared = await infra.repository.get(cs.id);
        if (prepared?.hash === undefined) throw new Error('prepared change-set has no hash');
        const started = await worker.executor.start({
          changesetId: cs.id,
          expectedHash: prepared.hash,
          actor: 'alice',
          groups: [EDITOR_GROUP],
          correlationId: 'corr-exec',
        });
        if (!started.ok) throw new Error(`start refused: ${started.reason}`);
        const handle = infra.client.workflow.getHandle<typeof changesetWorkflow>(cs.id);
        await expectResult(handle, 'completed');
        return { completed: await handle.fetchHistory() };
      }),
  },

  /** 200 items, batch 50, 100 items per run: two runs, one fixture each (EXE-9). */
  'completed-continued': {
    files: ['completed-continued-run1', 'completed-continued-run2'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 200, { execute: {} });
      return withWorker(infra, { settings: { batchSize: 50, itemsPerRun: 100 } }, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await expectResult(handle, 'completed');
        // signalWithStart started this workflow, so the signalled run is the first one.
        const run1 = await infra.client.workflow.getHandle(cs.id, handle.signaledRunId).fetchHistory();
        const next = run1.events?.at(-1)?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId;
        if (next === undefined || next === null) throw new Error('first run did not continue as new');
        const run2 = await infra.client.workflow.getHandle(cs.id, next).fetchHistory();
        const last = run2.events?.at(-1);
        if (last?.workflowExecutionCompletedEventAttributes === undefined || last.workflowExecutionCompletedEventAttributes === null) {
          throw new Error('second run did not complete (more than two runs?)');
        }
        return { 'completed-continued-run1': run1, 'completed-continued-run2': run2 };
      });
    },
  },

  /** A cancel stored while batch 0 is in flight ends the run after that batch (EXE-7). */
  'cancelled-during-execution': {
    files: ['cancelled-during-execution'],
    async run(infra) {
      const writer = new ScriptedWriter();
      const paused = writer.pauseAt(0);
      const cs = await createPrepared(infra.repository, 4, { execute: {} });
      return withWorker(infra, { writer }, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await paused.reached;
        const stored = await infra.repository.requestCancel(cs.id, { actor: 'bob', correlationId: 'corr-cancel', requestedAt: new Date() });
        if (!stored.ok) throw new Error('cancel not stored');
        paused.release();
        await expectResult(handle, 'cancelled');
        return { 'cancelled-during-execution': await handle.fetchHistory() };
      });
    },
  },

  /** A prepared change-set cancelled while its workflow waits: the wake ends the run. */
  'cancelled-while-prepared': {
    files: ['cancelled-while-prepared'],
    run: (infra) =>
      withWorker(infra, { reader: catalogReader }, async (worker) => {
        const cs = await preparedByWorkflow(infra, worker, ['t-0001']);
        const cancelled = await worker.executor.cancel({ changesetId: cs.id, actor: 'bob', correlationId: 'corr-cancel' });
        if (!cancelled.ok || cancelled.status !== 'cancelled') throw new Error('cancel refused');
        const handle = infra.client.workflow.getHandle<typeof changesetWorkflow>(cs.id);
        await expectResult(handle, 'cancelled');
        return { 'cancelled-while-prepared': await handle.fetchHistory() };
      }),
  },

  /** Waits for a wake until expiresAt, then expires (EXE-1). */
  expired: {
    files: ['expired'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 1, { expiresAt: new Date(Date.now() + 3_000) });
      return withWorker(infra, {}, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await expectResult(handle, 'expired');
        return { expired: await handle.fetchHistory() };
      });
    },
  },

  /** The worker's clock is 8 s behind: the first expire changes nothing, the next ones follow the pause. */
  'expire-retry': {
    files: ['expire-retry'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 1, { expiresAt: new Date(Date.now() + 1_000) });
      const now = (): Date => new Date(Date.now() - 8_000);
      return withWorker(infra, { now }, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await expectResult(handle, 'expired');
        const history = await handle.fetchHistory();
        const timers = history.events?.filter((e) => e.timerStartedEventAttributes != null).length ?? 0;
        if (timers < 2) throw new Error(`expected the wake timeout and at least one expire pause, got ${timers} timers`);
        return { 'expire-retry': history };
      });
    },
  },

  /**
   * Parked in the expire-retry pause: the worker's clock is a minute behind, so the first expire
   * changes nothing and the workflow sleeps the 5 s pause (history taken while it sleeps). A cancel
   * then ends the run after the pause.
   */
  'expire-retry-parked': {
    files: ['expire-retry-parked'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 1, { expiresAt: new Date(Date.now() + 1_000) });
      const now = (): Date => new Date(Date.now() - 60_000);
      return withWorker(infra, { now }, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        const timers = (events: History['events']): { started: number; fired: number } => ({
          started: events?.filter((e) => e.timerStartedEventAttributes != null).length ?? 0,
          fired: events?.filter((e) => e.timerFiredEventAttributes != null).length ?? 0,
        });
        // The wake timeout fired, the expire pause started and has not fired yet.
        await waitFor('the expire-retry pause', async () => {
          const t = timers((await handle.fetchHistory()).events);
          return t.started === 2 && t.fired === 1;
        });
        const parked = await handle.fetchHistory();
        const t = timers(parked.events);
        if (t.started !== 2 || t.fired !== 1) throw new Error(`not parked in the pause: ${JSON.stringify(t)}`);
        const cancelled = await worker.executor.cancel({ changesetId: cs.id, actor: 'alice', correlationId: 'corr-cancel' });
        if (!cancelled.ok) throw new Error('cancel refused');
        await expectResult(handle, 'cancelled');
        return { 'expire-retry-parked': parked };
      });
    },
  },

  /**
   * Submitted for approval and woken: parked at the wake condition in `pending_approval` (history
   * fetched while it waits), then cancelled for cleanup (EXE-1, APR-1).
   */
  'parked-pending-approval': {
    files: ['parked-pending-approval'],
    run: (infra) =>
      withWorker(infra, { reader: catalogReader }, async (worker) => {
        const cs = await preparedByWorkflow(infra, worker, ['t-0001', 't-0002']);
        await submitted(infra, worker, cs);
        await waitForWorkflowStatus(infra, cs.id, 'pending_approval');
        const history = await infra.client.workflow.getHandle(cs.id).fetchHistory();
        await worker.executor.cancel({ changesetId: cs.id, actor: 'alice', correlationId: 'corr-cleanup' });
        await worker.executor.settled(cs.id);
        return { 'parked-pending-approval': history };
      }),
  },

  /** Prepared, submitted, approved, started by the approver for the requester (POL-6): completed. */
  'approved-executed': {
    files: ['approved-executed'],
    run: (infra) =>
      withWorker(infra, { reader: catalogReader }, async (worker) => {
        const cs = await preparedByWorkflow(infra, worker, ['t-0001', 't-0002', 't-0003']);
        const pending = await submitted(infra, worker, cs);
        await waitForWorkflowStatus(infra, cs.id, 'pending_approval');
        const approved = await recordApproval(infra.repository, pending, { approver: 'rita' });
        if (approved.status !== 'approved' || approved.hash === undefined) throw new Error(`not approved: ${approved.status}`);
        const started = await worker.executor.start({
          changesetId: cs.id,
          expectedHash: approved.hash,
          actor: 'rita',
          groups: [REVIEWER_GROUP],
          correlationId: 'corr-exec',
          requester: { subject: 'alice', groups: [APPROVING_GROUP] },
        });
        if (!started.ok) throw new Error(`start refused: ${started.reason}`);
        const handle = infra.client.workflow.getHandle<typeof changesetWorkflow>(cs.id);
        await expectResult(handle, 'completed');
        return { 'approved-executed': await handle.fetchHistory() };
      }),
  },

  /** Rejected while it waits in `pending_approval`: the wake ends the run (APR-4). */
  'rejected-while-pending': {
    files: ['rejected-while-pending'],
    run: (infra) =>
      withWorker(infra, { reader: catalogReader }, async (worker) => {
        const cs = await preparedByWorkflow(infra, worker, ['t-0001']);
        const pending = await submitted(infra, worker, cs);
        await waitForWorkflowStatus(infra, cs.id, 'pending_approval');
        await recordApproval(infra.repository, pending, { approver: 'rita', decision: 'rejected' });
        await worker.executor.wake(cs.id);
        const handle = infra.client.workflow.getHandle<typeof changesetWorkflow>(cs.id);
        await expectResult(handle, 'rejected');
        return { 'rejected-while-pending': await handle.fetchHistory() };
      }),
  },

  /** Returned (round 1), resubmitted (round 2), then left to expire at expiresAt (APR-4, CS-6). */
  'returned-resubmitted-expired': {
    files: ['returned-resubmitted-expired'],
    run: (infra) =>
      withWorker(infra, { reader: catalogReader }, async (worker) => {
        const cs = await preparedByWorkflow(infra, worker, ['t-0001'], { expiresAt: new Date(Date.now() + SHORT_EXPIRY_MS) });
        const pending = await submitted(infra, worker, cs);
        await waitForWorkflowStatus(infra, cs.id, 'pending_approval');
        const returned = await recordApproval(infra.repository, pending, { approver: 'rita', decision: 'returned', comment: 'fix the name' });
        await worker.executor.wake(cs.id);
        await waitForWorkflowStatus(infra, cs.id, 'prepared');
        const round2 = await submitted(infra, worker, returned);
        if (round2.approvalRound !== 2) throw new Error(`expected round 2, got ${round2.approvalRound}`);
        const handle = infra.client.workflow.getHandle<typeof changesetWorkflow>(cs.id);
        await expectResult(handle, 'expired');
        return { 'returned-resubmitted-expired': await handle.fetchHistory() };
      }),
  },

  /** Waits in `pending_approval` until expiresAt, then expires by the workflow timer (CS-6). */
  'expired-pending-approval': {
    files: ['expired-pending-approval'],
    run: (infra) =>
      withWorker(infra, { reader: catalogReader }, async (worker) => {
        const cs = await preparedByWorkflow(infra, worker, ['t-0001'], { expiresAt: new Date(Date.now() + SHORT_EXPIRY_MS) });
        await submitted(infra, worker, cs);
        await waitForWorkflowStatus(infra, cs.id, 'pending_approval');
        const handle = infra.client.workflow.getHandle<typeof changesetWorkflow>(cs.id);
        await expectResult(handle, 'expired');
        return { 'expired-pending-approval': await handle.fetchHistory() };
      }),
  },

  /** The upstream read answers a domain failure: preparation ends failed (no retry). */
  'prepare-failed': {
    files: ['prepare-failed'],
    async run(infra) {
      const reader: UpstreamReader = { read: () => Promise.resolve({ ok: false, code: 'upstream_unavailable' }) };
      const cs = await created(infra, ['t-0001']);
      return withWorker(infra, { reader }, async (worker) => {
        await worker.starter.start(cs.id);
        const handle = infra.client.workflow.getHandle<typeof changesetWorkflow>(cs.id);
        await expectResult(handle, 'failed');
        return { 'prepare-failed': await handle.fetchHistory() };
      });
    },
  },

  /**
   * Every attempt of the first `prepare` fails on infrastructure; the workflow sleeps the retry
   * pause (1 minute), the next `prepare` succeeds, and a cancel ends the waiting run. The history
   * is also taken while the workflow sleeps (parked at the pause).
   */
  'prepare-retry-sleep': {
    files: ['prepare-retry-parked', 'prepare-retry-sleep'],
    async run(infra) {
      let failuresLeft = 5; // PREPARE_MAX_ATTEMPTS: the whole first activity fails
      const readerFor = (): UpstreamReader => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error('infrastructure unavailable');
        }
        return catalogReader;
      };
      const cs = await created(infra, ['t-0001', 't-0002']);
      return withWorker(infra, { readerFor }, async (worker) => {
        await worker.starter.start(cs.id);
        const handle = infra.client.workflow.getHandle<typeof changesetWorkflow>(cs.id);
        await waitFor('the retry pause', async () => {
          const events = (await handle.fetchHistory()).events ?? [];
          return events.some((e) => e.timerStartedEventAttributes != null);
        });
        const parked = await handle.fetchHistory();
        console.log('waiting out the 1-minute prepare retry pause');
        await waitFor('prepared after the pause', async () => (await statusOf(infra, cs.id)) === 'prepared', 120_000);
        await waitFor('workflow parked in prepared', async () => (await handle.query<WorkflowProgress>(PROGRESS_QUERY)).status === 'prepared');
        const cancelled = await worker.executor.cancel({ changesetId: cs.id, actor: 'alice', correlationId: 'corr-cancel' });
        if (!cancelled.ok) throw new Error('cancel refused');
        await expectResult(handle, 'cancelled');
        return { 'prepare-retry-parked': parked, 'prepare-retry-sleep': await handle.fetchHistory() };
      });
    },
  },

  /** A batch that fails every attempt ends failed/writer_error (NFR-2). */
  'failed-writer-error': {
    files: ['failed-writer-error'],
    async run(infra) {
      const writer = new ScriptedWriter();
      writer.throwAt(1);
      return { 'failed-writer-error': await executeToEnd(infra, { writer }, 4, 'failed') };
    },
  },

  /** Every item of the first batch fails: failed/failure_threshold (EXE-5). */
  'failure-threshold': {
    files: ['failure-threshold'],
    async run(infra) {
      const writer = new ScriptedWriter({ outcomes: { 't-0001': 'failed', 't-0002': 'failed' } });
      return { 'failure-threshold': await executeToEnd(infra, { writer }, 6, 'failed') };
    },
  },

  /** The execution guard denies: failed/policy_denied before any batch (POL-6). */
  'policy-denied': {
    files: ['policy-denied'],
    async run(infra) {
      const guard: ExecutionGuard = { check: () => Promise.resolve({ ok: false, outcome: 'policy_denied' }) };
      return { 'policy-denied': await executeToEnd(infra, { guard }, 2, 'failed') };
    },
  },

  /** A superseded batch (a non-retryable activity failure): failed/executor_error. */
  'executor-error': {
    files: ['executor-error'],
    async run(infra) {
      const writer = { writeBatch: (): Promise<readonly ItemOutcome[]> => Promise.reject(new BatchFenced()) };
      return { 'executor-error': await executeToEnd(infra, { writer }, 2, 'failed') };
    },
  },

  /** Parked in the rollback window after completion (history fetched while the timer runs), then rolled back. */
  'rollback-window-parked': {
    files: ['rollback-window-parked'],
    async run(infra) {
      const [parked] = await completedThenRolledBack(infra, 3, async (handle) => {
        await waitFor('the window timer', async () => {
          const events = (await handle.fetchHistory()).events ?? [];
          return events.at(-1)?.timerStartedEventAttributes != null;
        });
        const progress = await handle.query<WorkflowProgress>(PROGRESS_QUERY);
        if (progress.status !== 'completed') throw new Error(`parked in ${progress.status}, expected completed`);
        return handle.fetchHistory();
      });
      if (parked === undefined) throw new Error('no parked history');
      return { 'rollback-window-parked': parked };
    },
  },

  /** Completed, rollback requested in the window, compensation finishes rolled_back (EXE-8). */
  'rolled-back': {
    files: ['rolled-back'],
    async run(infra) {
      const [history] = await completedThenRolledBack(infra, 3);
      if (history === undefined) throw new Error('no history');
      return { 'rolled-back': history };
    },
  },

  /** A run cancelled after batch 0 keeps its window; the rollback restores what it wrote (EXE-7, EXE-8). */
  'rolled-back-cancelled': {
    files: ['rolled-back-cancelled'],
    async run(infra) {
      const writer = new ScriptedWriter();
      const paused = writer.pauseAt(0);
      const cs = await createPrepared(infra.repository, 4, { execute: {} });
      return withWorker(infra, { writer, settings: WINDOW_1H }, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await paused.reached;
        const stored = await infra.repository.requestCancel(cs.id, { actor: 'bob', correlationId: 'corr-cancel', requestedAt: new Date() });
        if (!stored.ok) throw new Error('cancel not stored');
        paused.release();
        await windowOpen(infra, cs.id, 'cancelled');
        await requestRollback(infra, worker, cs.id);
        await expectResult(handle, 'rolled_back');
        return { 'rolled-back-cancelled': await handle.fetchHistory() };
      });
    },
  },

  /** The 15 s window closes by its timer without a request: the run ends completed. */
  'rollback-window-closed': {
    files: ['rollback-window-closed'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 3, { execute: {} });
      return withWorker(infra, { settings: { rollbackWindowHours: 15 / 3600 } }, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await expectResult(handle, 'completed');
        const history = await handle.fetchHistory();
        if (!history.events?.some((e) => e.timerFiredEventAttributes != null)) throw new Error('the window timer did not fire');
        return { 'rollback-window-closed': history };
      });
    },
  },

  /** The rollback writer fails every attempt of its first batch: failed/rollback_writer_error (EXE-8). */
  'rollback-failed': {
    files: ['rollback-failed'],
    async run(infra) {
      const rollbackWriter = new ScriptedWriter();
      rollbackWriter.throwAt(0);
      const cs = await createPrepared(infra.repository, 4, { execute: {} });
      return withWorker(infra, { rollbackWriter, settings: WINDOW_1H }, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await windowOpen(infra, cs.id);
        await requestRollback(infra, worker, cs.id);
        await expectResult(handle, 'failed');
        const record = await infra.repository.get(cs.id);
        if (record?.errorCode !== 'rollback_writer_error') throw new Error(`errorCode ${String(record?.errorCode)}`);
        return { 'rollback-failed': await handle.fetchHistory() };
      });
    },
  },

  /** 200 items, batch 50, 100 per run: execution spans runs 1-2, compensation continues as new in run 2 and ends in run 3. */
  'rollback-continued': {
    files: ['rollback-continued-run2', 'rollback-continued-run3'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 200, { execute: {} });
      return withWorker(infra, { settings: { batchSize: 50, itemsPerRun: 100, rollbackWindowHours: 1 } }, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await windowOpen(infra, cs.id);
        await requestRollback(infra, worker, cs.id);
        await expectResult(handle, 'rolled_back');
        const nextRun = (h: History): string => {
          const next = h.events?.at(-1)?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId;
          if (next === undefined || next === null) throw new Error('run did not continue as new');
          return next;
        };
        const run1 = await infra.client.workflow.getHandle(cs.id, handle.signaledRunId).fetchHistory();
        const run2 = await infra.client.workflow.getHandle(cs.id, nextRun(run1)).fetchHistory();
        const run3 = await infra.client.workflow.getHandle(cs.id, nextRun(run2)).fetchHistory();
        const last = run3.events?.at(-1);
        if (last?.workflowExecutionCompletedEventAttributes == null) throw new Error('third run did not complete (more than three runs?)');
        return { 'rollback-continued-run2': run2, 'rollback-continued-run3': run3 };
      });
    },
  },

  /**
   * An opaque change-set (design phase 9 §3, §5; EXE-4, CS-1): created as the api does, prepared by
   * its workflow without a read (the one `call` item), started and woken, written by the production
   * `OpaqueCallWriter` over a scripted caller answering `accepted`; completed. The 1 h window shows
   * `openRollbackWindow` answering null: an opaque call cannot be rolled back (EXE-8).
   */
  'opaque-executed': {
    files: ['opaque-executed'],
    async run(infra) {
      const operation = infra.configuration.policy.operations.find((o) => o.id === OPAQUE_OPERATION);
      if (operation === undefined) throw new Error('opaque operation missing');
      const result = await createChangeSet(
        { repository: infra.repository, newId: randomUUID, now: () => new Date() },
        {
          operation,
          args: { note: 'restock the blue mugs' },
          caller: { subject: 'alice', groups: [EDITOR_GROUP] },
          correlationId: 'corr-create',
          configHash: infra.configuration.hash,
          expireAfterHours: 1,
        },
      );
      if (!result.ok) throw new Error(`change-set not created: ${result.code}`);
      const { id } = result.changeset;
      const caller = new ScriptedOpaqueCaller();
      const writer = new OpaqueCallWriter({ callerFor: () => caller });
      return withWorker(infra, { writer, settings: WINDOW_1H }, async (worker) => {
        const handle = await signalWithStart(infra, worker, id);
        await waitForWorkflowStatus(infra, id, 'prepared');
        const prepared = await infra.repository.get(id);
        if (prepared === undefined) throw new Error('change-set missing');
        await startExecutionOf(infra.repository, prepared);
        await worker.executor.wake(id);
        await expectResult(handle, 'completed');
        if (caller.sends !== 1) throw new Error(`expected one send, got ${String(caller.sends)}`);
        const record = await infra.repository.get(id);
        if (record?.rollbackUntil !== undefined) throw new Error('an opaque change-set opened a rollback window');
        return { 'opaque-executed': await handle.fetchHistory() };
      });
    },
  },

  /** EXE-12: verify_after confirms both items at the second look; completed. */
  'verify-confirmed': {
    files: ['verify-confirmed'],
    async run(infra) {
      const opts = { reader: new LiveFromReader(2), configuration: withVerifyAfter(infra.configuration, VERIFY_TIMING) };
      return { 'verify-confirmed': await executeToEnd(infra, opts, 2, 'completed') };
    },
  },

  /** EXE-12: never confirmed; the 20 s deadline closes both items unconfirmed: completed_with_errors. */
  'verify-timeout': {
    files: ['verify-timeout'],
    async run(infra) {
      const opts = { reader: new LiveFromReader(Infinity), configuration: withVerifyAfter(infra.configuration, { ...VERIFY_TIMING, timeoutSeconds: 20 }) };
      return { 'verify-timeout': await executeToEnd(infra, opts, 2, 'completed_with_errors') };
    },
  },

  /** EXE-12: parked in the wait after the first look (history fetched while the timer runs), then confirmed. */
  'verify-parked-wait': {
    files: ['verify-parked-wait'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 2, { execute: {} });
      const opts = { reader: new LiveFromReader(2), configuration: withVerifyAfter(infra.configuration, VERIFY_TIMING) };
      return withWorker(infra, opts, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await waitFor('the wait after the first look', async () => parkedInVerifyWait(await handle.fetchHistory(), 1));
        const parked = await handle.fetchHistory();
        if (!parkedInVerifyWait(parked, 1)) throw new Error('not parked in the verification wait');
        await expectResult(handle, 'completed');
        return { 'verify-parked-wait': parked };
      });
    },
  },

  /** EXE-12, EXE-7: a cancel during the wait before the first look: items verify_cancelled, completed_with_errors. */
  'verify-cancelled': {
    files: ['verify-cancelled'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 2, { execute: {} });
      const timing = { afterSeconds: 600, everySeconds: 10, timeoutSeconds: 600 };
      const opts = { reader: new LiveFromReader(1), configuration: withVerifyAfter(infra.configuration, timing) };
      return withWorker(infra, opts, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await waitFor('the wait before the first look', async () => parkedInVerifyWait(await handle.fetchHistory(), 0));
        const cancelled = await worker.executor.cancel({ changesetId: cs.id, actor: 'bob', correlationId: 'corr-cancel' });
        if (!cancelled.ok) throw new Error('cancel refused');
        await expectResult(handle, 'completed_with_errors');
        return { 'verify-cancelled': await handle.fetchHistory() };
      });
    },
  },

  /** EXE-12, EXE-9: 60 items in chunks of one: 50 looks in run 1, continue-as-new, run 2 finishes. */
  'verify-continued': {
    files: ['verify-continued-run1', 'verify-continued-run2'],
    async run(infra) {
      const cs = await createPrepared(infra.repository, 60, { execute: {} });
      const opts = { reader: new LiveFromReader(1), configuration: withVerifyAfter(infra.configuration, VERIFY_TIMING, { batchSize: 1 }) };
      return withWorker(infra, opts, async (worker) => {
        const handle = await signalWithStart(infra, worker, cs.id);
        await expectResult(handle, 'completed');
        const run1 = await infra.client.workflow.getHandle(cs.id, handle.signaledRunId).fetchHistory();
        const next = run1.events?.at(-1)?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId;
        if (next === undefined || next === null) throw new Error('first run did not continue as new');
        const run2 = await infra.client.workflow.getHandle(cs.id, next).fetchHistory();
        if (run2.events?.at(-1)?.workflowExecutionCompletedEventAttributes == null) throw new Error('second run did not complete (more than two runs?)');
        return { 'verify-continued-run1': run1, 'verify-continued-run2': run2 };
      });
    },
  },

  /**
   * EXE-12: every attempt of the first look fails on infrastructure (the reader throws): the
   * failure is swallowed, the items close unconfirmed with verify_timeout: completed_with_errors.
   */
  'verify-batch-failed': {
    files: ['verify-batch-failed'],
    async run(infra) {
      const reader: UpstreamReader = { read: () => Promise.reject(new Error('infrastructure unavailable')) };
      const opts = { reader, configuration: withVerifyAfter(infra.configuration, VERIFY_TIMING) };
      const history = await executeToEnd(infra, opts, 2, 'completed_with_errors');
      if (!history.events?.some((e) => e.activityTaskFailedEventAttributes != null)) throw new Error('verifyBatch did not fail');
      return { 'verify-batch-failed': history };
    },
  },

  /** EXE-13: a two-step plan, both approved; step 1 completes and its advancePlan starts step 2 (step 1's history). */
  'plan-advanced': {
    files: ['plan-advanced'],
    async run(infra) {
      const { steps } = await approvedPlan(infra.repository, [2, 2]);
      const [first, second] = steps;
      if (first === undefined || second === undefined) throw new Error('two steps expected');
      return withWorker(infra, {}, async (worker) => {
        const started = await worker.executor.start(approverStart(first));
        if (!started.ok) throw new Error(`start refused: ${started.reason}`);
        await expectResult(infra.client.workflow.getHandle<typeof changesetWorkflow>(first.id), 'completed');
        await expectResult(infra.client.workflow.getHandle<typeof changesetWorkflow>(second.id), 'completed');
        const history = await infra.client.workflow.getHandle(first.id).fetchHistory();
        const advanced = history.events?.some((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === 'advancePlan') ?? false;
        if (!advanced) throw new Error('step 1 did not advance the plan');
        return { 'plan-advanced': history };
      });
    },
  },

  /**
   * EXE-13: a two-step plan whose advancePlan fails every attempt (the executor throws): the
   * failure is swallowed, the plan does not advance, step 1 settles completed (step 1's history).
   */
  'plan-not-advanced': {
    files: ['plan-not-advanced'],
    async run(infra) {
      const { steps } = await approvedPlan(infra.repository, [2, 2]);
      const [first, second] = steps;
      if (first === undefined || second === undefined) throw new Error('two steps expected');
      const advanceExecutor = { start: () => Promise.reject(new Error('start unavailable')) };
      return withWorker(infra, { advanceExecutor }, async (worker) => {
        const started = await worker.executor.start(approverStart(first));
        if (!started.ok) throw new Error(`start refused: ${started.reason}`);
        await expectResult(infra.client.workflow.getHandle<typeof changesetWorkflow>(first.id), 'completed');
        const history = await infra.client.workflow.getHandle(first.id).fetchHistory();
        if (!history.events?.some((e) => e.activityTaskFailedEventAttributes != null)) throw new Error('advancePlan did not fail');
        if ((await infra.repository.get(second.id))?.status !== 'approved') throw new Error('step 2 left approved');
        return { 'plan-not-advanced': history };
      });
    },
  },

  /** PRC-7: a run parked at the wait for its write step's change-set, which is prepared and waits for the starter. */
  'process-parked': {
    files: ['processWorkflow/parked-waiting'],
    async run(infra) {
      const configuration = await processConfiguration();
      return withWorker(infra, { configuration, reader: processReader(3) }, async (worker) => {
        const { runId, handle } = await startRun(worker, configuration, [FOUND, RENAME]);
        await stepChangeSet(infra, runId, 1, 'prepared');
        // Parked: the look after the preparation's signal answered `wait` and the timer of the next look is running.
        await waitFor('the run parked after its look', async () => {
          const events = (await handle.fetchHistory()).events ?? [];
          const signalled = events.findIndex((e) => e.workflowExecutionSignaledEventAttributes != null);
          return signalled >= 0 && events.slice(signalled).some((e) => e.activityTaskCompletedEventAttributes != null) && events.at(-1)?.timerStartedEventAttributes != null;
        });
        return { 'processWorkflow/parked-waiting': await handle.fetchHistory() };
      });
    },
  },

  /**
   * PRC-7, EXE-10: two reads and a write; the starter confirms, the change-set completes and tells
   * the run behind `changeset-workflow-process-notify-20261226` (the run's history and the change-set's).
   */
  'process-completed': {
    files: ['processWorkflow/completed', 'run-notified'],
    async run(infra) {
      const configuration = await processConfiguration();
      return withWorker(infra, { configuration, reader: processReader(3) }, async (worker) => {
        const { runId, handle } = await startRun(worker, configuration, [FOUND, CLOSED, RENAME]);
        const prepared = await stepChangeSet(infra, runId, 2, 'prepared');
        const started = await worker.executor.start(starterStart(prepared));
        if (!started.ok) throw new Error(`start refused: ${started.reason}`);
        const result = await handle.result();
        if (result.status !== 'completed') throw new Error(`run ended ${result.status}`);
        await expectResult(infra.client.workflow.getHandle<typeof changesetWorkflow>(prepared.id), 'completed');
        const notified = await infra.client.workflow.getHandle(prepared.id).fetchHistory();
        if (!notified.events?.some((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === 'notifyRun')) throw new Error('the change-set did not tell its run');
        return { 'processWorkflow/completed': await handle.fetchHistory(), 'run-notified': notified };
      });
    },
  },

  /** PRC-7: a `submit: auto` step whose change-set an approver rejects: the run stops `step_not_completed`. */
  'process-stopped': {
    files: ['processWorkflow/stopped'],
    async run(infra) {
      const configuration = await processConfiguration();
      return withWorker(infra, { configuration, reader: processReader(3) }, async (worker) => {
        const { runId, handle } = await startRun(worker, configuration, [FOUND, RENAME_AUTO], [APPROVING_RELEASE_GROUP]);
        const pending = await stepChangeSet(infra, runId, 1, 'pending_approval');
        await recordApproval(infra.repository, pending, { approver: 'rita', decision: 'rejected', comment: 'no' });
        await worker.executor.wake(pending.id);
        const result = await handle.result();
        if (result.status !== 'stopped' || result.stopCode !== 'step_not_completed') throw new Error(`run ended ${result.status}`);
        return { 'processWorkflow/stopped': await handle.fetchHistory() };
      });
    },
  },

  /** PRC-4: `calls_per_minute` refuses the second step once; the run pauses on a timer and completes. */
  'process-rate-retried': {
    files: ['processWorkflow/rate-retried'],
    async run(infra) {
      const configuration = await processConfiguration();
      return withWorker(infra, { configuration, reader: processReader(3), rateCounter: scriptedRateCounter([1, 2]) }, async (worker) => {
        const { handle } = await startRun(worker, configuration, [FOUND, CLOSED], [LIMITED_RELEASE_GROUP]);
        const result = await handle.result();
        if (result.status !== 'completed') throw new Error(`run ended ${result.status}`);
        const history = await handle.fetchHistory();
        if (!history.events?.some((e) => e.timerFiredEventAttributes != null)) throw new Error('the run did not pause');
        return { 'processWorkflow/rate-retried': history };
      });
    },
  },

  /** EXE-9: more read steps than one run of the workflow takes turns: it continues as new once (both runs). */
  'process-continued': {
    files: ['processWorkflow/continued-run1', 'processWorkflow/continued-run2'],
    async run(infra) {
      const configuration = await processConfiguration();
      return withWorker(infra, { configuration, reader: processReader(3) }, async (worker) => {
        const { runId, handle } = await startRun(worker, configuration, [...manyReads(55), FOUND]);
        const result = await handle.result();
        if (result.status !== 'completed') throw new Error(`run ended ${result.status}`);
        const firstRunId = (await handle.describe()).raw.workflowExecutionInfo?.firstRunId;
        if (firstRunId === undefined || firstRunId === null) throw new Error('first run not found');
        const first = await infra.client.workflow.getHandle(runId, firstRunId).fetchHistory();
        if (!first.events?.some((e) => e.workflowExecutionContinuedAsNewEventAttributes != null)) throw new Error('the run did not continue as new');
        return { 'processWorkflow/continued-run1': first, 'processWorkflow/continued-run2': await handle.fetchHistory() };
      });
    },
  },

  /** TRG-3: one firing of a schedule trigger that starts a run. */
  'trigger-fired': {
    files: ['triggerWorkflow/fired'],
    async run(infra) {
      const configuration = await processConfiguration();
      return withWorker(infra, { configuration, reader: processReader(3) }, async (worker) => {
        const input: TriggerWorkflowInput = { triggerId: TRIGGER_ID };
        const handle = await infra.client.workflow.start(TRIGGER_WORKFLOW, { workflowId: `trigger-${randomUUID()}`, taskQueue: worker.taskQueue, args: [input] });
        const result = (await handle.result()) as TriggerWorkflowResult;
        if (result.outcome !== 'fired' || result.runId === undefined) throw new Error(`firing ended ${result.outcome}`);
        // The run it started ends before the worker stops.
        await worker.processLinks.handle(result.runId).result();
        return { 'triggerWorkflow/fired': await handle.fetchHistory() };
      });
    },
  },
};

const name = args.find((a) => !a.startsWith('--'));
const scenario = name === undefined ? undefined : SCENARIOS[name];
if (name === undefined || scenario === undefined) {
  console.error(`usage: record-history <scenario> [--traced] [--force]\nscenarios: ${Object.keys(SCENARIOS).join(' | ')}`);
  process.exit(2);
}

const targets = scenario.files.map(targetOf);
const existing = targets.filter((t) => existsSync(t));
if (existing.length > 0 && !force) {
  throw new Error(`${existing.join(', ')} exists; fixtures are not regenerated (pass --force only when a patch is removed)`);
}

// The activity and client interceptors use the global tracer and propagator, as in production.
const provider = traced ? new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }) : undefined;
provider?.register();
const infra = await startInfrastructure({
  identity: RECORDER_IDENTITY,
  ...(traced ? { clientInterceptors: { workflow: [new OpenTelemetryWorkflowClientInterceptor()] } } : {}),
});
try {
  const recorded = await scenario.run(infra);
  for (const file of scenario.files) {
    const history = recorded[file];
    if (history === undefined) throw new Error(`scenario ${name} recorded no ${file}`);
    const target = targetOf(file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${historyToJSON(history)}\n`);
    console.log(`wrote ${target}`);
  }
} finally {
  try {
    await infra.close();
  } finally {
    if (provider !== undefined) {
      await provider.shutdown();
      trace.disable();
    }
  }
}
