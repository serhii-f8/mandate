// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { AuditEventInput, NotificationDeliveries, NotificationError, NotificationRowBase } from '@mandate/core';
import type { InMemoryAuditLog } from './in-memory-audit-log.js';

function byDue(a: NotificationRowBase, b: NotificationRowBase): number {
  return a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * The claim and the marks of the in-memory outboxes (NTF-3). Claims are synchronous, so concurrent
 * claims are disjoint; marks are fenced by `attempt` and `state = 'pending'` like PostgreSQL.
 */
export abstract class InMemoryNotificationDeliveries<Row extends NotificationRowBase> implements NotificationDeliveries<Row> {
  protected readonly rows = new Map<string, Row>();
  protected readonly keys = new Set<string>();

  constructor(private readonly audit: InMemoryAuditLog) {}

  claim(req: { now: Date; limit: number; leaseMs: number }): Promise<readonly Row[]> {
    const due = [...this.rows.values()]
      .filter((r) => r.state === 'pending' && r.nextAttemptAt.getTime() <= req.now.getTime())
      .sort(byDue)
      .slice(0, Math.max(0, req.limit));
    // Sorted again after the lease, as PostgreSQL sorts the RETURNING rows.
    const claimed = due.map((r) => {
      const next: Row = { ...r, attempts: r.attempts + 1, nextAttemptAt: new Date(req.now.getTime() + req.leaseMs) };
      this.rows.set(r.id, next);
      return structuredClone(next);
    });
    return Promise.resolve(claimed.sort(byDue));
  }

  markSent(req: { id: string; attempt: number; now: Date; audit: AuditEventInput }): Promise<boolean> {
    return this.finish(req.id, req.attempt, req.audit, (row) => {
      const next: Row = { ...row, state: 'sent', sentAt: new Date(req.now.getTime()) };
      // Cleared on success.
      Reflect.deleteProperty(next, 'lastError');
      return next;
    });
  }

  markRetry(req: { id: string; attempt: number; error: NotificationError; nextAttemptAt: Date }): Promise<boolean> {
    const row = this.fenced(req.id, req.attempt);
    if (row === undefined) return Promise.resolve(false);
    this.rows.set(row.id, { ...row, lastError: req.error, nextAttemptAt: new Date(req.nextAttemptAt.getTime()) });
    return Promise.resolve(true);
  }

  markFailed(req: { id: string; attempt: number; error: NotificationError; audit: AuditEventInput }): Promise<boolean> {
    return this.finish(req.id, req.attempt, req.audit, (row) => ({ ...row, state: 'failed', lastError: req.error }));
  }

  private fenced(id: string, attempt: number): Row | undefined {
    const row = this.rows.get(id);
    return row?.state === 'pending' && row.attempts === attempt ? row : undefined;
  }

  /** Applies the final state synchronously, then appends the audit event; undoes the change if the append fails. */
  private async finish(id: string, attempt: number, audit: AuditEventInput, apply: (row: Row) => Row): Promise<boolean> {
    const row = this.fenced(id, attempt);
    if (row === undefined) return false;
    const next = apply(row);
    this.rows.set(id, next);
    try {
      await this.audit.append(audit);
    } catch (error) {
      if (this.rows.get(id) === next) this.rows.set(id, row);
      throw error;
    }
    return true;
  }
}
