// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { InMemoryProcessRunRepository, contractRun, runEvent } from '@mandate/testing';
import type { ProcessRun, RunVisibility } from '@mandate/core';
import { decodeRunCursor, encodeRunCursor, listRuns, parseRunListQuery } from './run-list.js';

const LIMITS = { max: 100, fallback: 50 };
const ID = '0b6f6f0e-8a52-4f0a-9d0e-0d2b7a2f6a11';

describe('PRC-13 UI-11 the list of process runs', () => {
  it('PRC-13 a cursor names the last run of a page and reads back as written', () => {
    const at = new Date('2026-03-01T10:00:00.123Z');
    const cursor = encodeRunCursor({ createdAt: at, id: ID });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeRunCursor(cursor)).toEqual({ createdAt: at, id: ID });
  });

  it('PRC-13 a cursor that is malformed is refused, never handed to the database', () => {
    const enc = (text: string): string => Buffer.from(text).toString('base64url');
    for (const bad of ['', 'x', '%%%', enc('2026-03-01T10:00:00.123Z'), enc(`2026-03-01T10:00:00.123Z|not-a-uuid`), enc(`yesterday|${ID}`), enc(`2026-03-01T10:00:00.123Z|${ID}|more`), enc(`2026-03-01T10:00:00.123Z|${ID}\n`), 'A'.repeat(201)]) {
      expect(decodeRunCursor(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('PRC-13 a cursor that names a time before any run could exist is refused: PostgreSQL has no year 0000 and would answer an error', () => {
    const cursor = (instant: string): string => Buffer.from(`${instant}|${ID}`, 'utf8').toString('base64url');
    expect(decodeRunCursor(cursor('0000-01-01T00:00:00.000Z'))).toBeUndefined();
    expect(decodeRunCursor(cursor('1969-12-31T23:59:59.999Z'))).toBeUndefined();
    expect(decodeRunCursor(cursor('1970-01-01T00:00:00.000Z'))).toEqual({ createdAt: new Date(0), id: ID });
    expect(parseRunListQuery({ cursor: cursor('0000-01-01T00:00:00.000Z') }, LIMITS)).toEqual({ ok: false });
  });

  it('PRC-13 a query takes a status, a process, a cursor and a limit; without a limit the default applies', () => {
    expect(parseRunListQuery({}, LIMITS)).toEqual({ ok: true, query: { limit: 50 } });
    const cursor = encodeRunCursor({ createdAt: new Date('2026-03-01T10:00:00Z'), id: ID });
    expect(parseRunListQuery({ status: 'stopped', process: 'triage.defer', cursor, limit: '100' }, LIMITS)).toEqual({
      ok: true,
      query: { status: 'stopped', processId: 'triage.defer', before: { createdAt: new Date('2026-03-01T10:00:00Z'), id: ID }, limit: 100 },
    });
  });

  it('PRC-13 a malformed value of a query is refused as a whole: a 400 for the caller, never a 500 from the database', () => {
    const bad: Record<string, unknown>[] = [
      { status: 'expired' },
      { status: ['running', 'stopped'] },
      { process: 'Triage Defer' },
      { process: 'a'.repeat(129) },
      { process: 'triage.defer\u0000' },
      { cursor: 'x' },
      { limit: '0' },
      { limit: '101' },
      { limit: '1e1' },
      { limit: ' 5' },
      { limit: 'ten' },
      { limit: ['5'] },
    ];
    for (const query of bad) expect(parseRunListQuery(query, LIMITS), JSON.stringify(query)).toEqual({ ok: false });
  });

  async function three(): Promise<{ repository: InMemoryProcessRunRepository; runs: ProcessRun[] }> {
    const repository = new InMemoryProcessRunRepository();
    const runs: ProcessRun[] = [];
    for (const [minutes, subject, trigger] of [[30, 'alice', undefined], [20, 'service-account-ci', 'nightly'], [10, 'alice', undefined]] as const) {
      const run: ProcessRun = { ...contractRun(), starter: { subject, groups: [] }, createdAt: new Date(Date.UTC(2026, 2, 1, 12, 0) - minutes * 60_000), progressedAt: new Date(Date.UTC(2026, 2, 1, 12, 0)), ...(trigger === undefined ? {} : { trigger }) };
      await repository.create(run, runEvent(run, 'process.started'));
      runs.push(run);
    }
    return { repository, runs };
  }
  const alice: RunVisibility = { subject: 'alice', triggerProcessIds: ['release.close'], all: false };

  it('PRC-13 a row holds identifiers, the title, the status and times, whether the run is the caller\'s, and nothing of its input', async () => {
    const { repository, runs } = await three();
    const page = await listRuns(repository, alice, { limit: 50 }, { starter: false });
    expect(page).toEqual({
      runs: [
        { id: runs[2]?.id, processId: 'release.close', title: 'Close a release', status: 'running', startedAt: '2026-03-01T11:50:00.000Z', progressedAt: '2026-03-01T12:00:00.000Z', mine: true },
        { id: runs[1]?.id, processId: 'release.close', title: 'Close a release', status: 'running', startedAt: '2026-03-01T11:40:00.000Z', progressedAt: '2026-03-01T12:00:00.000Z', trigger: 'nightly', mine: false },
        { id: runs[0]?.id, processId: 'release.close', title: 'Close a release', status: 'running', startedAt: '2026-03-01T11:30:00.000Z', progressedAt: '2026-03-01T12:00:00.000Z', mine: true },
      ],
    });
    expect(JSON.stringify(page)).not.toContain('milestone');
  });

  it('UI-11 the starter is in a row only for a viewer of the audit log', async () => {
    const { repository } = await three();
    const page = await listRuns(repository, { ...alice, all: true }, { limit: 50 }, { starter: true });
    expect(page.runs.map((row) => row.starter)).toEqual(['alice', 'service-account-ci', 'alice']);
  });

  it('PRC-13 a page that is full names where the next one starts, and the last page does not', async () => {
    const { repository, runs } = await three();
    const first = await listRuns(repository, alice, { limit: 2 }, { starter: false });
    expect(first.runs.map((row) => row.id)).toEqual([runs[2]?.id, runs[1]?.id]);
    const before = decodeRunCursor(first.nextCursor ?? '');
    if (before === undefined) throw new Error('the first page names no next page');
    const second = await listRuns(repository, alice, { limit: 2, before }, { starter: false });
    expect(second.runs.map((row) => row.id)).toEqual([runs[0]?.id]);
    expect(second.nextCursor).toBeUndefined();
  });
});
