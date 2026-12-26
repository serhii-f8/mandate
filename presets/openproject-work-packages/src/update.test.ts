// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';
import { recordedBody, replay, type ReplayExchange } from '../test/replay.ts';
import { updateFields } from './update.ts';

const WP = '/api/v3/work_packages';
const ARGS = { scope: '3', ids: ['41'], changes: { state: 'Closed' } };

const get = (path: string, status: number, body?: unknown): RecordedExchange => ({ request: { method: 'GET', path }, response: { status, ...(body === undefined ? {} : { body }) } });
const patch = (id: number, status: number, body?: unknown): RecordedExchange => ({ request: { method: 'PATCH', path: `${WP}/${String(id)}`, ...(body === undefined ? {} : { body }) }, response: { status, body: {} } });
const code = (method: string, path: string, c: 'timeout' | 'network' | 'busy' | 'invalid_response'): ReplayExchange => ({ request: { method, path }, response: { code: c } });

/** The recorded work package 41 (project 3, lock version as recorded, no target version) under another ID. */
async function workPackage(id: number, links: Record<string, unknown> = {}, lockVersion = 7): Promise<unknown> {
  const raw = await recordedBody('write/update-milestone-41-42', 'GET /api/v3/work_packages/41');
  return { ...raw, id, lockVersion, _links: { ...(raw._links as Record<string, unknown>), ...links } };
}
const statuses = (): Promise<unknown> => recordedBody('write/update-title-state-40', 'GET /api/v3/statuses');
const versions = (): Promise<unknown> => recordedBody('write/update-milestone-41-42', 'GET /api/v3/projects/3/versions');
const TWO = { targetVersions: [{ href: '/api/v3/versions/5', title: '1.0' }, { href: '/api/v3/versions/6', title: '1.1' }] };

describe('OPS-5 OPS-6 OpenProject field writer', () => {
  it('OPS-5 one PATCH holds exactly the record: lock version, subject, status link and version link', async () => {
    const r = replay([
      get(`${WP}/41`, 200, await workPackage(41)),
      get('/api/v3/statuses', 200, await statuses()),
      get('/api/v3/projects/3/versions', 200, await versions()),
      patch(41, 200, { lockVersion: 7, subject: 'New title', _links: { status: { href: '/api/v3/statuses/7' }, targetVersions: [{ href: '/api/v3/versions/6' }] } }),
    ]);
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', title: 'New title', state: 'In progress', milestone: '1.1' }], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('EXE-8 a rollback is built from the records, not from the arguments of the forward change', async () => {
    const r = replay([get(`${WP}/41`, 200, await workPackage(41)), get('/api/v3/statuses', 200, await statuses()), patch(41, 200, { lockVersion: 7, _links: { status: { href: '/api/v3/statuses/1' } } })], 'rollback');
    expect(await updateFields(r.ctx, [{ id: '41', scope: '3', state: 'New' }], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('OPS-6 a status or version name the installation or the project does not have fails the record, and nothing is written', async () => {
    const r = replay([
      get(`${WP}/41`, 200, await workPackage(41)),
      get('/api/v3/statuses', 200, await statuses()),
      get(`${WP}/42`, 200, await workPackage(42)),
      get('/api/v3/projects/3/versions', 200, await versions()),
      get(`${WP}/43`, 200, await workPackage(43)),
    ]);
    // Names are exact: `closed` is not `Closed`, and `1.00` is not `1.0`. The lists are read once.
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', state: 'closed' }, { id: 42, scope: '3', milestone: '1.00' }, { id: 43, scope: '3', state: 'Done', milestone: '1.0' }], ARGS)).toEqual(['failed', 'failed', 'failed']);
    expect(r.sent().filter((s) => s.startsWith('PATCH'))).toEqual([]);
    expect(r.pending()).toBe(0);
  });

  it('OPS-6 two versions of one name in the project fail the record: the name does not say which', async () => {
    const list = (await versions()) as { total: number; _embedded: { elements: unknown[] } };
    list._embedded.elements.push({ id: 9, name: '1.0', status: 'open', _links: { self: { href: '/api/v3/versions/9' } } });
    list.total += 1;
    const r = replay([get(`${WP}/41`, 200, await workPackage(41)), get('/api/v3/projects/3/versions', 200, list)]);
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', milestone: '1.0' }], ARGS)).toEqual(['failed']);
    expect(r.sent().filter((x) => x.startsWith('PATCH'))).toEqual([]);
  });

  it('OPS-6 a work package with several target versions is not given a milestone, but its title can change', async () => {
    const r = replay([
      get(`${WP}/41`, 200, await workPackage(41, TWO)),
      get(`${WP}/41`, 200, await workPackage(41, TWO)),
      get(`${WP}/41`, 200, await workPackage(41, TWO)),
      patch(41, 200, { lockVersion: 7, subject: 'T' }),
    ]);
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', milestone: '1.0' }, { id: 41, scope: '3', milestone: null }, { id: 41, scope: '3', title: 'T' }], ARGS)).toEqual(['failed', 'failed', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('OPS-6 a stale lock version (409), a 429, a 5xx and a transport error are retriable and stop the batch; a 403 or 422 fails one record', async () => {
    for (const answer of [patch(41, 409), patch(41, 429), patch(41, 503), code('PATCH', `${WP}/41`, 'timeout'), code('PATCH', `${WP}/41`, 'network')]) {
      const r = replay([get(`${WP}/41`, 200, await workPackage(41)), answer]);
      expect(await updateFields(r.ctx, [{ id: 41, scope: '3', title: 'T' }, { id: 42, scope: '3', title: 'T' }, { scope: '3', title: 'no id' }], ARGS)).toEqual(['retriable', 'retriable', 'failed']);
      expect(r.sent()).toEqual(['GET /api/v3/work_packages/41', 'PATCH /api/v3/work_packages/41']);
    }
    const r = replay([get(`${WP}/41`, 200, await workPackage(41)), patch(41, 403), get(`${WP}/42`, 200, await workPackage(42)), patch(42, 422), get(`${WP}/43`, 200, await workPackage(43)), patch(43, 200)]);
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', title: 'T' }, { id: 42, scope: '3', title: 'T' }, { id: 43, scope: '3', title: 'T' }], ARGS)).toEqual(['failed', 'failed', 'ok']);
  });

  it('OPS-6 a failed read of the work package or of a list decides the record the same way, and a 2xx the client cannot read has landed', async () => {
    expect(await updateFields(replay([get(`${WP}/41`, 503)]).ctx, [{ id: 41, scope: '3', title: 'T' }, { id: 42, scope: '3', title: 'T' }], ARGS)).toEqual(['retriable', 'retriable']);
    expect(await updateFields(replay([get(`${WP}/41`, 200, await workPackage(41)), get('/api/v3/statuses', 429)]).ctx, [{ id: 41, scope: '3', state: 'Closed' }, { id: 42, scope: '3', state: 'Closed' }], ARGS)).toEqual(['retriable', 'retriable']);
    // The status list could not be read (403): it is not asked for again in the batch.
    const denied = replay([get(`${WP}/41`, 200, await workPackage(41)), get('/api/v3/statuses', 403), get(`${WP}/42`, 200, await workPackage(42))]);
    expect(await updateFields(denied.ctx, [{ id: 41, scope: '3', state: 'Closed' }, { id: 42, scope: '3', state: 'Closed' }], ARGS)).toEqual(['failed', 'failed']);
    expect(denied.pending()).toBe(0);
    expect(await updateFields(replay([get(`${WP}/41`, 200, { id: 41 })]).ctx, [{ id: 41, scope: '3', title: 'T' }], ARGS)).toEqual(['failed']);
    expect(await updateFields(replay([get(`${WP}/41`, 200, await workPackage(41)), code('PATCH', `${WP}/41`, 'invalid_response')]).ctx, [{ id: 41, scope: '3', title: 'T' }], ARGS)).toEqual(['ok']);
  });

  it('POL-2 a work package that is in another project when the writer reads it is not written: nothing follows the read', async () => {
    // Prepared in project 3 (the record says so), moved to project 4 before the writer's own read.
    const moved = { project: { href: '/api/v3/projects/4', title: 'Acme Internal' } };
    for (const record of [{ id: 41, scope: '3', milestone: '1.0' }, { id: 41, scope: '3', state: 'Closed' }, { id: 41, scope: '3', title: 'T' }]) {
      const r = replay([get(`${WP}/41`, 200, await workPackage(41, moved))]);
      expect(await updateFields(r.ctx, [record], ARGS)).toEqual(['failed']);
      // Neither a list of project 4 nor a PATCH.
      expect(r.sent()).toEqual(['GET /api/v3/work_packages/41']);
    }
    // The next record of the batch is written as usual.
    const r = replay([get(`${WP}/41`, 200, await workPackage(41, moved)), get(`${WP}/42`, 200, await workPackage(42)), patch(42, 200, { lockVersion: 7, subject: 'T' })]);
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', title: 'T' }, { id: 42, scope: '3', title: 'T' }], ARGS)).toEqual(['failed', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('POL-2 a record whose own scope is not the scope of the call, or a call without a scope, sends nothing', async () => {
    const r = replay([]);
    expect(await updateFields(r.ctx, [{ id: 41, scope: '4', title: 'T' }, { id: 41, title: 'T' }, { id: 41, scope: 3, title: 'T' }], ARGS)).toEqual(['failed', 'failed', 'failed']);
    for (const args of [{ ids: ['41'], changes: { title: 'T' } }, { scope: 'acme-website', ids: ['41'], changes: { title: 'T' } }, { scope: '3/../4', ids: ['41'], changes: { title: 'T' } }, null]) {
      expect(await updateFields(r.ctx, [{ id: 41, scope: '3', title: 'T' }], args as never)).toEqual(['failed']);
    }
    expect(r.sent()).toEqual([]);
  });

  it('POL-2 SEC-5 the version list is asked for under the scope of the call, once per batch', async () => {
    const r = replay([
      get(`${WP}/41`, 200, await workPackage(41)),
      get('/api/v3/projects/3/versions', 200, await versions()),
      patch(41, 200, { lockVersion: 7, _links: { targetVersions: [{ href: '/api/v3/versions/5' }] } }),
      get(`${WP}/42`, 200, await workPackage(42)),
      patch(42, 200, { lockVersion: 7, _links: { targetVersions: [{ href: '/api/v3/versions/6' }] } }),
    ]);
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', milestone: '1.0' }, { id: 42, scope: '3', milestone: '1.1' }], ARGS)).toEqual(['ok', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('EXE-8 a rollback to a version name that two versions of the project have is refused: the name does not say which one the work package had', async () => {
    // The project's own version and one another project shares with it, both called 1.0.
    const list = (await versions()) as { total: number; _embedded: { elements: unknown[] } };
    list._embedded.elements.push({ id: 9, name: '1.0', status: 'open', sharing: 'system', _links: { self: { href: '/api/v3/versions/9' } } });
    list.total += 1;
    const r = replay([get(`${WP}/41`, 200, await workPackage(41)), get('/api/v3/projects/3/versions', 200, list)], 'rollback');
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', milestone: '1.0' }], { scope: '3', ids: ['41'], changes: { milestone: '1.1' } })).toEqual(['failed']);
    expect(r.sent()).toEqual(['GET /api/v3/work_packages/41', 'GET /api/v3/projects/3/versions']);
  });

  it('EXE-8 a rollback restores any title the read returned, also one the forward schema refuses: a tab, a line break, a control character', async () => {
    for (const title of ['Website item 09\twith tab', 'Website item 09\nsecond line', ' Website item 09 padded ', 'Website item 09\u0007bell']) {
      const r = replay([get(`${WP}/41`, 200, await workPackage(41)), patch(41, 200, { lockVersion: 7, subject: title })], 'rollback');
      expect(await updateFields(r.ctx, [{ id: 41, scope: '3', title }], { scope: '3', ids: ['41'], changes: { title: 'T' } }), JSON.stringify(title)).toEqual(['ok']);
      expect(r.pending()).toBe(0);
      // Going forward the same title is still refused before any request.
      const forward = replay([]);
      if (title.trim() === title) expect(await updateFields(forward.ctx, [{ id: 41, scope: '3', title }], ARGS), JSON.stringify(title)).toEqual(['failed']);
    }
    // A rollback still writes only strings, and a version only by name or null.
    const r = replay([], 'rollback');
    expect(await updateFields(r.ctx, [{ id: 41, scope: '3', title: 7 }, { id: 41, scope: '3', milestone: ['1.0', '1.1'] }, { id: 41, scope: '3', state: null }], ARGS)).toEqual(['failed', 'failed', 'failed']);
    expect(r.sent()).toEqual([]);
  });

  it('OPS-6 a record core should not have built is failed and nothing is sent for it', async () => {
    const r = replay([]);
    const records = [
      {},
      { id: 0, scope: '3', title: 'T' },
      { id: '41x', scope: '3', title: 'T' },
      { id: 41, scope: '3' },
      { id: 41, scope: '3', title: '' },
      { id: 41, scope: '3', title: 'two\nlines' },
      { id: 41, scope: '3', state: 12 },
      { id: 41, scope: '3', milestone: 5 },
      // What the reads return for a work package with several target versions is not a version to write.
      { id: 41, scope: '3', milestone: ['1.0', '1.1'] },
      { id: 41, scope: '3', title: 'x'.repeat(256) },
    ];
    expect(await updateFields(r.ctx, records, ARGS)).toEqual(records.map(() => 'failed'));
    expect(r.sent()).toEqual([]);
  });
});
