// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, inject, it } from 'vitest';

const run = promisify(execFile);
const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url));

/** What a script like `scripts/record-history.ts` does, in a process that is not a Vitest worker. */
const SCRIPT = `
  import { startPostgres } from '@mandate/testing';
  import { createDb } from '@mandate/db';
  const postgres = await startPostgres();
  try {
    const url = await postgres.createDatabase();
    const database = createDb(url, { onError: () => undefined });
    const { rows } = await database.pool.query('SELECT current_database() AS name');
    await database.close();
    process.stdout.write(JSON.stringify({ url, name: rows[0].name }));
  } finally {
    await postgres.stop();
  }
`;

describe('NFR-15 PostgreSQL for a script outside Vitest', () => {
  // The child inherits VITEST=true from this run: being started by a test does not make it a worker.
  it('starts a server of its own, with a database that answers', async () => {
    const { stdout } = await run(process.execPath, ['--import', 'tsx', '--conditions=@mandate/source', '--input-type=module', '--eval', SCRIPT], { cwd: PACKAGE_DIR });
    const { url, name } = JSON.parse(stdout) as { url: string; name: string };
    expect(new URL(url).pathname).toBe(`/${name}`);
    expect(new URL(url).host).not.toBe(new URL(inject('mandatePostgresAdminUrl') ?? '').host);
  });
});
