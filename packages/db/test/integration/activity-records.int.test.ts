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
import { ACTIVITY_FIELDS } from '@mandate/core';
import { startPostgres, type StartedPostgres } from '@mandate/testing';
import { createActivityRecords } from '../../src/activity-records.js';
import { createDb, type Database } from '../../src/client.js';
import { runMigrations } from '../../src/migrate.js';

let postgres: StartedPostgres;
let database: Database;

beforeAll(async () => {
  postgres = await startPostgres();
  const url = await postgres.createDatabase();
  await runMigrations(url);
  // A day and a week are those of UTC, whatever the time zone of the database.
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`ALTER DATABASE "${new URL(url).pathname.slice(1)}" SET timezone TO 'Pacific/Auckland'`);
  await admin.end();
  database = createDb(url, { onError: () => undefined });
});

afterAll(async () => {
  await database.close();
  await postgres.stop();
});

const MARKER = 'zz-item-value-marker';
const window = (from: string, to: string) => ({ from: new Date(from), to: new Date(to) });
const sorted = (values: readonly string[]) => [...values].sort();

interface Seed {
  readonly id?: string;
  readonly at: string;
  readonly status?: string;
  readonly round?: number;
  readonly submittedAt?: string;
  readonly steps?: readonly string[];
  readonly stats?: Record<string, unknown>;
  readonly run?: string;
  readonly operation?: string;
  readonly executionStartedAt?: string;
  readonly errorCode?: string;
}

async function changeSet(seed: Seed): Promise<string> {
  const id = seed.id ?? randomUUID();
  const submission = seed.submittedAt === undefined ? null : JSON.stringify({ actor: 'alice', groups: ['content'], correlationId: 'corr', at: seed.submittedAt, role: 'editor', rule: 'role:editor' });
  const plan = seed.steps === undefined ? null : JSON.stringify({ reason: 'default', steps: seed.steps, widget: false, included: 5 });
  await database.pool.query(
    `INSERT INTO change_set (id, operation, connection, requester, client_id, args, hash, action, status, stats, error_code, config_hash, correlation_id, created_at, expires_at,
       approval_round, submission, approval_plan, process_run_id, process_step, execution_started_at)
     VALUES ($1, $2, 'tracker', 'alice', 'chat', $3::jsonb, 'h', 'update', $4, $5::jsonb, $6, 'cfg', 'corr', $7::timestamptz, $7::timestamptz + interval '1 day',
       $8, $9::jsonb, $10::jsonb, $11, $12, $13::timestamptz)`,
    [
      id,
      seed.operation ?? 'issues.set_labels',
      JSON.stringify({ title: MARKER }),
      seed.status ?? 'completed',
      JSON.stringify(seed.stats ?? { total: 5, included: 5, excluded: {}, written: 4, failed: 1, skipped: 0 }),
      seed.errorCode ?? null,
      seed.at,
      seed.round ?? 0,
      submission,
      plan,
      seed.run ?? null,
      seed.run === undefined ? null : 0,
      seed.executionStartedAt ?? null,
    ],
  );
  return id;
}

async function decision(changesetId: string, round: number, step: number, kind: 'approved' | 'rejected' | 'returned', ts: string, role = 'lead'): Promise<string> {
  const id = randomUUID();
  await database.pool.query(
    `INSERT INTO approval (id, changeset_id, round, step, role, approver, approver_name, decision, comment, hash, item_count, channel, correlation_id, ts)
     VALUES ($1, $2, $3, $4, $5, 'bob-id', 'Bob Example', $6, $7, 'h', 5, 'page', 'corr', $8::timestamptz)`,
    [id, changesetId, round, step, role, kind, `a comment ${MARKER}`, ts],
  );
  return id;
}

async function run(): Promise<string> {
  const id = randomUUID();
  await database.pool.query(
    `INSERT INTO process_run (id, process_id, definition, starter, input, config_hash, correlation_id, status, cancel_requested, created_at, progressed_at)
     VALUES ($1, 'release.close', '{}'::jsonb, '{"subject":"alice","groups":[]}'::jsonb, '{}'::jsonb, 'cfg', 'corr', 'running', false, now(), now())`,
    [id],
  );
  return id;
}

const reader = (pageSize?: number) => createActivityRecords(database, pageSize === undefined ? {} : { pageSize });
const one = async (id: string, w: { from: Date; to: Date }) => {
  const read = await reader().read('changesets', w, 1000);
  const found = read.items.find((item) => item.id === id);
  if (found === undefined) throw new Error('the change-set was not read');
  return found;
};

describe('RPT-7 reading change-sets of a window', () => {
  it('RPT-7 from is inclusive and to exclusive, to the microsecond; records come by time', async () => {
    const before = await changeSet({ at: '2026-02-28T23:59:59.999999Z' });
    const first = await changeSet({ at: '2026-03-01T00:00:00Z' });
    const last = await changeSet({ at: '2026-03-31T23:59:59.999999Z' });
    const after = await changeSet({ at: '2026-04-01T00:00:00Z' });
    const read = await reader().read('changesets', window('2026-03-01', '2026-04-01'), 100);
    expect(read.items.map((item) => item.id)).toEqual([first, last]);
    expect(read.complete).toBe(true);
    expect([before, after]).not.toContain(read.items[0]?.id);
  });

  it('RPT-7 SEC-3 a record has the fields of the closed list and no other: no argument and no item value', async () => {
    const id = await changeSet({ at: '2026-05-04T10:00:00Z', executionStartedAt: '2026-05-04T10:05:00Z' });
    const record = await one(id, window('2026-05-04', '2026-05-05'));
    expect(sorted(Object.keys(record))).toEqual(sorted(ACTIVITY_FIELDS.changesets));
    expect(record).toEqual({
      id,
      operation: 'issues.set_labels',
      connection: 'tracker',
      requester: 'alice',
      client_id: 'chat',
      action: 'update',
      status: 'completed',
      error_code: null,
      items: 5,
      items_written: 4,
      items_failed: 1,
      process: null,
      created_at: '2026-05-04T10:00:00.000Z',
      created_day: '2026-05-04',
      created_week: '2026-W19',
      submitted_at: null,
      decided_at: null,
      approval_seconds: null,
      execution_started_at: '2026-05-04T10:05:00.000Z',
      rolled_back: false,
    });
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  it('RPT-7 a day and a week are those of UTC and of the ISO calendar: the first of January 2027 is in week 53 of 2026', async () => {
    const id = await changeSet({ at: '2027-01-01T00:30:00Z' });
    expect(await one(id, window('2027-01-01', '2027-01-02'))).toMatchObject({ created_day: '2027-01-01', created_week: '2026-W53' });
    const late = await changeSet({ at: '2027-01-03T23:30:00Z' });
    expect(await one(late, window('2027-01-03', '2027-01-04'))).toMatchObject({ created_day: '2027-01-03', created_week: '2026-W53' });
  });

  it('RPT-7 a change-set that was only begun has no counts, one of a run names its process, and one rolled back says so', async () => {
    const begun = await changeSet({ at: '2026-06-01T08:00:00Z', status: 'preparing', stats: {} });
    const runId = await run();
    const step = await changeSet({ at: '2026-06-01T09:00:00Z', run: runId, status: 'rolled_back', errorCode: 'upstream_failed' });
    const w = window('2026-06-01', '2026-06-02');
    expect(await one(begun, w)).toMatchObject({ items: null, items_written: null, items_failed: null, process: null, rolled_back: false });
    expect(await one(step, w)).toMatchObject({ process: 'release.close', rolled_back: true, status: 'rolled_back', error_code: 'upstream_failed' });
  });

  it('RPT-7 time to approval is from the submission to the decision that ended the round, and absent while the round is open', async () => {
    const w = window('2026-07-01', '2026-07-02');
    const both = await changeSet({ at: '2026-07-01T09:00:00Z', round: 1, submittedAt: '2026-07-01T10:00:00.000Z', steps: ['lead', 'owner'], status: 'approved' });
    await decision(both, 1, 0, 'approved', '2026-07-01T10:01:00Z');
    await decision(both, 1, 1, 'approved', '2026-07-01T10:02:30Z', 'owner');
    expect(await one(both, w)).toMatchObject({ submitted_at: '2026-07-01T10:00:00.000Z', decided_at: '2026-07-01T10:02:30.000Z', approval_seconds: 150 });

    const open = await changeSet({ at: '2026-07-01T09:10:00Z', round: 1, submittedAt: '2026-07-01T10:00:00.000Z', steps: ['lead', 'owner'], status: 'pending_approval' });
    await decision(open, 1, 0, 'approved', '2026-07-01T10:01:00Z');
    expect(await one(open, w)).toMatchObject({ submitted_at: '2026-07-01T10:00:00.000Z', decided_at: null, approval_seconds: null });

    // An open round that ran out is not a decision either.
    const expired = await changeSet({ at: '2026-07-01T09:15:00Z', round: 1, submittedAt: '2026-07-01T10:00:00.000Z', steps: ['lead', 'owner'], status: 'expired' });
    await decision(expired, 1, 0, 'approved', '2026-07-01T10:01:00Z');
    expect(await one(expired, w)).toMatchObject({ decided_at: null, approval_seconds: null });

    const rejected = await changeSet({ at: '2026-07-01T09:20:00Z', round: 1, submittedAt: '2026-07-01T10:00:00.000Z', steps: ['lead', 'owner'], status: 'rejected' });
    await decision(rejected, 1, 0, 'rejected', '2026-07-01T10:00:20.500Z');
    expect(await one(rejected, w)).toMatchObject({ decided_at: '2026-07-01T10:00:20.500Z', approval_seconds: 20.5 });

    const never = await changeSet({ at: '2026-07-01T09:30:00Z', status: 'completed' });
    expect(await one(never, w)).toMatchObject({ submitted_at: null, decided_at: null, approval_seconds: null });
  });

  it('RPT-7 a change-set returned and submitted again follows its last round', async () => {
    const w = window('2026-08-01', '2026-08-02');
    const again = await changeSet({ at: '2026-08-01T09:00:00Z', round: 2, submittedAt: '2026-08-01T12:00:00.000Z', steps: ['lead'], status: 'approved' });
    await decision(again, 1, 0, 'returned', '2026-08-01T10:30:00Z');
    await decision(again, 2, 0, 'approved', '2026-08-01T12:00:45Z');
    expect(await one(again, w)).toMatchObject({ submitted_at: '2026-08-01T12:00:00.000Z', decided_at: '2026-08-01T12:00:45.000Z', approval_seconds: 45 });

    // Submitted again and not yet decided: the first round's decision is not this round's.
    const waiting = await changeSet({ at: '2026-08-01T09:10:00Z', round: 2, submittedAt: '2026-08-01T12:00:00.000Z', steps: ['lead'], status: 'pending_approval' });
    await decision(waiting, 1, 0, 'returned', '2026-08-01T10:30:00Z');
    expect(await one(waiting, w)).toMatchObject({ submitted_at: '2026-08-01T12:00:00.000Z', decided_at: null, approval_seconds: null });

    // Returned and left there: the round ended with the return.
    const returned = await changeSet({ at: '2026-08-01T09:20:00Z', round: 1, submittedAt: '2026-08-01T10:00:00.000Z', steps: ['lead', 'owner'], status: 'prepared' });
    await decision(returned, 1, 0, 'returned', '2026-08-01T10:10:00Z');
    expect(await one(returned, w)).toMatchObject({ decided_at: '2026-08-01T10:10:00.000Z', approval_seconds: 600 });
  });

  it('RPT-7 a decision made before the submission is not the decision of that submission: no time, never a negative one', async () => {
    const w = window('2026-08-03', '2026-08-04');
    // Returned, then started without approval after the policy changed (POL-6): the submission is new, the round is not.
    const started = await changeSet({ at: '2026-08-03T09:00:00Z', round: 1, submittedAt: '2026-08-03T11:00:00.000Z', steps: ['lead'], status: 'completed' });
    await decision(started, 1, 0, 'returned', '2026-08-03T10:00:00Z');
    expect(await one(started, w)).toMatchObject({ submitted_at: '2026-08-03T11:00:00.000Z', decided_at: null, approval_seconds: null });
  });

  it('RPT-7 RPT-4 the cap keeps the first records by time and says there are more; pages lose and repeat nothing, even at one instant', async () => {
    const ids = [randomUUID(), randomUUID()].sort();
    const order = [
      await changeSet({ id: ids[0] ?? '', at: '2026-09-01T10:00:00.000000Z' }),
      await changeSet({ id: ids[1] ?? '', at: '2026-09-01T10:00:00.000000Z' }),
      await changeSet({ at: '2026-09-01T10:00:00.000001Z' }),
      await changeSet({ at: '2026-09-01T10:00:00.000002Z' }),
      await changeSet({ at: '2026-09-01T10:00:00.001Z' }),
    ];
    const w = window('2026-09-01', '2026-09-02');
    for (const pageSize of [1, 2, 3, 100]) {
      const all = await reader(pageSize).read('changesets', w, 10);
      expect([all.items.map((item) => item.id), all.complete], `page size ${String(pageSize)}`).toEqual([order, true]);
      const exact = await reader(pageSize).read('changesets', w, 5);
      expect([exact.items.length, exact.complete]).toEqual([5, true]);
      const cut = await reader(pageSize).read('changesets', w, 3);
      expect([cut.items.map((item) => item.id), cut.complete]).toEqual([order.slice(0, 3), false]);
    }
  });
});

describe('RPT-7 reading approval decisions of a window', () => {
  it('RPT-7 SEC-3 a decision has the fields of the closed list, the operation of its change-set, and no comment', async () => {
    const id = await changeSet({ at: '2026-10-01T09:00:00Z', round: 1, submittedAt: '2026-10-01T10:00:00.000Z', steps: ['lead', 'owner'], status: 'rejected', operation: 'issues.comment' });
    await decision(id, 1, 0, 'approved', '2026-10-05T10:01:00Z');
    await decision(id, 1, 1, 'rejected', '2026-10-05T10:02:00Z', 'owner');
    await decision(id, 1, 2, 'approved', '2026-10-06T00:00:00Z');
    const read = await reader().read('approvals', window('2026-10-05', '2026-10-06'), 100);
    expect(read.complete).toBe(true);
    expect(read.items).toEqual([
      { changeset_id: id, operation: 'issues.comment', round: 1, step: 0, role: 'lead', approver: 'bob-id', decision: 'approved', channel: 'page', items: 5, ts: '2026-10-05T10:01:00.000Z', day: '2026-10-05', week: '2026-W41' },
      { changeset_id: id, operation: 'issues.comment', round: 1, step: 1, role: 'owner', approver: 'bob-id', decision: 'rejected', channel: 'page', items: 5, ts: '2026-10-05T10:02:00.000Z', day: '2026-10-05', week: '2026-W41' },
    ]);
    expect(sorted(Object.keys(read.items[0] ?? {}))).toEqual(sorted(ACTIVITY_FIELDS.approvals));
    expect(JSON.stringify(read.items)).not.toContain(MARKER);
    expect(JSON.stringify(read.items)).not.toContain('Bob Example');
    const cut = await reader(1).read('approvals', window('2026-10-05', '2026-10-06'), 1);
    expect([cut.items.length, cut.complete]).toEqual([1, false]);
  });

  it('RPT-7 a limit that is no count of records is refused, not read as none', async () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      await expect(reader().read('changesets', window('2026-10-05', '2026-10-06'), limit)).rejects.toThrow(/limit/);
    }
  });
});

describe('RPT-7 NFR-5 migration 0024: the record by time', () => {
  it('RPT-7 NFR-5 migration 0024 applies on a database at 0023 that holds change-sets, and both tables have an index by time', async () => {
    const url = await postgres.createDatabase();
    const source = fileURLToPath(new URL('../../migrations', import.meta.url));
    const folder = mkdtempSync(join(tmpdir(), 'mandate-migrations-'));
    cpSync(source, folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((entry) => entry.idx <= 23);
    writeFileSync(journalPath, JSON.stringify(journal));
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await migrate(drizzle(client), { migrationsFolder: folder });
      await client.query(
        `INSERT INTO change_set (id, operation, connection, requester, args, hash, status, stats, config_hash, correlation_id, created_at, expires_at)
         VALUES ($1, 'op', 'conn', 'alice', '{}'::jsonb, 'h', 'completed', '{}'::jsonb, 'cfg', 'corr', now(), now() + interval '1 day')`,
        [randomUUID()],
      );
      expect((await runMigrations(url)).applied).toBeGreaterThanOrEqual(1);
      const rows = await client.query(`SELECT indexname FROM pg_indexes WHERE tablename IN ('change_set', 'approval') ORDER BY indexname`);
      expect(rows.rows.map((r: { indexname: string }) => r.indexname)).toEqual(expect.arrayContaining(['approval_ts_idx', 'change_set_created_at_idx']));
    } finally {
      await client.end();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
