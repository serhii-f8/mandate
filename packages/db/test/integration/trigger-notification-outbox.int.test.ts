// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditEventInput, TriggerNoticeRow } from '@mandate/core';
import { describeTriggerNotificationOutboxContract, startPostgres, type StartedPostgres } from '@mandate/testing';
import { createDb, type Database } from '../../src/client.js';
import { runMigrations } from '../../src/migrate.js';
import { auditEvent, triggerNotification } from '../../src/schema.js';
import { PostgresTriggerNotificationOutbox } from '../../src/trigger-notification-outbox.js';

let postgres: StartedPostgres;

beforeAll(async () => {
  postgres = await startPostgres();
});

afterAll(async () => {
  await postgres.stop();
});

async function migrated(): Promise<Database> {
  const url = await postgres.createDatabase();
  await runMigrations(url);
  return createDb(url, { onError: () => undefined });
}

async function rowsOf(database: Database): Promise<TriggerNoticeRow[]> {
  const rows = await database.db.select().from(triggerNotification);
  return rows.map(({ lastError, sentAt, ...row }) => ({ ...row, ...(lastError === null ? {} : { lastError }), ...(sentAt === null ? {} : { sentAt }) }));
}

async function auditOf(database: Database): Promise<AuditEventInput[]> {
  const rows = await database.db.select().from(auditEvent).orderBy(asc(auditEvent.seq));
  return rows
    .filter((r) => r.action.startsWith('notification.'))
    .map((r) => ({
      id: r.id,
      actor: r.actor,
      action: r.action as AuditEventInput['action'],
      ...(r.subject === null ? {} : { subject: r.subject }),
      outcome: r.outcome as AuditEventInput['outcome'],
      correlationId: r.correlationId,
      details: r.details,
    }));
}

// Claims are global: every case gets a database of its own.
describeTriggerNotificationOutboxContract('postgres', async () => {
  const database = await migrated();
  return {
    outbox: new PostgresTriggerNotificationOutbox(database.db),
    rows: () => rowsOf(database),
    auditEvents: () => auditOf(database),
    close: () => database.close(),
  };
});

describe('NTF-3 trigger notification outbox on PostgreSQL', () => {
  const AT = new Date('2026-03-01T00:00:00.000Z');

  it('NFR-4 a claim skips the rows another dispatcher holds instead of waiting', async () => {
    const database = await migrated();
    const holder = await database.pool.connect();
    try {
      const outbox = new PostgresTriggerNotificationOutbox(database.db);
      await outbox.queue({ triggerId: 'nightly', processId: 'release.close', reason: 'policy_denied', now: AT, targets: ['t-0', 't-1', 't-2'], newId: randomUUID });
      await holder.query('BEGIN');
      expect((await holder.query(`SELECT id FROM trigger_notification WHERE target = 't-0' FOR UPDATE`)).rowCount).toBe(1);
      const free = await outbox.claim({ now: AT, limit: 20, leaseMs: 120_000 });
      expect(free.map((r) => r.target).sort()).toEqual(['t-1', 't-2']);
      await holder.query('COMMIT');
      expect((await outbox.claim({ now: AT, limit: 20, leaseMs: 120_000 })).map((r) => r.target)).toEqual(['t-0']);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      await database.close();
    }
  });

  it('SEC-3 a store failure throws a fixed message without the target', async () => {
    const database = await migrated();
    try {
      await database.pool.query('DROP TABLE trigger_notification');
      const failure = await new PostgresTriggerNotificationOutbox(database.db)
        .queue({ triggerId: 'nightly', processId: 'release.close', reason: 'policy_denied', now: AT, targets: ['secret-target-91'], newId: randomUUID })
        .then(
          () => '',
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
      expect(failure).toMatch(/sqlstate 42P01/);
      expect(failure).not.toContain('secret-target-91');
    } finally {
      await database.close();
    }
  });
});
