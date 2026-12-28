// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Real PostgreSQL for integration and e2e tests (NFR-15): a fresh database per test that asks
 * for one, on the server of the test run (`postgres-global-setup.ts`). Without a provided
 * server, or outside Vitest (`scripts/record-history.ts` of the worker), a container of its
 * own. No mocked database.
 */
import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { inject } from 'vitest';
import { POSTGRES_IMAGE } from './postgres-global-setup.js';

export { POSTGRES_IMAGE };

export interface StartedPostgres {
  /** Creates an empty database and returns its connection URL. */
  createDatabase(): Promise<string>;
  stop(): Promise<void>;
}

export async function startPostgres(): Promise<StartedPostgres> {
  const adminUrl = isVitestWorker() ? inject('mandatePostgresAdminUrl') : undefined;
  return adminUrl === undefined ? startOwnServer() : onProvidedServer(adminUrl);
}

/**
 * `inject` throws outside a Vitest worker. This is the global it reads (vitest 5.1.1); the
 * `VITEST` variable will not do, because processes a test starts inherit it. If a later Vitest
 * renames the global, the test of the provided server fails.
 */
const isVitestWorker = (): boolean => '__vitest_worker__' in globalThis;

const newDatabaseName = (): string => `t_${randomUUID().replaceAll('-', '')}`;

function databaseUrl(adminUrl: string, name: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/** A handle on the shared server: `stop()` drops the databases this handle created. */
function onProvidedServer(adminUrl: string): StartedPostgres {
  const created: string[] = [];
  async function administer(statements: readonly string[]): Promise<void> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      for (const statement of statements) await client.query(statement);
    } finally {
      await client.end();
    }
  }
  return {
    async createDatabase() {
      const name = newDatabaseName();
      await administer([`CREATE DATABASE ${name}`]);
      created.push(name);
      return databaseUrl(adminUrl, name);
    },
    async stop() {
      const names = created.splice(0);
      // FORCE ends the connections a test left open, as stopping its own container did.
      if (names.length > 0) await administer(names.map((name) => `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}

async function startOwnServer(): Promise<StartedPostgres> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  const adminUrl = container.getConnectionUri();
  return {
    async createDatabase() {
      const name = newDatabaseName();
      await container.exec(['psql', '-U', container.getUsername(), '-d', container.getDatabase(), '-c', `CREATE DATABASE ${name}`]);
      return databaseUrl(adminUrl, name);
    },
    async stop() {
      await container.stop();
    },
  };
}
