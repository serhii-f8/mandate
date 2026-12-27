// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { processAuditEvent, runVisibleTo, TriggerRunExistsError, type AuditEventInput, type ProcessDefinition, type ProcessRun, type ProcessRunRepository, type RunNotificationRow, type RunVisibility } from '@mandate/core';

/** One harness per case; a PostgreSQL implementation may share one database, so every case uses fresh UUIDs. */
export interface ProcessRunRepositoryHarness {
  readonly repository: ProcessRunRepository;
  readonly auditEvents: () => Promise<readonly AuditEventInput[]>;
  /** Makes the audit append of the next state-changing call fail. */
  readonly failNextAudit: () => void;
  /** NTF-1: the notifications queued for a run, as the outbox of the same store lists them. */
  readonly notifications: (runId: string) => Promise<readonly RunNotificationRow[]>;
}

const HOUR = 3_600_000;

export const CONTRACT_DEFINITION: ProcessDefinition = {
  id: 'release.close',
  title: 'Close a release',
  inputSchema: { type: 'object' },
  steps: [
    { id: 'open', call: 'issues.search', args: { state: 'open' }, require: [], submit: 'manual' },
    { id: 'label', call: 'issues.set_labels', args: { ids: { from: 'open', items: 'id' } }, require: [], submit: 'auto' },
  ],
};

/** A running run of `CONTRACT_DEFINITION`, started by alice, without progress for `idleHours`. */
export function contractRun(id: string = randomUUID(), idleHours = 0): ProcessRun {
  const at = new Date(Date.now() - idleHours * HOUR);
  return {
    id,
    processId: CONTRACT_DEFINITION.id,
    definition: CONTRACT_DEFINITION,
    starter: { subject: 'alice', groups: ['g1'], clientId: 'cli' },
    input: { milestone: 'v1' },
    configHash: 'cfg',
    correlationId: `corr-${id}`,
    status: 'running',
    cancelRequested: false,
    createdAt: at,
    progressedAt: at,
  };
}

export function runEvent(run: ProcessRun, action: 'process.started' | 'process.step' | 'process.ended', details: Readonly<Record<string, string | number | boolean>> = {}): AuditEventInput {
  return processAuditEvent({ id: randomUUID(), action, actor: run.starter.subject, runId: run.id, processId: run.processId, correlationId: run.correlationId, details });
}

export function describeProcessRunRepositoryContract(label: string, setup: () => Promise<ProcessRunRepositoryHarness>): void {
  describe(`PRC-7 process run repository contract: ${label}`, () => {
    async function started(h: ProcessRunRepositoryHarness, idleHours = 0): Promise<ProcessRun> {
      const run = contractRun(randomUUID(), idleHours);
      await h.repository.create(run, runEvent(run, 'process.started', { steps: 2 }));
      return run;
    }
    const eventsOf = async (h: ProcessRunRepositoryHarness, run: ProcessRun): Promise<readonly AuditEventInput[]> =>
      (await h.auditEvents()).filter((e) => e.details.run_id === run.id);

    it('PRC-7 create stores the run, one pending step per step of its definition in order, and the started event', async () => {
      const h = await setup();
      const run = await started(h);
      expect(await h.repository.get(run.id)).toEqual(run);
      expect(await h.repository.steps(run.id)).toEqual([
        { runId: run.id, stepId: 'open', position: 0, status: 'pending' },
        { runId: run.id, stepId: 'label', position: 1, status: 'pending' },
      ]);
      expect((await eventsOf(h, run)).map((e) => e.action)).toEqual(['process.started']);
    });

    it('PRC-7 an unknown or malformed run ID is not found, never an error', async () => {
      const h = await setup();
      for (const id of [randomUUID(), 'not-a-uuid', "x' OR 1=1 --", '']) {
        expect(await h.repository.get(id)).toBeUndefined();
        expect(await h.repository.steps(id)).toEqual([]);
        expect(await h.repository.requestCancel(id)).toBe('not_found');
        const ghost = contractRun(randomUUID());
        expect(await h.repository.recordStep(id, 'open', ['pending'], { status: 'read_done' }, runEvent(ghost, 'process.step'))).toBeUndefined();
        expect(await h.repository.end(id, 'completed', undefined, runEvent(ghost, 'process.ended'))).toBe(false);
      }
    });

    it('PRC-7 create rolls back with its audit event', async () => {
      const h = await setup();
      const run = contractRun();
      h.failNextAudit();
      await expect(h.repository.create(run, runEvent(run, 'process.started'))).rejects.toThrow();
      expect(await h.repository.get(run.id)).toBeUndefined();
      expect(await h.repository.steps(run.id)).toEqual([]);
    });

    it('PRC-7 recordStep is a compare-and-set on the status: the second writer loses and writes nothing', async () => {
      const h = await setup();
      const run = await started(h, 2);
      const result = { kind: 'list' as const, items: [{ id: '1' }, { id: '2' }] };
      const first = await h.repository.recordStep(run.id, 'open', ['pending'], { status: 'read_done', result }, runEvent(run, 'process.step', { step: 'open', status: 'read_done' }));
      expect(first).toEqual({ runId: run.id, stepId: 'open', position: 0, status: 'read_done', result });
      const second = await h.repository.recordStep(run.id, 'open', ['pending'], { status: 'stopped', code: 'read_failed' }, runEvent(run, 'process.step', { step: 'open', status: 'stopped' }));
      expect(second).toBeUndefined();
      expect((await h.repository.steps(run.id))[0]).toEqual(first);
      expect((await eventsOf(h, run)).map((e) => e.action)).toEqual(['process.started', 'process.step']);
      // Progress is marked on the run.
      const after = await h.repository.get(run.id);
      expect(after?.progressedAt.getTime()).toBeGreaterThan(run.progressedAt.getTime());
      expect(after?.createdAt).toEqual(run.createdAt);
    });

    it('PRC-7 two concurrent recordStep calls on one step: exactly one wins', async () => {
      const h = await setup();
      const run = await started(h);
      const attempt = (status: 'read_done' | 'skipped_empty') =>
        h.repository.recordStep(run.id, 'open', ['pending'], { status }, runEvent(run, 'process.step', { step: 'open', status }));
      const results = await Promise.all([attempt('read_done'), attempt('skipped_empty')]);
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);
      expect((await eventsOf(h, run)).filter((e) => e.action === 'process.step')).toHaveLength(1);
    });

    it('PRC-7 recordStep replaces result and code, and an unknown step is refused', async () => {
      const h = await setup();
      const run = await started(h);
      await h.repository.recordStep(run.id, 'label', ['pending'], { status: 'waiting' }, runEvent(run, 'process.step'));
      const done = await h.repository.recordStep(run.id, 'label', ['waiting'], { status: 'completed', result: { kind: 'write', written: ['7'] } }, runEvent(run, 'process.step'));
      expect(done).toEqual({ runId: run.id, stepId: 'label', position: 1, status: 'completed', result: { kind: 'write', written: ['7'] } });
      expect(await h.repository.recordStep(run.id, 'nosuch', ['pending'], { status: 'read_done' }, runEvent(run, 'process.step'))).toBeUndefined();
    });

    it('PRC-7 recordStep rolls back with its audit event', async () => {
      const h = await setup();
      const run = await started(h);
      h.failNextAudit();
      await expect(h.repository.recordStep(run.id, 'open', ['pending'], { status: 'read_done' }, runEvent(run, 'process.step'))).rejects.toThrow();
      expect((await h.repository.steps(run.id))[0]?.status).toBe('pending');
    });

    it('PRC-7 end closes a running run once: the second call answers false and writes nothing; no step changes afterwards', async () => {
      const h = await setup();
      const run = await started(h);
      expect(await h.repository.end(run.id, 'stopped', 'requirement_failed', runEvent(run, 'process.ended', { status: 'stopped', stop_code: 'requirement_failed' }))).toBe(true);
      expect(await h.repository.get(run.id)).toMatchObject({ status: 'stopped', stopCode: 'requirement_failed' });
      expect(await h.repository.end(run.id, 'completed', undefined, runEvent(run, 'process.ended', { status: 'completed' }))).toBe(false);
      expect(await h.repository.get(run.id)).toMatchObject({ status: 'stopped', stopCode: 'requirement_failed' });
      expect((await eventsOf(h, run)).filter((e) => e.action === 'process.ended')).toHaveLength(1);
      expect(await h.repository.recordStep(run.id, 'open', ['pending'], { status: 'read_done' }, runEvent(run, 'process.step'))).toBeUndefined();
      expect((await h.repository.steps(run.id))[0]?.status).toBe('pending');
    });

    it('PRC-7 end can mark the step that stopped the run in the same transaction; a step in another status ends nothing', async () => {
      const h = await setup();
      const run = await started(h);
      const stop = (from: 'pending' | 'waiting') =>
        h.repository.end(run.id, 'stopped', 'requirement_failed', runEvent(run, 'process.ended'), { stepId: 'open', from: [from], change: { status: 'stopped', code: 'issues_still_open' } });
      expect(await stop('waiting')).toBe(false);
      expect(await h.repository.get(run.id)).toMatchObject({ status: 'running' });
      expect(await stop('pending')).toBe(true);
      expect(await h.repository.get(run.id)).toMatchObject({ status: 'stopped', stopCode: 'requirement_failed' });
      expect((await h.repository.steps(run.id))[0]).toEqual({ runId: run.id, stepId: 'open', position: 0, status: 'stopped', code: 'issues_still_open' });
      expect((await eventsOf(h, run)).filter((e) => e.action === 'process.ended')).toHaveLength(1);
    });

    it('PRC-7 end with a step rolls both back when the audit append fails', async () => {
      const h = await setup();
      const run = await started(h);
      h.failNextAudit();
      await expect(h.repository.end(run.id, 'stopped', 'read_failed', runEvent(run, 'process.ended'), { stepId: 'open', from: ['pending'], change: { status: 'stopped', code: 'x' } })).rejects.toThrow();
      expect(await h.repository.get(run.id)).toMatchObject({ status: 'running' });
      expect((await h.repository.steps(run.id))[0]?.status).toBe('pending');
    });

    describe('NTF-1 the end of a run tells its channels', () => {
      const told = async (h: ProcessRunRepositoryHarness, runId: string): Promise<string[]> => (await h.notifications(runId)).map((row) => `${row.kind} ${row.target}`);

      it('NTF-1 end queues one notification per target, of the kind of the status, each target once', async () => {
        const h = await setup();
        const completed = await started(h);
        expect(await h.repository.end(completed.id, 'completed', undefined, runEvent(completed, 'process.ended'), undefined, ['chat', 'mail', 'chat'])).toBe(true);
        const rows = await h.notifications(completed.id);
        expect(rows.map((row) => [row.kind, row.target, row.processRunId, row.state, row.attempts])).toEqual([
          ['run_completed', 'chat', completed.id, 'pending', 0],
          ['run_completed', 'mail', completed.id, 'pending', 0],
        ]);
        // A row of a run belongs to no change-set.
        for (const row of rows) expect(row).not.toHaveProperty('changesetId');

        const stopped = await started(h);
        expect(await h.repository.end(stopped.id, 'stopped', 'read_failed', runEvent(stopped, 'process.ended'), { stepId: 'open', from: ['pending'], change: { status: 'stopped', code: 'read_failed' } }, ['chat'])).toBe(true);
        expect(await told(h, stopped.id)).toEqual(['run_stopped chat']);

        const cancelled = await started(h);
        expect(await h.repository.end(cancelled.id, 'cancelled', undefined, runEvent(cancelled, 'process.ended'), undefined, ['mail'])).toBe(true);
        expect(await told(h, cancelled.id)).toEqual(['run_stopped mail']);
        // Each run has its own.
        expect(await told(h, completed.id)).toHaveLength(2);
      });

      it('NTF-1 an end without targets, and one that names none, queues nothing', async () => {
        const h = await setup();
        const [a, b] = [await started(h), await started(h)];
        expect(await h.repository.end(a.id, 'completed', undefined, runEvent(a, 'process.ended'))).toBe(true);
        expect(await h.repository.end(b.id, 'completed', undefined, runEvent(b, 'process.ended'), undefined, [])).toBe(true);
        expect([await told(h, a.id), await told(h, b.id)]).toEqual([[], []]);
      });

      it('NTF-1 NTF-3 a run is told once: an end of a run that had ended, and one that loses the step, queue nothing', async () => {
        const h = await setup();
        const run = await started(h);
        const lost = await h.repository.end(run.id, 'stopped', 'read_failed', runEvent(run, 'process.ended'), { stepId: 'open', from: ['waiting'], change: { status: 'stopped' } }, ['lost']);
        expect(lost).toBe(false);
        expect(await told(h, run.id)).toEqual([]);
        expect(await h.repository.end(run.id, 'stopped', 'expired', runEvent(run, 'process.ended'), undefined, ['chat'])).toBe(true);
        expect(await h.repository.end(run.id, 'cancelled', undefined, runEvent(run, 'process.ended'), undefined, ['chat', 'late'])).toBe(false);
        expect(await h.repository.end(run.id, 'completed', undefined, runEvent(run, 'process.ended'), undefined, ['chat', 'late'])).toBe(false);
        expect(await told(h, run.id)).toEqual(['run_stopped chat']);
      });

      it('NTF-1 two ends that race tell only what the one that ended the run names', async () => {
        const h = await setup();
        const run = await started(h);
        const [cancelled, stopped] = await Promise.all([
          h.repository.end(run.id, 'cancelled', undefined, runEvent(run, 'process.ended'), undefined, ['on-cancel']),
          h.repository.end(run.id, 'stopped', 'read_failed', runEvent(run, 'process.ended'), { stepId: 'open', from: ['pending'], change: { status: 'stopped' } }, ['on-stop']),
        ]);
        expect([cancelled, stopped].filter(Boolean)).toHaveLength(1);
        expect(await told(h, run.id)).toEqual([cancelled ? 'run_stopped on-cancel' : 'run_stopped on-stop']);
      });

      it('NTF-1 when the audit append fails the run does not end and nothing is queued', async () => {
        const h = await setup();
        const run = await started(h);
        h.failNextAudit();
        await expect(h.repository.end(run.id, 'completed', undefined, runEvent(run, 'process.ended'), undefined, ['chat'])).rejects.toThrow();
        expect(await h.repository.get(run.id)).toMatchObject({ status: 'running' });
        expect(await told(h, run.id)).toEqual([]);
      });
    });

    it('PRC-7 a run that completed carries no stop code', async () => {
      const h = await setup();
      const run = await started(h);
      expect(await h.repository.end(run.id, 'completed', undefined, runEvent(run, 'process.ended'))).toBe(true);
      const ended = await h.repository.get(run.id);
      expect(ended?.status).toBe('completed');
      expect(ended).not.toHaveProperty('stopCode');
    });

    it('PRC-10 SEC-3 the input and what the steps read are cleared when a run ends, however it ends; statuses and codes stay', async () => {
      for (const status of ['completed', 'cancelled', 'stopped'] as const) {
        const h = await setup();
        const run = await started(h);
        await h.repository.recordStep(run.id, 'open', ['pending'], { status: 'read_done', result: { kind: 'list', items: [{ id: 'zz-read' }] } }, runEvent(run, 'process.step'));
        expect((await h.repository.get(run.id))?.input).toEqual({ milestone: 'v1' });
        expect((await h.repository.steps(run.id))[0]).toHaveProperty('result');
        const step = status === 'stopped' ? { stepId: 'label', from: ['pending'] as const, change: { status: 'stopped' as const, code: 'no_grant' } } : undefined;
        expect(await h.repository.end(run.id, status, status === 'stopped' ? 'policy_denied' : undefined, runEvent(run, 'process.ended'), step)).toBe(true);
        expect((await h.repository.get(run.id))?.input).toEqual({});
        const steps = await h.repository.steps(run.id);
        expect(steps.map((s) => s.status)).toEqual(['read_done', status === 'stopped' ? 'stopped' : 'pending']);
        for (const s of steps) expect(s).not.toHaveProperty('result');
        if (status === 'stopped') expect(steps[1]?.code).toBe('no_grant');
      }
    });

    it('PRC-10 a run that did not end keeps its input and results: an end that loses changes nothing', async () => {
      const h = await setup();
      const run = await started(h);
      await h.repository.recordStep(run.id, 'open', ['pending'], { status: 'read_done', result: { kind: 'list', items: [{ id: 'zz-read' }] } }, runEvent(run, 'process.step'));
      // The step named is not in the status the end expects: nothing is written.
      expect(await h.repository.end(run.id, 'stopped', 'policy_denied', runEvent(run, 'process.ended'), { stepId: 'label', from: ['waiting'], change: { status: 'stopped' } })).toBe(false);
      expect((await h.repository.get(run.id))?.input).toEqual({ milestone: 'v1' });
      expect((await h.repository.steps(run.id))[0]).toHaveProperty('result');
    });

    it('PRC-7 only a stopped run keeps a stop code: one handed in with completed or cancelled is dropped', async () => {
      for (const status of ['completed', 'cancelled'] as const) {
        const h = await setup();
        const run = await started(h);
        expect(await h.repository.end(run.id, status, 'expired', runEvent(run, 'process.ended'))).toBe(true);
        expect(await h.repository.get(run.id)).not.toHaveProperty('stopCode');
      }
    });

    it('TRG-2 a run keeps the trigger that started it; a run a person started has none', async () => {
      const h = await setup();
      const trigger = `nightly-${randomUUID()}`;
      const triggered: ProcessRun = { ...contractRun(), trigger };
      await h.repository.create(triggered, runEvent(triggered, 'process.started'));
      expect((await h.repository.get(triggered.id))?.trigger).toBe(trigger);
      const plain = await started(h);
      expect((await h.repository.get(plain.id))?.trigger).toBeUndefined();
    });

    describe('PRC-13 list', () => {
      // A database may be shared between cases: every case has subjects and a process of its own.
      function world(h: ProcessRunRepositoryHarness) {
        const tag = randomUUID();
        const processId = `p-${tag}`;
        const other = `q-${tag}`;
        const at = (minutesAgo: number): Date => new Date(Date.UTC(2026, 0, 1, 12, 0, 0) - minutesAgo * 60_000);
        const make = async (subject: string, minutesAgo: number, extra: Partial<ProcessRun> = {}): Promise<ProcessRun> => {
          const run: ProcessRun = { ...contractRun(), processId, starter: { subject: `${subject}-${tag}`, groups: [] }, createdAt: at(minutesAgo), progressedAt: at(minutesAgo), ...extra };
          await h.repository.create(run, runEvent(run, 'process.started'));
          return run;
        };
        const seen = (subject: string, triggerProcessIds: readonly string[] = [], all = false): RunVisibility => ({ subject: `${subject}-${tag}`, triggerProcessIds, all });
        return { processId, other, make, seen };
      }
      const ids = (runs: readonly ProcessRun[]): string[] => runs.map((r) => r.id);

      it('PRC-13 a caller gets the runs they started, newest first, and none of another starter', async () => {
        const h = await setup();
        const w = world(h);
        const old = await w.make('alice', 30);
        const recent = await w.make('alice', 10);
        await w.make('bob', 20);
        expect(ids(await h.repository.list({ visibleTo: w.seen('alice'), limit: 10 }))).toEqual([recent.id, old.id]);
        expect(await h.repository.list({ visibleTo: w.seen('carol'), limit: 10 })).toEqual([]);
      });

      it('TRG-2 a run a trigger started is listed to callers whose roles list its process; a run a person started is not, whatever they list', async () => {
        const h = await setup();
        const w = world(h);
        const nightly = await w.make('service', 5, { trigger: `nightly-${randomUUID()}` });
        const elsewhere = await w.make('service', 6, { trigger: `weekly-${randomUUID()}`, processId: w.other });
        const bobs = await w.make('bob', 7);
        expect(ids(await h.repository.list({ visibleTo: w.seen('alice', [w.processId]), limit: 10 }))).toEqual([nightly.id]);
        expect(ids(await h.repository.list({ visibleTo: w.seen('alice', [w.other, w.processId]), limit: 10 }))).toEqual([nightly.id, elsewhere.id]);
        expect(await h.repository.list({ visibleTo: w.seen('alice', []), limit: 10 })).toEqual([]);
        expect(ids(await h.repository.list({ visibleTo: w.seen('bob', []), limit: 10 }))).toEqual([bobs.id]);
      });

      it('PRC-13 a viewer of everything gets every run; status and process narrow the list', async () => {
        const h = await setup();
        const w = world(h);
        const running = await w.make('alice', 3);
        const ended = await w.make('bob', 2);
        await h.repository.end(ended.id, 'stopped', 'read_failed', runEvent(ended, 'process.ended'));
        const elsewhere = await w.make('bob', 1, { processId: w.other });
        const all = w.seen('vera', [], true);
        expect(ids(await h.repository.list({ visibleTo: all, processId: w.processId, limit: 10 }))).toEqual([ended.id, running.id]);
        expect(ids(await h.repository.list({ visibleTo: all, processId: w.processId, status: 'running', limit: 10 }))).toEqual([running.id]);
        expect(ids(await h.repository.list({ visibleTo: all, processId: w.processId, status: 'stopped', limit: 10 }))).toEqual([ended.id]);
        expect(ids(await h.repository.list({ visibleTo: all, processId: w.other, limit: 10 }))).toEqual([elsewhere.id]);
        expect(ids(await h.repository.list({ visibleTo: w.seen('bob'), processId: w.processId, limit: 10 }))).toEqual([ended.id]);
      });

      it('PRC-13 runs created at the same instant are ordered by ID, and a page continues after the last run of the one before', async () => {
        const h = await setup();
        const w = world(h);
        const twins = [await w.make('alice', 5), await w.make('alice', 5), await w.make('alice', 5)].sort((a, b) => (a.id < b.id ? 1 : -1));
        const oldest = await w.make('alice', 9);
        const visibleTo = w.seen('alice');
        const first = await h.repository.list({ visibleTo, limit: 2 });
        expect(ids(first)).toEqual([twins[0]?.id, twins[1]?.id]);
        const last = first[1];
        if (last === undefined) throw new Error('the first page is short');
        const second = await h.repository.list({ visibleTo, limit: 2, before: { createdAt: last.createdAt, id: last.id } });
        expect(ids(second)).toEqual([twins[2]?.id, oldest.id]);
        expect(await h.repository.list({ visibleTo, limit: 2, before: { createdAt: oldest.createdAt, id: oldest.id } })).toEqual([]);
      });

      it('PRC-13 every listed run passes the rule, and a listed run that ended holds no input', async () => {
        const h = await setup();
        const w = world(h);
        const mine = await w.make('alice', 2);
        await h.repository.end(mine.id, 'completed', undefined, runEvent(mine, 'process.ended'));
        await w.make('bob', 1);
        const visibleTo = w.seen('alice', [w.processId]);
        const listed = await h.repository.list({ visibleTo, limit: 10 });
        expect(listed.every((run) => runVisibleTo(visibleTo, run))).toBe(true);
        expect(listed.map((run) => [run.id, run.status, run.input])).toEqual([[mine.id, 'completed', {}]]);
      });
    });

    it('TRG-3 runningOfTrigger says whether a run of the trigger is still running; other triggers and ended runs do not count', async () => {
      const h = await setup();
      const trigger = `nightly-${randomUUID()}`;
      expect(await h.repository.runningOfTrigger(trigger)).toBeUndefined();
      const other: ProcessRun = { ...contractRun(), trigger: `other-${randomUUID()}` };
      await h.repository.create(other, runEvent(other, 'process.started'));
      expect(await h.repository.runningOfTrigger(trigger)).toBeUndefined();
      const run: ProcessRun = { ...contractRun(), trigger };
      await h.repository.create(run, runEvent(run, 'process.started'));
      expect(await h.repository.runningOfTrigger(trigger)).toBe(run.id);
      await h.repository.end(run.id, 'completed', undefined, runEvent(run, 'process.ended'));
      expect(await h.repository.runningOfTrigger(trigger)).toBeUndefined();
      expect(await h.repository.runningOfTrigger('')).toBeUndefined();
    });

    it('TRG-3 a trigger has at most one running run: a second create is refused as such and stores nothing; after the first ended it is taken', async () => {
      const h = await setup();
      const trigger = `nightly-${randomUUID()}`;
      const first: ProcessRun = { ...contractRun(), trigger };
      await h.repository.create(first, runEvent(first, 'process.started'));
      const second: ProcessRun = { ...contractRun(), trigger };
      await expect(h.repository.create(second, runEvent(second, 'process.started'))).rejects.toBeInstanceOf(TriggerRunExistsError);
      expect(await h.repository.get(second.id)).toBeUndefined();
      expect(await eventsOf(h, second)).toEqual([]);
      await h.repository.end(first.id, 'completed', undefined, runEvent(first, 'process.ended'));
      await h.repository.create(second, runEvent(second, 'process.started'));
      expect(await h.repository.runningOfTrigger(trigger)).toBe(second.id);
    });

    it('PRC-7 runs without a trigger are not limited: two of one process run side by side', async () => {
      const h = await setup();
      await started(h);
      await started(h);
    });

    it('PRC-7 requestCancel marks a running run, repeats without harm, and says not_running once it ended', async () => {
      const h = await setup();
      const run = await started(h);
      expect(await h.repository.requestCancel(run.id)).toBe('requested');
      expect(await h.repository.requestCancel(run.id)).toBe('requested');
      expect(await h.repository.get(run.id)).toMatchObject({ status: 'running', cancelRequested: true });
      await h.repository.end(run.id, 'cancelled', undefined, runEvent(run, 'process.ended'));
      expect(await h.repository.requestCancel(run.id)).toBe('not_running');
    });

    it('PRC-7 expired lists running runs without progress since the given time, oldest first, up to the limit', async () => {
      const h = await setup();
      const old = await started(h, 30);
      const older = await started(h, 40);
      const fresh = await started(h, 1);
      const ended = await started(h, 50);
      await h.repository.end(ended.id, 'completed', undefined, runEvent(ended, 'process.ended'));
      const before = new Date(Date.now() - 24 * HOUR);
      const mine = new Set([old.id, older.id, fresh.id, ended.id]);
      expect((await h.repository.expired(before, 1000)).filter((id) => mine.has(id))).toEqual([older.id, old.id]);
      expect(await h.repository.expired(before, 1)).toHaveLength(1);
      // Progress takes a run off the list.
      await h.repository.recordStep(old.id, 'open', ['pending'], { status: 'read_done' }, runEvent(old, 'process.step'));
      expect((await h.repository.expired(before, 1000)).filter((id) => mine.has(id))).toEqual([older.id]);
    });
  });
}
