// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import pg from 'pg';
import { describe, expect, inject, it } from 'vitest';
import { startPostgres } from '@mandate/testing';

/** The rows of one query on a connection that is closed again. */
async function query(url: string, text: string, values: readonly unknown[] = []): Promise<Record<string, unknown>[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<Record<string, unknown>>(text, [...values])).rows;
  } finally {
    await client.end();
  }
}

const nameOf = (url: string): string => new URL(url).pathname.slice(1);

describe('NFR-15 one PostgreSQL server for the files of a test run', () => {
  it('creates the databases of every handle, empty, on the server the run provides', async () => {
    const adminUrl = inject('mandatePostgresAdminUrl');
    expect(adminUrl).toBeDefined();
    const first = await startPostgres();
    const second = await startPostgres();
    try {
      const urls = [await first.createDatabase(), await second.createDatabase()];
      expect(new Set(urls.map(nameOf)).size).toBe(2);
      for (const url of urls) {
        expect(new URL(url).host).toBe(new URL(adminUrl ?? '').host);
        expect(await query(url, "SELECT current_database() AS name, (SELECT count(*) FROM pg_tables WHERE schemaname = 'public')::int AS tables")).toEqual([{ name: nameOf(url), tables: 0 }]);
      }
      expect(await query(urls[0] ?? '', 'SHOW max_connections')).toEqual([{ max_connections: '400' }]);
      // Nothing on it outlives the run, and waiting for the disk made each DROP DATABASE take seconds.
      for (const setting of ['fsync', 'full_page_writes', 'synchronous_commit']) {
        expect(await query(urls[0] ?? '', `SHOW ${setting}`)).toEqual([{ [setting]: 'off' }]);
      }
    } finally {
      await first.stop();
      await second.stop();
    }
  });

  it('stop() drops the databases of its handle, with their open connections, and no others', async () => {
    const adminUrl = inject('mandatePostgresAdminUrl') ?? '';
    const stopped = await startPostgres();
    const kept = await startPostgres();
    let open: pg.Client | undefined;
    try {
      const dropped = [await stopped.createDatabase(), await stopped.createDatabase()];
      const survivor = await kept.createDatabase();
      open = new pg.Client({ connectionString: dropped[0] });
      open.on('error', () => undefined);
      await open.connect();

      await stopped.stop();

      const present = await query(adminUrl, 'SELECT datname FROM pg_database WHERE datname = ANY($1)', [[...dropped, survivor].map(nameOf)]);
      expect(present).toEqual([{ datname: nameOf(survivor) }]);
    } finally {
      await open?.end().catch(() => undefined);
      await kept.stop();
    }
  });
});
