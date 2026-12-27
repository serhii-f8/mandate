// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditEventInput, AuditLog } from '@mandate/core';
import { contractRun, describeProcessRunRepositoryContract, runEvent, startPostgres, type ProcessRunRepositoryHarness, type StartedPostgres } from '@mandate/testing';
import { DrizzleAuditLog } from '../../src/audit-log.js';
import { PostgresChangeSetRepository } from '../../src/changeset-repository.js';
import { createDb, type Database } from '../../src/client.js';
import { runMigrations } from '../../src/migrate.js';
import { PostgresNotificationOutbox } from '../../src/notification-outbox.js';
import { PostgresProcessRunRepository } from '../../src/process-run-repository.js';
import { auditEvent, changeSet, plan } from '../../src/schema.js';

let postgres: StartedPostgres;
let database: Database;

beforeAll(async () => {
  postgres = await startPostgres();
  const url = await postgres.createDatabase();
  await runMigrations(url);
  database = createDb(url, { onError: () => undefined });
});

afterAll(async () => {
  await database.close();
  await postgres.stop();
});

async function allAuditEvents(): Promise<AuditEventInput[]> {
  const rows = await database.db.select().from(auditEvent).orderBy(asc(auditEvent.seq));
  return rows.map((r) => ({
    id: r.id,
    actor: r.actor,
    action: r.action as AuditEventInput['action'],
    ...(r.subject === null ? {} : { subject: r.subject }),
    outcome: r.outcome as AuditEventInput['outcome'],
    correlationId: r.correlationId,
    details: r.details,
  }));
}

function harness(): Promise<ProcessRunRepositoryHarness> {
  let failNext = false;
  const repository = new PostgresProcessRunRepository(database.db, {
    auditFor: (tx): AuditLog => {
      const real = new DrizzleAuditLog(tx);
      return {
        append: async (event) => {
          if (failNext) {
            failNext = false;
            throw new Error('audit down');
          }
          await real.append(event);
        },
      };
    },
  });
  return Promise.resolve({
    repository,
    auditEvents: allAuditEvents,
    failNextAudit: () => {
      failNext = true;
    },
    notifications: (runId) => new PostgresNotificationOutbox(database.db).listForRun(runId),
  });
}

describeProcessRunRepositoryContract('postgres', harness);

describe('PRC-6 migration 0019: the guard on a change-set of a process run', () => {
  const NOW = new Date('2026-01-01T00:00:00.000Z');
  const event = (changesetId: string): AuditEventInput => ({ id: randomUUID(), actor: 'alice', action: 'changeset.transition', outcome: 'ok', correlationId: 'corr', changesetId, details: {} });

  async function stepChangeSet(): Promise<{ runId: string; id: string; changesets: PostgresChangeSetRepository }> {
    const runs = new PostgresProcessRunRepository(database.db);
    const changesets = new PostgresChangeSetRepository(database.db);
    const run = contractRun();
    await runs.create(run, runEvent(run, 'process.started'));
    const id = randomUUID();
    await changesets.create(
      { id, operation: 'catalog.update', connection: 'shop', requester: 'alice', args: {}, configHash: 'cfg', correlationId: 'corr', createdAt: NOW, expiresAt: new Date('2099-01-01T00:00:00.000Z'), processRun: { id: run.id, position: 1 } },
      event(id),
    );
    await changesets.completePreparation(id, { status: 'prepared', hashVersion: 1, hash: 'h', stats: await changesets.stats(id), preparedAt: NOW }, event(id));
    return { runId: run.id, id, changesets };
  }

  /** The database's own words for a refused statement: the trigger's message or the violated constraint. */
  async function refusal(statement: Promise<unknown>): Promise<string> {
    try {
      await statement;
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
      return `${error instanceof Error ? error.message : ''} ${cause}`;
    }
    return 'accepted';
  }

  it('PRC-6 the step of a run cannot be changed once the change-set left prepared', async () => {
    const { id, changesets } = await stepChangeSet();
    // While prepared the handover may move it; the plain update is accepted and put back.
    expect(await refusal(database.db.update(changeSet).set({ processStep: 2 }).where(eq(changeSet.id, id)))).toBe('accepted');
    await changesets.transition(id, ['prepared'], 'cancelled', event(id));
    const fixed = 'process run membership changes only while preparing or prepared';
    expect(await refusal(database.db.update(changeSet).set({ processRunId: null, processStep: null }).where(eq(changeSet.id, id)))).toContain(fixed);
    expect(await refusal(database.db.update(changeSet).set({ processStep: 0 }).where(eq(changeSet.id, id)))).toContain(fixed);
  });

  it('PRC-6 CS-9 the database refuses a change-set in a plan and in a run, and half a membership', async () => {
    const { id } = await stepChangeSet();
    const check = 'change_set_process_run_check';
    expect(await refusal(database.db.update(changeSet).set({ processStep: null }).where(eq(changeSet.id, id)))).toContain(check);
    expect(await refusal(database.db.update(changeSet).set({ processStep: -1 }).where(eq(changeSet.id, id)))).toContain(check);
    const planId = randomUUID();
    await database.db.insert(plan).values({ id: planId, title: 't', requester: 'alice', createdAt: NOW });
    expect(await refusal(database.db.update(changeSet).set({ planId, planStep: 1 }).where(eq(changeSet.id, id)))).toContain(check);
  });
});
