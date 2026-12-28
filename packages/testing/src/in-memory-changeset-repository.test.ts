// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { describeApprovalRepositoryContract } from './approval-repository-contract.js';
import { describeChangeSetRepositoryContract, type ChangeSetRepositoryHarness } from './changeset-repository-contract.js';
import { InMemoryFileStore } from './in-memory-file-store.js';
import { InMemoryAuditLog } from './in-memory-audit-log.js';
import { InMemoryChangeSetRepository } from './in-memory-changeset-repository.js';
import { InMemoryProcessRunRepository } from './in-memory-process-run-repository.js';
import { submitChangeSet } from './approval-fixtures.js';

function setup(): Promise<ChangeSetRepositoryHarness> {
  const audit = new InMemoryAuditLog();
  const files = new InMemoryFileStore();
  const runs = new InMemoryProcessRunRepository(audit);
  const repository = new InMemoryChangeSetRepository(audit, undefined, { files, runs });
  return Promise.resolve({
    repository,
    files,
    runs,
    auditEvents: () => Promise.resolve([...audit.events]),
    failNextAudit: () => {
      audit.failNext = new Error('audit down');
    },
    notifications: (changesetId) => repository.outbox.listFor(changesetId),
  });
}

describeChangeSetRepositoryContract('in-memory', setup);
describeApprovalRepositoryContract('in-memory', setup);

describe('PRC-7 PRC-8 a step of a run that is not stored', () => {
  // PostgreSQL holds the reference by a foreign key, so the shared contract cannot reach this; it answers the same.
  it('PRC-8 is refused as the PostgreSQL repository refuses it: process_blocked at a start, not_prepared at a submission', async () => {
    const audit = new InMemoryAuditLog();
    const now = new Date();
    const repository = new InMemoryChangeSetRepository(audit, undefined, { runs: { has: () => true, goesOn: () => undefined } });
    const event = { id: 'e', actor: 'alice', action: 'changeset.transition' as const, outcome: 'ok' as const, correlationId: 'c', details: {} };
    const created = await repository.create({ id: 'cs', operation: 'op', connection: 'conn', requester: 'alice', args: {}, configHash: 'cfg', correlationId: 'c', createdAt: now, expiresAt: new Date(now.getTime() + 3_600_000), processRun: { id: 'gone', position: 0 } }, event);
    const prepared = await repository.completePreparation(created.id, { status: 'prepared', hash: 'h', hashVersion: 1, preparedAt: now, stats: { total: 0, included: 0, excluded: {}, written: 0, skipped: 0, failed: 0 } }, event);
    if (prepared === undefined) throw new Error('not prepared');
    expect(await repository.startExecution({ changesetId: 'cs', expectedHash: 'h', request: { actor: 'alice', groups: [], correlationId: 'c' }, now, event: () => event })).toEqual({ ok: false, reason: 'process_blocked' });
    await expect(submitChangeSet(repository, prepared, { at: now })).rejects.toThrow(/not_prepared/);
  });
});
