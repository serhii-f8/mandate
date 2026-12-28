// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { utcDay, type TriggerNoticeRow, type TriggerNotificationOutbox } from '@mandate/core';
import { InMemoryAuditLog } from './in-memory-audit-log.js';
import { InMemoryNotificationDeliveries } from './in-memory-notification-deliveries.js';

/** In-memory TriggerNotificationOutbox for unit tests (NTF-1, NTF-3). */
export class InMemoryTriggerNotificationOutbox extends InMemoryNotificationDeliveries<TriggerNoticeRow> implements TriggerNotificationOutbox {
  constructor(audit: InMemoryAuditLog = new InMemoryAuditLog()) {
    super(audit);
  }

  queue(req: Parameters<TriggerNotificationOutbox['queue']>[0]): Promise<number> {
    const day = utcDay(req.now);
    let stored = 0;
    for (const target of req.targets) {
      const key = JSON.stringify([req.triggerId, req.reason, day, target]);
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      const id = req.newId();
      const at = req.now.getTime();
      this.rows.set(id, { id, triggerId: req.triggerId, processId: req.processId, reason: req.reason, day, target, state: 'pending', attempts: 0, nextAttemptAt: new Date(at), createdAt: new Date(at) });
      stored += 1;
    }
    return Promise.resolve(stored);
  }

  /** The stored rows in the order they were queued. */
  all(): readonly TriggerNoticeRow[] {
    return [...this.rows.values()].map((row) => structuredClone(row));
  }
}
