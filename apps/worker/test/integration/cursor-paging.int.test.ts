// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * A read that pages by cursor (ADR 0099), end to end: an operation mapped to HTTP with
 * `response.next_cursor`, read by the production reader and adapter from a fake upstream, walked by
 * a process run on a real Temporal test server and PostgreSQL (PRC-5), by the guard of its write
 * step (PRC-15) and by a report (RPT-4).
 */
import { randomUUID } from 'node:crypto';
import { createOpenApiAdapter } from '@mandate/adapters';
import type { LoadedConfiguration } from '@mandate/config';
import type { ProcessStep } from '@mandate/core';
import { PostgresRateCounter } from '@mandate/db';
import { ScriptedWriter, startCursorUpstream, type CursorUpstream } from '@mandate/testing';
import { createUpstreamReader, runReport } from '@mandate/upstream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startInfrastructure, startTestWorker, type Infra, type TestWorker } from '../support/harness.js';
import { MemoryVault } from '../support/magento.js';
import { processConfiguration, processReader, RELEASE_GROUP, RENAME, startRun, starterStart, stepChangeSet, stepsOf, STARTER, TRACKER_CREDENTIAL, WALK_REPORT } from '../support/processes.js';

let infra: Infra;
let tracker: CursorUpstream;
let configuration: LoadedConfiguration;
let writer: ScriptedWriter;
let worker: TestWorker;
let readerFor: (current: LoadedConfiguration, correlationId: string) => ReturnType<typeof createUpstreamReader>;

/** Three pages; the second is empty and still has one after it, as a filtered page is. */
const OPEN = [[{ id: 'sku-1', title: 'one' }, { id: 'sku-2', title: 'two' }], [], [{ id: 'sku-3', title: 'three' }]];

beforeAll(async () => {
  infra = await startInfrastructure();
});

afterAll(async () => {
  await infra.close();
});

beforeEach(async () => {
  tracker = await startCursorUpstream({ open: OPEN });
  configuration = await processConfiguration(tracker.url);
  const vault = new MemoryVault();
  await vault.put({ ref: TRACKER_CREDENTIAL, scheme: 'bearer', secret: { token: 'cursor-test-only-token' }, actor: 'test' });
  const adapter = createOpenApiAdapter();
  const catalog = processReader(0);
  readerFor = (current, correlationId) => {
    const upstream = createUpstreamReader({ configuration: current, vault, adapter, correlationId });
    // The catalog of the write step is not what is tested here.
    return { read: (operationId, args) => (operationId === 'issues.walk' ? upstream : catalog).read(operationId, args) };
  };
  writer = new ScriptedWriter();
  worker = await startTestWorker(infra, { configuration, readerFor, writer });
});

afterEach(async () => {
  await worker.stop();
  await tracker.close();
});

const walk = (id: string, state: string): ProcessStep => ({ id, call: 'issues.walk', args: { state, fields: ['id'] }, require: [], submit: 'manual' });
/** Renames what `found` read, only while `closed` finds nothing. */
const GUARDED: ProcessStep = { ...RENAME, require: [{ code: 'issues_still_open', require: [{ equals: [{ from: 'closed', count: true }, { value: 0 }] }] }] };
const STEPS = [walk('found', 'open'), walk('closed', 'closed'), GUARDED];
const askedFor = (state: string) => tracker.asked().filter((q) => q.state === state);

describe('PRC-5 a process over a read that pages by cursor', () => {
  it('PRC-5 PRC-15 the step reads every page, its guard reads the list again, and the write has every record', async () => {
    const { runId, handle } = await startRun(worker, configuration, STEPS);
    const prepared = await stepChangeSet(infra, runId, 2, 'prepared');
    expect(prepared.args).toMatchObject({ skus: ['sku-1', 'sku-2', 'sku-3'] });
    expect((await stepsOf(worker, runId))[0]).toMatchObject({ status: 'read_done', result: { kind: 'list', items: [{ id: 'sku-1' }, { id: 'sku-2' }, { id: 'sku-3' }] } });
    // The first page without a cursor, then two different ones, each with the declared page size.
    expect(askedFor('open').map((q) => [q.cursor === null, q.limit])).toEqual([[true, '2'], [false, '2'], [false, '2']]);
    expect(new Set(askedFor('open').map((q) => q.cursor)).size).toBe(3);

    expect((await worker.executor.start(starterStart(prepared))).ok).toBe(true);
    await expect(handle.result()).resolves.toEqual({ status: 'completed' });
    expect(askedFor('closed')).toHaveLength(2);
    expect((await infra.repository.get(prepared.id))?.stats.written).toBe(3);
  });

  it('PRC-15 a record that appears behind an empty first page ends the change-set without a write', async () => {
    const { runId, handle } = await startRun(worker, configuration, STEPS);
    const prepared = await stepChangeSet(infra, runId, 2, 'prepared');
    tracker.setPages('closed', [[], [{ id: 'late' }]]);
    expect((await worker.executor.start(starterStart(prepared))).ok).toBe(true);
    await expect(handle.result()).resolves.toEqual({ status: 'stopped', stopCode: 'requirement_failed' });
    expect(await stepChangeSet(infra, runId, 2, 'failed')).toMatchObject({ errorCode: 'requirement_failed', stats: { written: 0 } });
    expect(writer.calls).toBe(0);
  });

  it('PRC-5 five empty pages in a row stop the run read_failed', async () => {
    tracker.setPages('open', [[], [], [], [], [], [{ id: 'sku-1' }]]);
    const { runId, handle } = await startRun(worker, configuration, STEPS);
    await expect(handle.result()).resolves.toEqual({ status: 'stopped', stopCode: 'read_failed' });
    expect((await stepsOf(worker, runId))[0]).toMatchObject({ status: 'stopped', code: 'paging_ignored' });
    expect(askedFor('open')).toHaveLength(5);
  });
});

describe('RPT-4 a report over a read that pages by cursor', () => {
  it('RPT-4 the source is read to the page without a cursor, and the report is complete', async () => {
    const definition = configuration.reports.get(WALK_REPORT);
    if (definition === undefined) throw new Error('the report did not load');
    const outcome = await runReport(
      { audit: infra.audit, rateCounter: new PostgresRateCounter(infra.database.db), readerFor, newId: randomUUID, now: () => new Date() },
      { definition, caller: { subject: STARTER, groups: [RELEASE_GROUP] }, input: { state: 'open' }, correlationId: `corr-${randomUUID()}`, configuration },
    );
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        complete: true,
        blocks: [
          { kind: 'stat', value: 3, complete: true },
          { kind: 'table', rows: [['sku-1'], ['sku-2'], ['sku-3']], total: 3, complete: true },
        ],
      },
    });
    expect(askedFor('open')).toHaveLength(3);
  });
});
