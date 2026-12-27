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

/** The migrations as they were before 0023, in a directory of their own. */
function migrationsThrough0022(): string {
  const source = fileURLToPath(new URL('../../migrations', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'mandate-migrations-'));
  cpSync(source, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 22);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

const CHANGE_SET = `INSERT INTO change_set (id, operation, connection, requester, args, status, stats, config_hash, correlation_id, created_at, expires_at)
  VALUES ($1, 'catalog.update', 'shop', 'alice', '{}'::jsonb, 'preparing', '{}'::jsonb, 'cfg', 'corr', now(), now() + interval '1 day')`;
const RUN = `INSERT INTO process_run (id, process_id, definition, starter, input, config_hash, correlation_id, status, cancel_requested, created_at, progressed_at)
  VALUES ($1, 'release.close', '{}'::jsonb, '{"subject":"alice-id","groups":[]}'::jsonb, '{}'::jsonb, 'cfg', 'corr', 'running', false, now(), now())`;
/** The insert of a 1.5.0 instance: a notification of a change-set, naming the columns it knows. */
const OLD_INSERT = `INSERT INTO notification_outbox (id, kind, changeset_id, round, step, target, next_attempt_at, created_at)
  VALUES ($1, $2, $3, 1, 1, $4, now(), now())`;

async function connected<T>(url: string, body: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await body(client);
  } finally {
    await client.end();
  }
}

describe('NTF-1 NFR-5 migration 0023: notifications that belong to a process run', () => {
  it('NTF-1 NFR-5 migration 0023 applies on a database at 0022 that holds notifications; they stay as they were, and an older instance still inserts its own', async () => {
    const url = await postgres.createDatabase();
    const folder = migrationsThrough0022();
    try {
      await connected(url, async (client) => {
        await migrate(drizzle(client), { migrationsFolder: folder });
        const changeset = randomUUID();
        await client.query(CHANGE_SET, [changeset]);
        const [pending, sent] = [randomUUID(), randomUUID()];
        await client.query(OLD_INSERT, [pending, 'approval_requested', changeset, 'chat']);
        await client.query(OLD_INSERT, [sent, 'execution_finished', changeset, 'mail']);
        await client.query(`UPDATE notification_outbox SET state = 'sent', sent_at = now(), attempts = 1 WHERE id = $1`, [sent]);

        expect((await runMigrations(url)).applied).toBeGreaterThanOrEqual(1);

        const rows = await client.query('SELECT id, kind, changeset_id, round, step, process_run_id, target, state FROM notification_outbox ORDER BY target');
        expect(rows.rows).toEqual([
          { id: pending, kind: 'approval_requested', changeset_id: changeset, round: 1, step: 1, process_run_id: null, target: 'chat', state: 'pending' },
          { id: sent, kind: 'execution_finished', changeset_id: changeset, round: 1, step: 1, process_run_id: null, target: 'mail', state: 'sent' },
        ]);
        // An api or worker of 1.5.0 that is still running during the upgrade.
        await client.query(OLD_INSERT, [randomUUID(), 'approval_decided', changeset, 'chat']);
        // Its producer key still holds.
        await expect(client.query(OLD_INSERT, [randomUUID(), 'approval_requested', changeset, 'chat'])).rejects.toThrow(/notification_outbox_producer_key/);
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('NTF-1 a row belongs to a change-set with its round and step, or to a run without them: the table refuses anything else', async () => {
    const url = await postgres.createDatabase();
    await runMigrations(url);
    await connected(url, async (client) => {
      const [changeset, run] = [randomUUID(), randomUUID()];
      await client.query(CHANGE_SET, [changeset]);
      await client.query(RUN, [run]);
      const insert = (kind: string, owner: { changeset?: string; round?: number; step?: number; run?: string }, target = 'chat'): Promise<unknown> =>
        client.query(
          `INSERT INTO notification_outbox (id, kind, changeset_id, round, step, process_run_id, target, next_attempt_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now(), now())`,
          [randomUUID(), kind, owner.changeset ?? null, owner.round ?? null, owner.step ?? null, owner.run ?? null, target],
        );
      await expect(insert('run_stopped', { run })).resolves.toBeDefined();
      await expect(insert('run_completed', { run })).resolves.toBeDefined();
      await expect(insert('approval_requested', { changeset, round: 1, step: 1 })).resolves.toBeDefined();

      const refused = /notification_outbox_owner_check/;
      // Both, neither, and each kind with the other's owner.
      await expect(insert('run_stopped', { run, changeset, round: 1, step: 1 }, 'a')).rejects.toThrow(refused);
      await expect(insert('run_stopped', {}, 'b')).rejects.toThrow(refused);
      await expect(insert('approval_requested', {}, 'c')).rejects.toThrow(refused);
      await expect(insert('run_stopped', { changeset, round: 1, step: 1 }, 'd')).rejects.toThrow(refused);
      await expect(insert('execution_finished', { run }, 'e')).rejects.toThrow(refused);
      // A run row with a round or a step, a change-set row without one.
      await expect(insert('run_stopped', { run, round: 1 }, 'f')).rejects.toThrow(refused);
      await expect(insert('run_stopped', { run, step: 1 }, 'g')).rejects.toThrow(refused);
      await expect(insert('approval_requested', { changeset, round: 1 }, 'h')).rejects.toThrow(refused);
      await expect(insert('approval_requested', { changeset, step: 1 }, 'i')).rejects.toThrow(refused);
      // Kinds stay a closed list.
      await expect(insert('run_cancelled', { run }, 'j')).rejects.toThrow(/notification_outbox_kind_check/);

      // A run is told once per kind and target, and only an existing run is told.
      await expect(insert('run_stopped', { run })).rejects.toThrow(/notification_outbox_run_key/);
      await expect(insert('run_stopped', { run: randomUUID() }, 'k')).rejects.toThrow(/process_run_id_fk/);
    });
  });
});
