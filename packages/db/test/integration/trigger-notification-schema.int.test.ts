// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPostgres, type StartedPostgres } from '@mandate/testing';
import { runMigrations } from '../../src/migrate.js';

let postgres: StartedPostgres;

beforeAll(async () => {
  postgres = await startPostgres();
});

afterAll(async () => {
  await postgres.stop();
});

/** The migrations as they were before 0025, in a directory of their own. */
function migrationsThrough0024(): string {
  const source = fileURLToPath(new URL('../../migrations', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'mandate-migrations-'));
  cpSync(source, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 24);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

const CHANGE_SET = `INSERT INTO change_set (id, operation, connection, requester, args, status, stats, config_hash, correlation_id, created_at, expires_at)
  VALUES ($1, 'catalog.update', 'shop', 'alice', '{}'::jsonb, 'preparing', '{}'::jsonb, 'cfg', 'corr', now(), now() + interval '1 day')`;
const RUN = `INSERT INTO process_run (id, process_id, definition, starter, input, config_hash, correlation_id, status, cancel_requested, created_at, progressed_at)
  VALUES ($1, 'release.close', '{}'::jsonb, '{"subject":"alice-id","groups":[]}'::jsonb, '{}'::jsonb, 'cfg', 'corr', 'running', false, now(), now())`;
/** The inserts of a 1.6.0 instance. */
const CHANGE_SET_ROW = `INSERT INTO notification_outbox (id, kind, changeset_id, round, step, target, next_attempt_at, created_at)
  VALUES ($1, 'approval_requested', $2, 1, 1, $3, now(), now())`;
const RUN_ROW = `INSERT INTO notification_outbox (id, kind, process_run_id, target, next_attempt_at, created_at)
  VALUES ($1, 'run_stopped', $2, $3, now(), now())`;

async function connected<T>(url: string, body: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await body(client);
  } finally {
    await client.end();
  }
}

/** The columns, constraints, indexes, triggers and rows of the outbox. */
async function outboxOf(client: pg.Client): Promise<Record<string, unknown[]>> {
  const rows = async (sql: string): Promise<unknown[]> => (await client.query<Record<string, unknown>>(sql)).rows;
  return {
    columns: await rows(`SELECT column_name, data_type, is_nullable, column_default, ordinal_position FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notification_outbox' ORDER BY ordinal_position`),
    constraints: await rows(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.notification_outbox'::regclass ORDER BY conname`),
    indexes: await rows(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'notification_outbox' ORDER BY indexname`),
    triggers: await rows(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.notification_outbox'::regclass AND NOT tgisinternal ORDER BY tgname`),
    rows: await rows('SELECT * FROM notification_outbox ORDER BY target'),
  };
}

describe('NTF-1 NFR-5 migration 0025: notices about firings that became no run', () => {
  it('NTF-1 NFR-5 migration 0025 applies beside rows of 0023 and leaves notification_outbox untouched', async () => {
    const url = await postgres.createDatabase();
    const folder = migrationsThrough0024();
    try {
      await connected(url, async (client) => {
        await migrate(drizzle(client), { migrationsFolder: folder });
        const [changeset, run] = [randomUUID(), randomUUID()];
        await client.query(CHANGE_SET, [changeset]);
        await client.query(RUN, [run]);
        await client.query(CHANGE_SET_ROW, [randomUUID(), changeset, 'chat']);
        await client.query(RUN_ROW, [randomUUID(), run, 'mail']);
        const before = await outboxOf(client);
        expect(before.rows).toHaveLength(2);
        expect(before.constraints?.length).toBeGreaterThan(0);

        expect((await runMigrations(url)).applied).toBeGreaterThanOrEqual(1);

        expect(await outboxOf(client)).toEqual(before);
        expect((await client.query('SELECT count(*)::int AS n FROM trigger_notification')).rows).toEqual([{ n: 0 }]);
        // An api or worker of 1.6.0 that is still running during the upgrade queues as before.
        await expect(client.query(CHANGE_SET_ROW, [randomUUID(), changeset, 'late'])).resolves.toBeDefined();
        await expect(client.query(RUN_ROW, [randomUUID(), run, 'late'])).resolves.toBeDefined();
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('NTF-1 the table holds one row per trigger, reason, day and target, and refuses an unknown reason or state', async () => {
    const url = await postgres.createDatabase();
    await runMigrations(url);
    await connected(url, async (client) => {
      const insert = (o: { trigger?: string; reason?: string; day?: string; target?: string; state?: string } = {}): Promise<unknown> =>
        client.query(
          `INSERT INTO trigger_notification (id, trigger_id, process_id, reason, day, target, state, next_attempt_at, created_at) VALUES ($1, $2, 'release.close', $3, $4, $5, $6, now(), now())`,
          [randomUUID(), o.trigger ?? 'nightly', o.reason ?? 'previous_run_running', o.day ?? '2026-12-28', o.target ?? 'chat', o.state ?? 'pending'],
        );
      await expect(insert()).resolves.toBeDefined();
      await expect(insert()).rejects.toThrow(/trigger_notification_producer_key/);
      for (const other of [{ trigger: 'hourly' }, { reason: 'policy_denied' }, { reason: 'invalid_input' }, { day: '2026-12-29' }, { target: 'mail' }]) await expect(insert(other)).resolves.toBeDefined();
      await expect(insert({ reason: 'unknown_trigger' })).rejects.toThrow(/trigger_notification_reason_check/);
      await expect(insert({ target: 'other', state: 'other' })).rejects.toThrow(/trigger_notification_state_check/);
    });
  });
});
