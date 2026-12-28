// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { InMemoryAuditLog } from './in-memory-audit-log.js';
import { InMemoryTriggerNotificationOutbox } from './in-memory-trigger-notification-outbox.js';
import { describeTriggerNotificationOutboxContract } from './trigger-notification-outbox-contract.js';

describeTriggerNotificationOutboxContract('in-memory', () => {
  const audit = new InMemoryAuditLog();
  const outbox = new InMemoryTriggerNotificationOutbox(audit);
  return Promise.resolve({ outbox, rows: () => Promise.resolve(outbox.all()), auditEvents: () => Promise.resolve(audit.events) });
});
