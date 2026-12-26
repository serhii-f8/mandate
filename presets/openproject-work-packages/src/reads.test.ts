// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';
import { recordedBody, recording, replay, type ReplayExchange } from '../test/replay.ts';
import { getIssues, searchIssues, searchMilestones } from './reads.ts';

const WP = '/api/v3/work_packages';
const ANY_STATUS = { status: { operator: '*', values: [] } };

const get = (path: string, status: number, body?: unknown): RecordedExchange => ({ request: { method: 'GET', path }, response: { status, ...(body === undefined ? {} : { body }) } });

function search(filters: readonly unknown[], body: unknown, page = '1', pageSize = '20'): RecordedExchange {
  return { request: { method: 'GET', path: WP, query: { filters: JSON.stringify(filters), sortBy: '[["id","desc"]]', offset: page, pageSize } }, response: { status: 200, body } };
}

const collection = (elements: readonly unknown[], total = elements.length): unknown => ({ _type: 'Collection', total, count: elements.length, _embedded: { elements } });

const version = (id: number, name: string, status = 'open'): unknown => ({ id, name, status, endDate: null, _links: { self: { href: `/api/v3/versions/${String(id)}` } } });

describe('OPS-5 OpenProject code reads', () => {
  it('OPS-5 search applies the defaults: every status, page 1, 20 per page, newest first', async () => {
    const r = replay([search([ANY_STATUS], collection([]))]);
    expect(await searchIssues(r.ctx, { fields: ['id'] })).toEqual({ items: [], total: 0 });
    expect(r.pending()).toBe(0);
  });

  it('OPS-5 search without a scope resolves a version name in every version and filters on all IDs of that name', async () => {
    const r = replay([
      get('/api/v3/versions', 200, collection([version(5, '1.0'), version(9, '1.0'), version(6, '1.1')])),
      search([ANY_STATUS, { version: { operator: '=', values: ['5', '9'] } }, { search: { operator: '**', values: ['footer'] } }], collection([]), '3', '50'),
    ]);
    await searchIssues(r.ctx, { milestone: '1.0', q: 'footer', page: 3, page_size: 50, fields: ['id'] });
    expect(r.pending()).toBe(0);
  });

  it('OPS-5 search for a version name nothing has asks for no work package', async () => {
    const r = replay([get('/api/v3/projects/3/versions', 200, collection([version(5, '1.0')]))]);
    expect(await searchIssues(r.ctx, { scope: '3', milestone: '1.o', fields: ['id'] })).toEqual({ items: [], total: 0 });
    expect(r.sent()).toEqual(['GET /api/v3/projects/3/versions']);
  });

  it('POL-2 search with a scope fails when the answer holds a work package of another project', async () => {
    const other = await recordedBody('get-many-other-project', 'GET /api/v3/work_packages/48');
    const r = replay([search([{ project: { operator: '=', values: ['3'] } }, ANY_STATUS], collection([other]))]);
    await expect(searchIssues(r.ctx, { scope: '3', fields: ['id'] })).rejects.toThrow('work package of another project');
  });

  it('OPS-6 SEC-3 a failed or malformed answer fails the read, naming the code and the status only', async () => {
    const forbidden = replay([{ request: { method: 'GET', path: WP, query: { filters: JSON.stringify([ANY_STATUS]), sortBy: '[["id","desc"]]', offset: '1', pageSize: '20' } }, response: { status: 403, body: { message: 'secret text' } } }]);
    await expect(searchIssues(forbidden.ctx, { fields: ['id'] })).rejects.toThrow(/^work package search failed \(http_status 403\)$/);
    await expect(searchIssues(replay([search([ANY_STATUS], { total: 1 })]).ctx, { fields: ['id'] })).rejects.toThrow('invalid response');
    await expect(searchIssues(replay([search([ANY_STATUS], collection([{ id: 1, subject: 'no links' }]))]).ctx, { fields: ['id'] })).rejects.toThrow('invalid work package');
    await expect(searchIssues(replay([get('/api/v3/statuses', 503)]).ctx, { state: 'New', fields: ['id'] })).rejects.toThrow(/^status list failed \(http_status 503\)$/);
  });

  it('OPS-5 a bad argument is refused before any request, also when the input schema did not run', async () => {
    const r = replay([]);
    for (const args of [{ fields: ['id'], scope: 'acme' }, { fields: ['id'], page_size: 101 }, { fields: ['id'], state: 'a\nb' }, { fields: [] }, { fields: ['id'], extra: 1 }, null]) {
      await expect(searchIssues(r.ctx, args)).rejects.toThrow(TypeError);
    }
    for (const args of [{ fields: ['id'], ids: ['0'] }, { fields: ['id'], ids: ['1', '1'] }, { fields: ['id'] }, { fields: ['id'], ids: ['1/../2'] }]) {
      await expect(getIssues(r.ctx, args)).rejects.toThrow(TypeError);
    }
    await expect(searchMilestones(r.ctx, { fields: ['id'], state: 'opened' })).rejects.toThrow(TypeError);
    expect(r.sent()).toEqual([]);
  });

  it('OPS-6 get_many omits a 404, fails on any other answer and on a work package with another ID', async () => {
    const wp = await recordedBody('get-many-website', 'GET /api/v3/work_packages/44');
    const ok = replay([get(`${WP}/7`, 404), get(`${WP}/44`, 200, wp)]);
    expect((await getIssues(ok.ctx, { ids: ['7', '44'], fields: ['id'] })).items.map((i) => i.id)).toEqual([44]);
    await expect(getIssues(replay([get(`${WP}/44`, 403)]).ctx, { ids: ['44'], fields: ['id'] })).rejects.toThrow(/^work package read failed \(http_status 403\)$/);
    await expect(getIssues(replay([get(`${WP}/45`, 200, wp)]).ctx, { ids: ['45'], fields: ['id'] })).rejects.toThrow('invalid work package');
    const timeout: ReplayExchange = { request: { method: 'GET', path: `${WP}/44` }, response: { code: 'timeout' } };
    await expect(getIssues(replay([timeout]).ctx, { ids: ['44'], fields: ['id'] })).rejects.toThrow(/^work package read failed \(timeout\)$/);
  });

  it('OPS-5 milestones are filtered by state here, and a cut list fails the read', async () => {
    const all = collection([version(5, '1.0', 'closed'), version(6, '1.1'), version(7, '2.0', 'locked')]);
    expect((await searchMilestones(replay([get('/api/v3/versions', 200, all)]).ctx, { state: 'closed', fields: ['id'] })).items).toEqual([{ id: 5, title: '1.0', state: 'closed', due_on: null }]);
    expect((await searchMilestones(replay([get('/api/v3/projects/3/versions', 200, all)]).ctx, { scope: '3', fields: ['id'] })).items).toHaveLength(3);
    await expect(searchMilestones(replay([get('/api/v3/versions', 200, collection([version(5, '1.0')], 2))]).ctx, { fields: ['id'] })).rejects.toThrow(/^version list failed \(invalid_response\)$/);
  });

  it('OPS-5 the recorded page of the project is mapped element by element', async () => {
    const r = replay(await recording('search-website-page-2'));
    const result = await searchIssues(r.ctx, { scope: '3', page: 2, page_size: 3, fields: ['id'] });
    expect(result.total).toBe(10);
    expect(result.items.map((i) => [i.id, i.state, i.scope])).toEqual([[44, 'Closed', '3'], [43, 'New', '3'], [42, 'New', '3']]);
  });
});
