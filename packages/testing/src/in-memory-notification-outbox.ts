// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import {
  isRunNotification,
  type ChangeSetNotificationRow,
  type NewNotification,
  type NotificationOutbox,
  type NotificationRow,
  type RunNotificationKind,
  type RunNotificationRow,
} from '@mandate/core';
import { InMemoryAuditLog } from './in-memory-audit-log.js';
import { InMemoryNotificationDeliveries } from './in-memory-notification-deliveries.js';

function copy(row: NotificationRow): NotificationRow {
  return structuredClone(row);
}

function keyOf(changesetId: string, n: NewNotification): string {
  return JSON.stringify([changesetId, n.kind, n.round, n.step, n.target]);
}

function compareRows(a: NotificationRow, b: NotificationRow): number {
  const byText = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
  // A row of a run has no step; rows of a change-set and of a run are never listed together.
  const step = (row: NotificationRow): number => (isRunNotification(row) ? 0 : row.step);
  return a.createdAt.getTime() - b.createdAt.getTime() || byText(a.kind, b.kind) || step(a) - step(b) || byText(a.target, b.target);
}

/** In-memory NotificationOutbox for unit tests (NTF-3). */
export class InMemoryNotificationOutbox extends InMemoryNotificationDeliveries<NotificationRow> implements NotificationOutbox {
  constructor(audit: InMemoryAuditLog = new InMemoryAuditLog()) {
    super(audit);
  }

  /** The producer insert: one row per `(changeset, kind, round, step, target)`, later duplicates ignored. */
  enqueue(changesetId: string, notifications: readonly NewNotification[], at: Date): void {
    for (const n of notifications) {
      const key = keyOf(changesetId, n);
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      const id = randomUUID();
      this.rows.set(id, {
        id,
        kind: n.kind,
        changesetId,
        round: n.round,
        step: n.step,
        target: n.target,
        state: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(at.getTime()),
        createdAt: new Date(at.getTime()),
      });
    }
  }

  /** NTF-1: the producer insert of an ended run: one row per `(run, kind, target)`, later duplicates ignored. */
  enqueueRun(processRunId: string, kind: RunNotificationKind, targets: readonly string[], at: Date): void {
    for (const target of targets) {
      const key = JSON.stringify(['run', processRunId, kind, target]);
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      const id = randomUUID();
      this.rows.set(id, { id, kind, processRunId, target, state: 'pending', attempts: 0, nextAttemptAt: new Date(at.getTime()), createdAt: new Date(at.getTime()) });
    }
  }

  /** Takes back what `enqueueRun` queued for a run, as a transaction that rolls back does. */
  dropRun(processRunId: string): void {
    for (const [id, row] of this.rows) {
      if (!isRunNotification(row) || row.processRunId !== processRunId) continue;
      this.rows.delete(id);
      this.keys.delete(JSON.stringify(['run', processRunId, row.kind, row.target]));
    }
  }

  all(): readonly NotificationRow[] {
    return [...this.rows.values()].sort(compareRows).map(copy);
  }

  listFor(changesetId: string): Promise<readonly ChangeSetNotificationRow[]> {
    return Promise.resolve(this.all().filter((r): r is ChangeSetNotificationRow => !isRunNotification(r) && r.changesetId === changesetId));
  }

  listForRun(runId: string): Promise<readonly RunNotificationRow[]> {
    return Promise.resolve(this.all().filter((r): r is RunNotificationRow => isRunNotification(r) && r.processRunId === runId));
  }
}
