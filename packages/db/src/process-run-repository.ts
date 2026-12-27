// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { and, asc, desc, eq, inArray, isNotNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { runNotificationKind, TriggerRunExistsError, type AuditEventInput, type AuditLog, type ProcessRun, type ProcessRunRepository, type RunListFilter, type RunStatus, type RunStep, type RunStepChange, type StepStatus, type StopCode } from '@mandate/core';
import { DrizzleAuditLog } from './audit-log.js';
import type { Db, DbExecutor } from './client.js';
import { guarded, isUniqueViolation } from './errors.js';
import { insertRunNotifications } from './notification-outbox.js';
import { processRun, processRunStep } from './schema.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EXPIRED = 1000;
const MAX_LISTED = 500;

type RunRow = typeof processRun.$inferSelect;
type StepRow = typeof processRunStep.$inferSelect;

export interface PostgresProcessRunRepositoryOptions {
  /** Test seam: the audit log used inside a transaction. */
  readonly auditFor?: (tx: DbExecutor) => AuditLog;
  /** The time a notification of an ended run is queued at; default the clock. */
  readonly now?: () => Date;
}

function toRun(row: RunRow): ProcessRun {
  return {
    id: row.id,
    processId: row.processId,
    definition: row.definition,
    starter: row.starter,
    input: row.input,
    configHash: row.configHash,
    correlationId: row.correlationId,
    status: row.status,
    ...(row.stopCode === null ? {} : { stopCode: row.stopCode }),
    cancelRequested: row.cancelRequested,
    ...(row.trigger === null ? {} : { trigger: row.trigger }),
    createdAt: row.createdAt,
    progressedAt: row.progressedAt,
  };
}

function toStep(row: StepRow): RunStep {
  return {
    runId: row.runId,
    stepId: row.stepId,
    position: row.position,
    status: row.status,
    ...(row.result === null ? {} : { result: row.result }),
    ...(row.code === null ? {} : { code: row.code }),
  };
}

/**
 * PostgreSQL storage of process runs (PRC-7). Every state change and its audit event commit in
 * one transaction. Error messages carry no input or result values (SEC-3).
 */
export class PostgresProcessRunRepository implements ProcessRunRepository {
  private readonly auditFor: (tx: DbExecutor) => AuditLog;
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    options: PostgresProcessRunRepositoryOptions = {},
  ) {
    this.auditFor = options.auditFor ?? ((tx) => new DrizzleAuditLog(tx));
    this.now = options.now ?? (() => new Date());
  }

  async create(run: ProcessRun, audit: AuditEventInput): Promise<void> {
    if (!UUID.test(run.id)) throw new Error('invalid process run id');
    await guarded('process run create', async () => {
      try {
        await this.insertRun(run, audit);
      } catch (error) {
        // TRG-3: only the named index means "a run of this trigger is running"; anything else stays an error.
        if (isUniqueViolation(error, 'process_run_trigger_running_uq')) throw new TriggerRunExistsError();
        throw error;
      }
    });
  }

  private insertRun(run: ProcessRun, audit: AuditEventInput): Promise<void> {
    return this.db.transaction(async (tx) => {
        await tx.insert(processRun).values({
          id: run.id,
          processId: run.processId,
          definition: run.definition,
          starter: run.starter,
          input: { ...run.input },
          configHash: run.configHash,
          correlationId: run.correlationId,
          trigger: run.trigger ?? null,
          status: run.status,
          stopCode: run.stopCode ?? null,
          cancelRequested: run.cancelRequested,
          createdAt: run.createdAt,
          progressedAt: run.progressedAt,
        });
        await tx
          .insert(processRunStep)
          .values(run.definition.steps.map((step, position) => ({ runId: run.id, stepId: step.id, position, status: 'pending' as const })));
        await this.auditFor(tx).append(audit);
    });
  }

  async get(id: string): Promise<ProcessRun | undefined> {
    if (!UUID.test(id)) return undefined;
    return guarded('process run read', async () => {
      const [row] = await this.db.select().from(processRun).where(eq(processRun.id, id));
      return row === undefined ? undefined : toRun(row);
    });
  }

  async list(filter: RunListFilter): Promise<readonly ProcessRun[]> {
    const { visibleTo, before } = filter;
    // A cursor that names no run is past every run, as an unknown ID is not found.
    if (before !== undefined && (!UUID.test(before.id) || Number.isNaN(before.createdAt.getTime()))) return [];
    const conditions: SQL[] = [];
    if (!visibleTo.all) {
      // `runVisibleTo` of core, as SQL: the starter, or a triggered run of a process the caller's roles list.
      const mine = eq(processRun.starterSubject, visibleTo.subject);
      const triggered = visibleTo.triggerProcessIds.length === 0 ? undefined : and(isNotNull(processRun.trigger), inArray(processRun.processId, [...visibleTo.triggerProcessIds]));
      const visible = triggered === undefined ? mine : or(mine, triggered);
      if (visible !== undefined) conditions.push(visible);
    }
    if (filter.status !== undefined) conditions.push(eq(processRun.status, filter.status));
    if (filter.processId !== undefined) conditions.push(eq(processRun.processId, filter.processId));
    if (before !== undefined) conditions.push(sql`(${processRun.createdAt}, ${processRun.id}) < (${before.createdAt.toISOString()}::timestamptz, ${before.id}::uuid)`);
    const limit = Math.max(0, Math.min(Math.trunc(filter.limit), MAX_LISTED));
    return guarded('process run list', async () => {
      const rows = await this.db
        .select()
        .from(processRun)
        .where(and(...conditions))
        .orderBy(desc(processRun.createdAt), desc(processRun.id))
        .limit(limit);
      return rows.map(toRun);
    });
  }

  async steps(id: string): Promise<readonly RunStep[]> {
    if (!UUID.test(id)) return [];
    return guarded('process steps read', async () => {
      const rows = await this.db.select().from(processRunStep).where(eq(processRunStep.runId, id)).orderBy(asc(processRunStep.position));
      return rows.map(toStep);
    });
  }

  async recordStep(runId: string, stepId: string, from: readonly StepStatus[], next: RunStepChange, audit: AuditEventInput): Promise<RunStep | undefined> {
    if (!UUID.test(runId) || from.length === 0) return undefined;
    return guarded('process step update', () =>
      this.db.transaction(async (tx) => {
        // The run row's lock serializes step changes with the end of the run: nothing is recorded on an ended run.
        const [run] = await tx
          .select({ id: processRun.id })
          .from(processRun)
          .where(and(eq(processRun.id, runId), eq(processRun.status, 'running')))
          .for('no key update');
        if (run === undefined) return undefined;
        const [row] = await tx
          .update(processRunStep)
          .set({ status: next.status, result: next.result ?? null, code: next.code ?? null })
          .where(and(eq(processRunStep.runId, runId), eq(processRunStep.stepId, stepId), inArray(processRunStep.status, [...from])))
          .returning();
        if (row === undefined) return undefined;
        // The mark of progress is the statement's clock, read after the wait on the lock.
        await tx.update(processRun).set({ progressedAt: sql`statement_timestamp()` }).where(eq(processRun.id, runId));
        await this.auditFor(tx).append(audit);
        return toStep(row);
      }),
    );
  }

  async end(
    runId: string,
    status: Exclude<RunStatus, 'running'>,
    stopCode: StopCode | undefined,
    audit: AuditEventInput,
    step?: { readonly stepId: string; readonly from: readonly StepStatus[]; readonly change: RunStepChange },
    notify: readonly string[] = [],
  ): Promise<boolean> {
    if (!UUID.test(runId) || step?.from.length === 0) return false;
    return guarded('process run end', () =>
      this.db.transaction(async (tx) => {
        if (step !== undefined) {
          // The run row's lock first, as recordStep takes it; then the step's compare-and-set decides.
          const [run] = await tx
            .select({ id: processRun.id })
            .from(processRun)
            .where(and(eq(processRun.id, runId), eq(processRun.status, 'running')))
            .for('no key update');
          if (run === undefined) return false;
          const [changed] = await tx
            .update(processRunStep)
            .set({ status: step.change.status, result: step.change.result ?? null, code: step.change.code ?? null })
            .where(and(eq(processRunStep.runId, runId), eq(processRunStep.stepId, step.stepId), inArray(processRunStep.status, [...step.from])))
            .returning({ stepId: processRunStep.stepId });
          if (changed === undefined) return false;
        }
        const [row] = await tx
          .update(processRun)
          // PRC-10: nothing reads the input after the end.
          .set({ status, stopCode: status === 'stopped' ? (stopCode ?? null) : null, input: {} })
          .where(and(eq(processRun.id, runId), eq(processRun.status, 'running')))
          .returning({ id: processRun.id });
        if (row === undefined) return false;
        // PRC-10: nor what the steps read; statuses and codes stay.
        await tx.update(processRunStep).set({ result: null }).where(eq(processRunStep.runId, runId));
        // NTF-1: with the end, so a run is not ended and untold; only this call ended it, so it is told once.
        await insertRunNotifications(tx, runId, runNotificationKind(status), notify, this.now());
        await this.auditFor(tx).append(audit);
        return true;
      }),
    );
  }

  async requestCancel(runId: string): Promise<'requested' | 'not_running' | 'not_found'> {
    if (!UUID.test(runId)) return 'not_found';
    return guarded('process run cancel', async () => {
      const [row] = await this.db
        .update(processRun)
        .set({ cancelRequested: true })
        .where(and(eq(processRun.id, runId), eq(processRun.status, 'running')))
        .returning({ id: processRun.id });
      if (row !== undefined) return 'requested';
      const [known] = await this.db.select({ id: processRun.id }).from(processRun).where(eq(processRun.id, runId));
      return known === undefined ? 'not_found' : 'not_running';
    });
  }

  async expired(before: Date, limit: number): Promise<readonly string[]> {
    if (Number.isNaN(before.getTime()) || !Number.isInteger(limit) || limit < 1) return [];
    return guarded('process runs expired', async () => {
      const rows = await this.db
        .select({ id: processRun.id })
        .from(processRun)
        .where(and(eq(processRun.status, 'running'), lt(processRun.progressedAt, before)))
        .orderBy(asc(processRun.progressedAt), asc(processRun.id))
        .limit(Math.min(limit, MAX_EXPIRED));
      return rows.map((r) => r.id);
    });
  }

  async runningOfTrigger(triggerId: string): Promise<string | undefined> {
    if (triggerId === '' || triggerId.length > 64) return undefined;
    return guarded('process runs of trigger', async () => {
      const rows = await this.db
        .select({ id: processRun.id })
        .from(processRun)
        .where(and(eq(processRun.trigger, triggerId), eq(processRun.status, 'running')))
        .limit(1);
      return rows[0]?.id;
    });
  }
}
