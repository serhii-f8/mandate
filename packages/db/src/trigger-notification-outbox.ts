// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { utcDay, type AuditEventInput, type NotificationError, type TriggerNoticeRow, type TriggerNotificationOutbox } from '@mandate/core';
import { DrizzleAuditLog } from './audit-log.js';
import type { Db } from './client.js';
import { guarded } from './errors.js';
import { triggerNotification } from './schema.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toRow(r: typeof triggerNotification.$inferSelect): TriggerNoticeRow {
  const { lastError, sentAt, ...row } = r;
  return { ...row, ...(lastError === null ? {} : { lastError }), ...(sentAt === null ? {} : { sentAt }) };
}

/**
 * PostgreSQL implementation of the core `TriggerNotificationOutbox` port (NTF-1, NTF-3, NFR-4) over
 * its own table. The claim and the fenced marks are those of `PostgresNotificationOutbox`, written
 * again so that the statements of that outbox stay as they are.
 */
export class PostgresTriggerNotificationOutbox implements TriggerNotificationOutbox {
  constructor(private readonly db: Db) {}

  async queue(req: Parameters<TriggerNotificationOutbox['queue']>[0]): Promise<number> {
    const targets = [...new Set(req.targets)];
    if (targets.length === 0) return 0;
    const day = utcDay(req.now);
    const stored = await guarded('trigger notification insert', () =>
      this.db
        .insert(triggerNotification)
        .values(
          targets.map((target) => ({
            id: req.newId(),
            triggerId: req.triggerId,
            processId: req.processId,
            reason: req.reason,
            day,
            target,
            nextAttemptAt: req.now,
            createdAt: req.now,
          })),
        )
        .onConflictDoNothing({ target: [triggerNotification.triggerId, triggerNotification.reason, triggerNotification.day, triggerNotification.target] })
        .returning({ id: triggerNotification.id }),
    );
    return stored.length;
  }

  async claim(req: { now: Date; limit: number; leaseMs: number }): Promise<readonly TriggerNoticeRow[]> {
    if (req.limit <= 0) return [];
    const due = this.db
      .select({ id: triggerNotification.id })
      .from(triggerNotification)
      .where(and(eq(triggerNotification.state, 'pending'), lte(triggerNotification.nextAttemptAt, req.now)))
      .orderBy(asc(triggerNotification.nextAttemptAt), asc(triggerNotification.id))
      .limit(req.limit)
      .for('update', { skipLocked: true });
    const rows = await guarded('trigger notification claim', () =>
      this.db
        .update(triggerNotification)
        .set({
          attempts: sql`${triggerNotification.attempts} + 1`,
          nextAttemptAt: new Date(req.now.getTime() + req.leaseMs),
        })
        .where(inArray(triggerNotification.id, due))
        .returning(),
    );
    // RETURNING has no order, and the rows of a claim share the leased time.
    return rows.map(toRow).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  markSent(req: { id: string; attempt: number; now: Date; audit: AuditEventInput }): Promise<boolean> {
    return this.finish(req.id, req.attempt, { state: 'sent', sentAt: req.now, lastError: null }, req.audit);
  }

  async markRetry(req: { id: string; attempt: number; error: NotificationError; nextAttemptAt: Date }): Promise<boolean> {
    if (!UUID.test(req.id)) return false;
    const rows = await guarded('trigger notification retry', () =>
      this.db
        .update(triggerNotification)
        .set({ lastError: req.error, nextAttemptAt: req.nextAttemptAt })
        .where(this.fence(req.id, req.attempt))
        .returning({ id: triggerNotification.id }),
    );
    return rows.length === 1;
  }

  markFailed(req: { id: string; attempt: number; error: NotificationError; audit: AuditEventInput }): Promise<boolean> {
    return this.finish(req.id, req.attempt, { state: 'failed', lastError: req.error }, req.audit);
  }

  private fence(id: string, attempt: number): ReturnType<typeof and> {
    return and(eq(triggerNotification.id, id), eq(triggerNotification.attempts, attempt), eq(triggerNotification.state, 'pending'));
  }

  /** The final state and its audit event (AUD-1) in one transaction; no audit row when fenced. */
  private async finish(id: string, attempt: number, set: PgUpdateSetSource<typeof triggerNotification>, audit: AuditEventInput): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return guarded('trigger notification mark', () =>
      this.db.transaction(async (tx) => {
        const rows = await tx.update(triggerNotification).set(set).where(this.fence(id, attempt)).returning({ id: triggerNotification.id });
        if (rows.length !== 1) return false;
        await new DrizzleAuditLog(tx).append(audit);
        return true;
      }),
    );
  }
}
