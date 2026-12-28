// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { runGoesOn, runNotificationKind, runVisibleTo, TriggerRunExistsError, type AuditEventInput, type ProcessRun, type ProcessRunRepository, type RunListFilter, type RunStatus, type RunStep, type RunStepChange, type StepStatus, type StopCode } from '@mandate/core';
import { InMemoryAuditLog } from './in-memory-audit-log.js';
import { InMemoryNotificationOutbox } from './in-memory-notification-outbox.js';

interface Entry {
  run: ProcessRun;
  steps: RunStep[];
}

/**
 * Run storage for unit tests (PRC-7), with the behaviour of the PostgreSQL implementation: each
 * change is applied before the audit append is awaited, so concurrent callers see it, and undone
 * when the append fails.
 */
export class InMemoryProcessRunRepository implements ProcessRunRepository {
  readonly audit: InMemoryAuditLog;
  /** NTF-1: where an ended run queues its notifications; the dispatcher of a test claims from it. */
  readonly outbox: InMemoryNotificationOutbox;
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => Date;

  constructor(audit: InMemoryAuditLog = new InMemoryAuditLog(), options: { readonly now?: () => Date; readonly outbox?: InMemoryNotificationOutbox } = {}) {
    this.audit = audit;
    this.outbox = options.outbox ?? new InMemoryNotificationOutbox(audit);
    this.now = options.now ?? (() => new Date());
  }

  /** Whether a run with this ID exists; the in-memory change-set repository asks, as the foreign key does. */
  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Whether the run may still start a write (PRC-7), undefined for a run that is not stored; asked by the in-memory change-set repository. */
  goesOn(id: string): boolean | undefined {
    const run = this.entries.get(id)?.run;
    return run === undefined ? undefined : runGoesOn(run);
  }

  async create(run: ProcessRun, audit: AuditEventInput): Promise<void> {
    if (this.entries.has(run.id)) throw new Error(`process run ${run.id} already exists`);
    // TRG-3: as the unique index of the PostgreSQL table.
    // Checked and stored without an await in between, so two creations at once cannot both pass.
    if (run.trigger !== undefined && run.status === 'running' && this.runningRunOf(run.trigger) !== undefined) throw new TriggerRunExistsError();
    const steps = run.definition.steps.map((step, position): RunStep => ({ runId: run.id, stepId: step.id, position, status: 'pending' }));
    this.entries.set(run.id, { run: structuredClone(run), steps });
    try {
      await this.audit.append(audit);
    } catch (error) {
      this.entries.delete(run.id);
      throw error;
    }
  }

  get(id: string): Promise<ProcessRun | undefined> {
    const entry = this.entries.get(id);
    return Promise.resolve(entry === undefined ? undefined : structuredClone(entry.run));
  }

  list(filter: RunListFilter): Promise<readonly ProcessRun[]> {
    const { before } = filter;
    // Newest first, then by ID descending, as the PostgreSQL query orders.
    const newestFirst = (a: ProcessRun, b: ProcessRun): number => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    const runs = [...this.entries.values()]
      .map((entry) => entry.run)
      .filter((run) => runVisibleTo(filter.visibleTo, run))
      .filter((run) => (filter.status === undefined || run.status === filter.status) && (filter.processId === undefined || run.processId === filter.processId))
      .filter((run) => before === undefined || newestFirst({ ...run, createdAt: before.createdAt, id: before.id }, run) < 0)
      .sort(newestFirst)
      .slice(0, filter.limit);
    return Promise.resolve(structuredClone(runs));
  }

  steps(id: string): Promise<readonly RunStep[]> {
    return Promise.resolve(structuredClone(this.entries.get(id)?.steps ?? []));
  }

  async recordStep(runId: string, stepId: string, from: readonly StepStatus[], next: RunStepChange, audit: AuditEventInput): Promise<RunStep | undefined> {
    const entry = this.entries.get(runId);
    if (entry?.run.status !== 'running') return undefined;
    const index = entry.steps.findIndex((s) => s.stepId === stepId);
    const before = entry.steps[index];
    if (before === undefined || !from.includes(before.status)) return undefined;
    const runBefore = entry.run;
    const step: RunStep = {
      runId,
      stepId,
      position: before.position,
      status: next.status,
      ...(next.result === undefined ? {} : { result: structuredClone(next.result) }),
      ...(next.code === undefined ? {} : { code: next.code }),
    };
    entry.steps[index] = step;
    // Later than any earlier mark, also when the clock did not move.
    entry.run = { ...runBefore, progressedAt: new Date(Math.max(this.now().getTime(), runBefore.progressedAt.getTime() + 1)) };
    try {
      await this.audit.append(audit);
    } catch (error) {
      entry.steps[index] = before;
      entry.run = runBefore;
      throw error;
    }
    return structuredClone(step);
  }

  async end(
    runId: string,
    status: Exclude<RunStatus, 'running'>,
    stopCode: StopCode | undefined,
    audit: AuditEventInput,
    step?: { readonly stepId: string; readonly from: readonly StepStatus[]; readonly change: RunStepChange },
    notify: readonly string[] = [],
  ): Promise<boolean> {
    const entry = this.entries.get(runId);
    if (entry?.run.status !== 'running') return false;
    const before = entry.run;
    const index = step === undefined ? -1 : entry.steps.findIndex((s) => s.stepId === step.stepId);
    const stepBefore = entry.steps[index];
    if (step !== undefined) {
      if (stepBefore === undefined || !step.from.includes(stepBefore.status)) return false;
      entry.steps[index] = {
        runId,
        stepId: step.stepId,
        position: stepBefore.position,
        status: step.change.status,
        ...(step.change.result === undefined ? {} : { result: structuredClone(step.change.result) }),
        ...(step.change.code === undefined ? {} : { code: step.change.code }),
      };
    }
    const stepsBefore = [...entry.steps];
    // A running run has no stop code, so nothing is carried over. PRC-10: nothing reads the input or a result after the end.
    entry.run = { ...before, input: {}, status, ...(status === 'stopped' && stopCode !== undefined ? { stopCode } : {}) };
    entry.steps = entry.steps.map((s) => ({ runId: s.runId, stepId: s.stepId, position: s.position, status: s.status, ...(s.code === undefined ? {} : { code: s.code }) }));
    // NTF-1: with the end, before anything is awaited, as the one transaction of PostgreSQL.
    this.outbox.enqueueRun(runId, runNotificationKind(status), notify, this.now());
    try {
      await this.audit.append(audit);
    } catch (error) {
      this.outbox.dropRun(runId);
      entry.run = before;
      entry.steps = stepsBefore;
      if (stepBefore !== undefined) entry.steps[index] = stepBefore;
      throw error;
    }
    return true;
  }

  requestCancel(runId: string): Promise<'requested' | 'not_running' | 'not_found'> {
    const entry = this.entries.get(runId);
    if (entry === undefined) return Promise.resolve('not_found');
    if (entry.run.status !== 'running') return Promise.resolve('not_running');
    entry.run = { ...entry.run, cancelRequested: true };
    return Promise.resolve('requested');
  }

  expired(before: Date, limit: number): Promise<readonly string[]> {
    return Promise.resolve(
      [...this.entries.values()]
        .map((e) => e.run)
        .filter((run) => run.status === 'running' && run.progressedAt.getTime() < before.getTime())
        .sort((a, b) => a.progressedAt.getTime() - b.progressedAt.getTime() || (a.id < b.id ? -1 : 1))
        .slice(0, Math.max(0, limit))
        .map((run) => run.id),
    );
  }

  runningOfTrigger(triggerId: string): Promise<string | undefined> {
    return Promise.resolve(triggerId === '' ? undefined : this.runningRunOf(triggerId));
  }

  private runningRunOf(triggerId: string): string | undefined {
    return [...this.entries.values()].find((e) => e.run.status === 'running' && e.run.trigger === triggerId)?.run.id;
  }
}
