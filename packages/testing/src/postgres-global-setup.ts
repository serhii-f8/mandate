// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Vitest `globalSetup` of the integration and e2e projects (`vitest.shared.ts`): one PostgreSQL
 * server for all files of a test run (NFR-15). A container per file made a loaded machine start
 * dozens at once, and their start timed out.
 *
 * As read in vitest 5.1.1:
 * - `globalSetup` runs in the main process, once per project that has test files to run, and may
 *   return its teardown. Importing 'vitest' there fails, so this module imports only types of it.
 * - `project.provide(key, value)` hands a serialisable value to the project's workers, which read
 *   it with `inject(key)` from 'vitest'; the keys are typed by augmenting `ProvidedContext`.
 * - A project with `extends: true` does not inherit the root's `globalSetup`, but it keeps its
 *   own, so it is declared on the `integration` and `e2e` projects themselves.
 */
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

export const POSTGRES_IMAGE = 'postgres:17';

/**
 * Every file has its own pools against the one server, so the default of 100 connections is too
 * few. The server is thrown away with the run, so nothing waits for the disk: `DROP DATABASE`
 * forces a checkpoint, and with fsync one drop took seconds, which timed out the hooks that drop.
 */
const SERVER_SETTINGS = ['max_connections=400', 'fsync=off', 'full_page_writes=off', 'synchronous_commit=off'];

declare module 'vitest' {
  interface ProvidedContext {
    /** Administrative connection URL of the run's PostgreSQL server; undefined without this setup. */
    mandatePostgresAdminUrl: string | undefined;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE).withCommand(['postgres', ...SERVER_SETTINGS.flatMap((setting) => ['-c', setting])]).start();
  project.provide('mandatePostgresAdminUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
