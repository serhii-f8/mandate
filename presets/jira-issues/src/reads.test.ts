// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';
import { recording, replay } from '../test/replay.ts';
import { getIssues, listMilestones, searchIssues } from './reads.ts';

const ARGS = { scope: 'WEB', fields: ['id'] };
const FIELDS = 'summary,status,labels,fixVersions,assignee,updated,project';
const API = '/rest/api/3';
const project = (key: string, id = '10000'): Record<string, unknown> => ({ id, key, name: 'Website' });
const status = (name: string, key = 'new'): Record<string, unknown> => ({ id: '1', name, statusCategory: { id: 2, key, name } });
const issue = (n: number, fields: Record<string, unknown> = {}, key = `WEB-${String(n)}`): Record<string, unknown> => ({
  id: String(10_200 + n),
  key,
  fields: { summary: `Website issue ${String(n)}`, status: status('To Do'), labels: [], fixVersions: [], assignee: null, updated: '2026-12-01T10:00:00.000+0100', project: project('WEB'), ...fields },
});
const page = (answer: unknown, jql = 'project = "WEB" ORDER BY created DESC', more: Record<string, string> = {}): RecordedExchange => ({
  request: { method: 'GET', path: `${API}/search/jql`, query: { jql, fields: FIELDS, maxResults: '50', ...more } },
  response: { status: 200, body: answer },
});
const last = (...issues: unknown[]): unknown => ({ isLast: true, issues });
const get = (path: string, body: unknown, code = 200): RecordedExchange => ({ request: { method: 'GET', path: `${API}${path}` }, response: { status: code, body } });
const bulk = (ids: string[], answer: unknown): RecordedExchange => ({ request: { method: 'POST', path: `${API}/issue/bulkfetch`, body: { issueIdsOrKeys: ids, fields: FIELDS.split(',') } }, response: { status: 200, body: answer } });
const version = (id: number, name: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({ id: String(id), name, archived: false, released: false, projectId: 10_000, ...more });
const idsOf = (items: readonly Readonly<Record<string, unknown>>[]): unknown[] => items.map((i) => i.id);

describe('PRC-5 Jira issue search pages by cursor', () => {
  it('PRC-5 the cursor is nextPageToken; Jira says which page is the last, by isLast or by leaving the token out', async () => {
    const first = await searchIssues(replay([page({ isLast: false, nextPageToken: 't2', issues: [issue(2)] })]).ctx, ARGS);
    expect([idsOf(first.items), first.nextCursor]).toEqual([['WEB-2'], 't2']);
    const second = await searchIssues(replay([page(last(issue(1)), undefined, { nextPageToken: 't2' })]).ctx, { ...ARGS, cursor: 't2' });
    expect(idsOf(second.items)).toEqual(['WEB-1']);
    for (const end of [{ issues: [issue(1)] }, { issues: [issue(1)], nextPageToken: null }, { isLast: true, nextPageToken: 't3', issues: [issue(1)] }]) {
      expect(await searchIssues(replay([page(end)]).ctx, ARGS), JSON.stringify(Object.keys(end))).not.toHaveProperty('nextCursor');
    }
  });

  it('PRC-5 a page shorter than asked for is not the last one while Jira answers a token', async () => {
    const r = replay([page({ nextPageToken: 't2', issues: [issue(1)] }, undefined, { maxResults: '100' })]);
    expect(await searchIssues(r.ctx, { ...ARGS, page_size: 100 })).toMatchObject({ nextCursor: 't2' });
  });

  it('PRC-5 isLast false without a token fails the read: the walk would end early and look complete', async () => {
    await expect(searchIssues(replay([page({ isLast: false, issues: [issue(1)] })]).ctx, ARGS)).rejects.toThrow('issue search: invalid response');
    await expect(searchIssues(replay([page({ nextPageToken: 7, issues: [] })]).ctx, ARGS)).rejects.toThrow('invalid response');
  });

  it('PRC-5 a page without a matching issue is read past, at most ten pages in one read', async () => {
    const one = replay([page({ nextPageToken: 't2', issues: [] }), page({ nextPageToken: 't3', issues: [issue(1)] }, undefined, { nextPageToken: 't2' })]);
    expect(await searchIssues(one.ctx, ARGS)).toMatchObject({ items: [{ id: 'WEB-1' }], nextCursor: 't3' });
    const ten = replay(Array.from({ length: 11 }, (_, i) => page({ nextPageToken: `t${String(i + 2)}`, issues: [] }, undefined, i === 0 ? {} : { nextPageToken: `t${String(i + 1)}` })));
    expect(await searchIssues(ten.ctx, ARGS)).toEqual({ items: [], nextCursor: 't11' });
    expect(ten.calls()).toBe(10);
  });
});

describe('OPS-5 Jira issue search', () => {
  it('OPS-5 answers the profile fields and nothing that names an account beyond its display name', async () => {
    const raw = issue(7, {
      status: status('Shipped', 'done'),
      labels: ['triage', 'bug'],
      fixVersions: [{ id: '10101', name: '1.1' }],
      assignee: { accountId: 'account-2', displayName: 'User 2', emailAddress: 'never@mail.example.test' },
      description: 'never',
    });
    expect(await searchIssues(replay([page(last(raw))], { params: { site_url: 'https://jira.example.test' } }).ctx, ARGS)).toEqual({
      items: [
        {
          id: 'WEB-7',
          title: 'Website issue 7',
          state: 'Shipped',
          open: false,
          labels: ['bug', 'triage'],
          milestone: '1.1',
          assignees: ['User 2'],
          updated_at: '2026-12-01T09:00:00.000Z',
          scope: 'WEB',
          url: 'https://jira.example.test/browse/WEB-7',
        },
      ],
    });
  });

  it('SEC-3 a display name that is an e-mail address, as the credential\'s user name is, is answered as the account ID', async () => {
    const raw = issue(7, { assignee: { accountId: 'account-2', displayName: 'user.2@mail.example.test' } });
    expect((await searchIssues(replay([page(last(raw))]).ctx, ARGS)).items[0]?.assignees).toEqual(['account-2']);
  });

  it('OPS-5 an issue with several fix versions shows the list of names, never null', async () => {
    const raw = issue(7, { fixVersions: [{ id: '2', name: '2.0' }, { id: '1', name: '1.0' }] });
    expect((await searchIssues(replay([page(last(raw))]).ctx, ARGS)).items[0]?.milestone).toEqual(['1.0', '2.0']);
  });

  it('OPS-5 open is "the status category is not done"; a category the preset does not know fails the read', async () => {
    for (const [key, open] of [['new', true], ['indeterminate', true], ['undefined', true], ['done', false]] as const) {
      expect((await searchIssues(replay([page(last(issue(1, { status: status('x', key) })))]).ctx, ARGS)).items[0]?.open, key).toBe(open);
    }
    await expect(searchIssues(replay([page(last(issue(1, { status: status('x', 'completed') })))]).ctx, ARGS)).rejects.toThrow('invalid issue');
  });

  it('SEC-5 every value goes into the query as a quoted text, so it cannot add a clause', async () => {
    const jql = String.raw`project = "WEB" AND labels = "x\"OR\\" AND summary ~ "\"a OR project OPS b\"" ORDER BY created DESC`;
    const r = replay([page(last(), jql)]);
    await searchIssues(r.ctx, { ...ARGS, labels: ['x"OR\\'], q: 'a" OR project\\ OPS* b' });
    expect(r.pending()).toBe(0);
    await expect(searchIssues(replay([]).ctx, { ...ARGS, q: ' "* ' })).rejects.toThrow(TypeError);
  });

  it('OPS-5 state and milestone are looked up by exact name and asked for by ID; an unknown name sends no search', async () => {
    const types = [{ statuses: [{ id: '5', name: 'Done' }, { id: '6', name: 'done' }] }, { statuses: [{ id: '5', name: 'Done' }, { id: '9', name: 'Done' }] }];
    const jql = 'project = "WEB" AND statusCategory = Done AND status in (5, 9) AND fixVersion = 10101 ORDER BY created DESC';
    const done = issue(3, { status: status('Done', 'done'), fixVersions: [{ id: '10101', name: '1.1' }] });
    const r = replay([get('/project/WEB/statuses', types), get('/project/WEB/versions', [version(10_100, '1.0'), version(10_101, '1.1')]), page(last(done), jql)]);
    expect(idsOf((await searchIssues(r.ctx, { ...ARGS, state: 'Done', open: false, milestone: '1.1' })).items)).toEqual(['WEB-3']);
    for (const [args, lookup] of [[{ state: 'DONE' }, get('/project/WEB/statuses', types)], [{ milestone: '10100' }, get('/project/WEB/versions', [version(10_100, '1.0')])]] as const) {
      const none = replay([lookup]);
      expect(await searchIssues(none.ctx, { ...ARGS, ...args })).toEqual({ items: [] });
      expect(none.calls()).toBe(1);
    }
  });

  it('PRC-5 a name that is gone during a walk fails the next page: an empty last page would look complete', async () => {
    for (const [args, lookup] of [[{ state: 'Gone' }, get('/project/WEB/statuses', [{ statuses: [{ id: '5', name: 'Done' }] }])], [{ milestone: 'gone' }, get('/project/WEB/versions', [version(10_100, '1.0')])]] as const) {
      const r = replay([lookup]);
      await expect(searchIssues(r.ctx, { ...ARGS, ...args, cursor: 't2' }), JSON.stringify(args)).rejects.toThrow(new Error('issue search: a name this walk filters by is gone'));
      expect(r.calls()).toBe(1);
    }
  });

  it('OPS-5 an issue that does not match in full is no answer, whatever the search index still says', async () => {
    const jql = 'project = "WEB" AND statusCategory != Done AND labels = "bug" ORDER BY created DESC';
    const found = [issue(1, { labels: ['bug'] }), issue(2, { labels: ['Bug'] }), issue(3, { labels: ['bug'], status: status('Done', 'done') })];
    expect(idsOf((await searchIssues(replay([page(last(...found), jql)]).ctx, { ...ARGS, open: true, labels: ['bug'] })).items)).toEqual(['WEB-1']);
  });

  it('POL-2 an issue of another project, as the former key of a renamed project finds, fails the search', async () => {
    await expect(searchIssues(replay([page(last(issue(1, { project: project('NEW') }, 'NEW-1')))]).ctx, ARGS)).rejects.toThrow('another project');
  });

  it('SEC-3 a failed or malformed answer throws the code and the status only', async () => {
    for (const code of [400, 401, 403, 429, 500]) {
      await expect(searchIssues(replay([{ request: page(null).request, response: { status: code, body: { errorMessages: ['upstream text'] } } }]).ctx, ARGS)).rejects.toThrow(new Error(`issue search failed (http_status ${String(code)})`));
    }
    for (const body of [[], {}, { issues: [{ key: 'WEB-1' }] }, last(issue(1, { labels: 'x' })), last(issue(1, { updated: 'x' })), last(issue(1, { fixVersions: [{}] })), last(issue(1, {}, 'web-1'))]) {
      await expect(searchIssues(replay([page(body)]).ctx, ARGS), JSON.stringify(body).slice(0, 80)).rejects.toThrow(/^issue search: invalid/);
    }
  });

  it('OPS-5 arguments the schema would refuse, or a site_url that is no address, throw before any request', async () => {
    const r = replay([]);
    for (const args of [{ scope: 'web' }, { scope: 'WEB"' }, { fields: ['body'] }, { fields: [] }, { labels: ['a b'] }, { labels: ['a', 'a'] }, { milestone: '' }, { q: 'a\nb' }, { page_size: 101 }, { page: 2 }, { cursor: '' }, { cursor: 'a b' }, { open: 'true' }, { state: 7 }]) {
      await expect(searchIssues(r.ctx, { ...ARGS, ...args }), JSON.stringify(args)).rejects.toThrow(TypeError);
    }
    for (const site of ['jira.example.test', 'javascript:alert(1)', 'https://jira.example.test/?x=1', 'https://user@jira.example.test']) {
      const ctx = replay([], { params: { site_url: site } }).ctx;
      await expect(searchIssues(ctx, ARGS), site).rejects.toThrow('site_url');
    }
    expect(r.calls()).toBe(0);
  });
});

describe('OPS-5 Jira issues by key', () => {
  it('OPS-5 answers in the order asked; an unknown key, a key of another project and a moved issue are left out', async () => {
    const r = replay([bulk(['WEB-4', 'WEB-1', 'WEB-9'], { issues: [issue(1), issue(4), issue(9, { project: project('OPS') }, 'OPS-3')], issueErrors: [] })]);
    expect(idsOf((await getIssues(r.ctx, { ...ARGS, ids: ['WEB-4', 'WEB-1', 'WEB-9', 'OPS-7'] })).items)).toEqual(['WEB-4', 'WEB-1']);
    const none = replay([]);
    expect(await getIssues(none.ctx, { ...ARGS, ids: ['OPS-7'] })).toEqual({ items: [] });
    expect(none.calls()).toBe(0);
  });

  it('OPS-5 an issue Jira could not load now fails the read: it is not an unknown one', async () => {
    await expect(getIssues(replay([bulk(['WEB-1'], { issues: [], issueErrors: [{ id: '10201', errorMessage: 'upstream text' }] })]).ctx, { ...ARGS, ids: ['WEB-1'] })).rejects.toThrow(new Error('issue read: Jira could not load every issue'));
  });
});

describe('OPS-5 Jira versions', () => {
  const list = (...versions: unknown[]): RecordedExchange[] => [get('/project/WEB', project('WEB')), get('/project/WEB/versions', versions)];
  const all = [version(1, 'a', { released: true, releaseDate: '2026-12-15' }), version(2, 'b'), version(3, 'c', { archived: true }), version(4, 'd', { archived: true, released: true })];

  it('OPS-5 open is "not released"; state says archived first, and the two narrow together', async () => {
    const { items } = await listMilestones(replay(list(...all)).ctx, ARGS);
    expect(items[0]).toEqual({ id: '1', title: 'a', state: 'released', open: false, due_on: '2026-12-15', scope: 'WEB' });
    expect(items.map((i) => [i.state, i.open, i.due_on])).toEqual([['released', false, '2026-12-15'], ['unreleased', true, null], ['archived', true, null], ['archived', false, null]]);
    for (const [args, ids] of [[{ open: true }, ['2', '3']], [{ state: 'archived' }, ['3', '4']], [{ state: 'archived', open: false }, ['4']], [{ state: 'released', open: true }, []]] as const) {
      expect(idsOf((await listMilestones(replay(list(...all)).ctx, { ...ARGS, ...args })).items), JSON.stringify(args)).toEqual(ids);
    }
  });

  it('PRC-5 pages are cut from the whole list; the last page answers no cursor, also when it is full', async () => {
    const first = await listMilestones(replay(list(...all)).ctx, { ...ARGS, page_size: 2 });
    expect([idsOf(first.items), first.nextCursor]).toEqual([['1', '2'], '2']);
    const second = await listMilestones(replay(list(...all)).ctx, { ...ARGS, page_size: 2, cursor: '2' });
    expect(idsOf(second.items)).toEqual(['3', '4']);
    expect(second).not.toHaveProperty('nextCursor');
    expect(await listMilestones(replay(list(...all)).ctx, { ...ARGS, cursor: '9' })).toEqual({ items: [] });
  });

  it('POL-2 the former key of a renamed project, or a version of another project, fails the read', async () => {
    await expect(listMilestones(replay([get('/project/WEB', project('NEW'))]).ctx, ARGS)).rejects.toThrow('another key');
    await expect(listMilestones(replay(list(version(1, 'a', { projectId: 7 }))).ctx, ARGS)).rejects.toThrow('invalid version');
  });

  it('SEC-3 a failed or malformed answer fails the read', async () => {
    await expect(listMilestones(replay([get('/project/WEB', null, 404)]).ctx, ARGS)).rejects.toThrow(new Error('project read failed (http_status 404)'));
    for (const bad of [{ id: 1 }, version(1, 'a', { released: 'no' }), version(1, 'a', { releaseDate: 7 })]) await expect(listMilestones(replay(list(bad)).ctx, ARGS)).rejects.toThrow('invalid version');
    for (const args of [{ cursor: '0' }, { cursor: 'x' }, { state: 'open' }, { ids: ['x'] }]) await expect(listMilestones(replay([]).ctx, { ...ARGS, ...args })).rejects.toThrow(TypeError);
  });

  it('NFR-17 the recorded states of an issue are listed once per transition, so two ways to one status show', async () => {
    const r = replay(await recording('get-many-web-next-states'));
    const { items } = await getIssues(r.ctx, { scope: 'WEB', ids: ['WEB-4', 'WEB-1'], fields: ['id', 'state', 'next_states'] });
    expect(items.map((i) => i.next_states)).toEqual([['Done', 'Done', 'In Progress'], ['In Progress']]);
  });
});
