// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { InMemoryAuditLog } from './in-memory-audit-log.js';
import { InMemoryProcessRunRepository } from './in-memory-process-run-repository.js';
import { describeProcessRunRepositoryContract } from './process-run-repository-contract.js';

describeProcessRunRepositoryContract('in-memory', () => {
  const audit = new InMemoryAuditLog();
  return Promise.resolve({
    repository: new InMemoryProcessRunRepository(audit),
    auditEvents: () => Promise.resolve([...audit.events]),
    failNextAudit: () => {
      audit.failNext = new Error('audit down');
    },
  });
});
