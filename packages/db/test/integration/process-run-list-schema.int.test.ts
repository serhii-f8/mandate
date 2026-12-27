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

/** The migrations as they were before 0022, in a directory of their own. */
function migrationsThrough0021(): string {
  const source = fileURLToPath(new URL('../../migrations', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'mandate-migrations-'));
  cpSync(source, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 21);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

/** The insert of a 1.5.0 instance: it names every column it knows and not `starter_subject`. */
const INSERT = `INSERT INTO process_run (id, process_id, definition, starter, input, config_hash, correlation_id, status, cancel_requested, created_at, progressed_at)
  VALUES ($1, 'release.close', '{}'::jsonb, $2::jsonb, '{}'::jsonb, 'cfg', 'corr', 'running', false, now(), now())`;

describe('PRC-13 NFR-5 migration 0022: who started a run, for the list', () => {
  it('PRC-13 NFR-5 migration 0022 applies on a database at 0021 that holds runs, and each has its starter; a row an older instance inserts afterwards has it too', async () => {
    const url = await postgres.createDatabase();
    const folder = migrationsThrough0021();
    const before = randomUUID();
    const after = randomUUID();
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await migrate(drizzle(client), { migrationsFolder: folder });
      await client.query(INSERT, [before, JSON.stringify({ subject: 'alice-id', groups: ['content'] })]);
      expect((await runMigrations(url)).applied).toBeGreaterThanOrEqual(1);
      await client.query(INSERT, [after, JSON.stringify({ subject: 'service-account-ci', groups: [] })]);
      const rows = await client.query('SELECT id, starter_subject FROM process_run WHERE id = ANY($1) ORDER BY starter_subject', [[before, after]]);
      expect(rows.rows).toEqual([
        { id: before, starter_subject: 'alice-id' },
        { id: after, starter_subject: 'service-account-ci' },
      ]);
      // Generated: nobody can write a starter that differs from the one stored.
      await expect(client.query(`UPDATE process_run SET starter_subject = 'mallory' WHERE id = $1`, [before])).rejects.toThrow(/can only be updated to DEFAULT/);
    } finally {
      await client.end();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('PRC-13 the list is served by indexes on the starter with the time, and on the time', async () => {
    const url = await postgres.createDatabase();
    await runMigrations(url);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const rows = await client.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'process_run' ORDER BY indexname`);
      expect(rows.rows.map((r: { indexname: string }) => r.indexname)).toEqual(expect.arrayContaining(['process_run_created_idx', 'process_run_starter_created_idx']));
    } finally {
      await client.end();
    }
  });
});
