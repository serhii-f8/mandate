// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { InMemoryAuditLog } from './in-memory-audit-log.js';
import { InMemoryProcessRunRepository } from './in-memory-process-run-repository.js';
import { describeProcessRunRepositoryContract } from './process-run-repository-contract.js';

describeProcessRunRepositoryContract('in-memory', () => {
  const audit = new InMemoryAuditLog();
  const repository = new InMemoryProcessRunRepository(audit);
  return Promise.resolve({
    repository,
    auditEvents: () => Promise.resolve([...audit.events]),
    notifications: (runId) => repository.outbox.listForRun(runId),
    failNextAudit: () => {
      audit.failNext = new Error('audit down');
    },
  });
});
