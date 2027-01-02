// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';
import { recording, replay } from '../test/replay.ts';
import { getIssues, listMilestones, searchIssues } from './reads.ts';

const SCOPE = 'acme/website';
const ARGS = { scope: SCOPE, fields: ['id'] };
const REPO = 'https://github-api.example.test/repos/acme/website';

/** An issue as GitHub answers it, cut to what the code reads. */
const issue = (number: number, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  number,
  title: `Website issue ${String(number)}`,
  state: 'open',
  labels: [],
  assignees: [],
  milestone: null,
  updated_at: '2026-12-01T09:00:00Z',
  html_url: `https://github.example.test/acme/website/issues/${String(number)}`,
  repository_url: REPO,
  body: null,
  ...more,
});
const pull = (number: number): Record<string, unknown> => issue(number, { pull_request: { url: `${REPO}/pulls/${String(number)}` } });
const milestone = (number: number, title: string, state = 'open'): Record<string, unknown> => ({ number, id: 1000 + number, title, state, due_on: null, url: `${REPO}/milestones/${String(number)}` });

const page = (n: number, body: unknown, size = 2, query: Record<string, string> = {}): RecordedExchange => ({
  request: { method: 'GET', path: '/repos/acme/website/issues', query: { state: 'all', per_page: String(size), page: String(n), ...query } },
  response: { status: 200, body },
});
const titles = (n: number, body: unknown): RecordedExchange => ({
  request: { method: 'GET', path: '/repos/acme/website/milestones', query: { state: 'all', per_page: '100', page: String(n) } },
  response: { status: 200, body },
});
const answer = (method: string, path: string, status: number, body: unknown = null): RecordedExchange => ({ request: { method, path: `/repos/acme/website${path}` }, response: { status, body } });
const idsOf = (items: readonly Readonly<Record<string, unknown>>[]): unknown[] => items.map((i) => i.id);

describe('PRC-5 GitHub issue search pages by cursor', () => {
  it('PRC-5 a page of only pull requests is skipped: cursor 2 answers the issues of page 3 and the cursor 4', async () => {
    const exchanges = await recording('walk-website-page-2-only-pull-requests');
    // What the recording is there for: page 2 holds pull requests and nothing else, page 3 issues.
    const kinds = exchanges.map((e) => (e.response.body as Record<string, unknown>[]).map((i) => i.pull_request !== undefined));
    expect(kinds).toEqual([[true, true], [false, false]]);
    const r = replay(exchanges);
    const answered = await searchIssues(r.ctx, { ...ARGS, cursor: '2', page_size: 2 });
    expect(idsOf(answered.items)).toEqual(['5', '4']);
    expect(answered.nextCursor).toBe('4');
    expect(r.pending()).toBe(0);
  });

  it('PRC-5 a short page does not end the walk: it answers the next cursor, and the walk ends one read later on an empty page', async () => {
    const [second, third] = await recording('walk-website-page-2-only-pull-requests');
    if (second === undefined || third === undefined) throw new Error('two exchanges expected');
    const short = { ...third, response: { ...third.response, body: (third.response.body as unknown[]).slice(0, 1) } };
    const answered = await searchIssues(replay([second, short]).ctx, { ...ARGS, cursor: '2', page_size: 2 });
    expect(idsOf(answered.items)).toEqual(['5']);
    expect(answered.nextCursor).toBe('4');
    expect(await searchIssues(replay([page(4, [])]).ctx, { ...ARGS, cursor: '4', page_size: 2 })).toEqual({ items: [] });
  });

  it('PRC-5 a short page in the middle of the list loses nothing behind it, with or without an issue on it', async () => {
    const walk = async (pages: RecordedExchange[]): Promise<unknown[]> => {
      const r = replay(pages);
      const ids: unknown[] = [];
      let cursor: string | undefined;
      do {
        const answered = await searchIssues(r.ctx, { ...ARGS, page_size: 2, ...(cursor === undefined ? {} : { cursor }) });
        ids.push(...idsOf(answered.items));
        cursor = answered.nextCursor;
      } while (cursor !== undefined);
      expect(r.pending()).toBe(0);
      return ids;
    };
    expect(await walk([page(1, [issue(9)]), page(2, [issue(8), issue(7)]), page(3, [])])).toEqual(['9', '8', '7']);
    expect(await walk([page(1, [pull(9)]), page(2, [issue(8), issue(7)]), page(3, [])])).toEqual(['8', '7']);
  });

  it('PRC-5 pull requests and then the empty page answer no items and no cursor', async () => {
    const r = replay(await recording('walk-website-page-5-last-only-pull-requests'));
    expect(await searchIssues(r.ctx, { ...ARGS, cursor: '5', page_size: 2 })).toEqual({ items: [] });
    expect(r.pending()).toBe(0);
    // The pages of pull requests may be full or short.
    expect(await searchIssues(replay([page(1, [pull(9), pull(8)]), page(2, [pull(7)]), page(3, [])]).ctx, { ...ARGS, page_size: 2 })).toEqual({ items: [] });
    expect(await searchIssues(replay([page(1, [pull(9), pull(8)]), page(2, [])]).ctx, { ...ARGS, page_size: 2 })).toEqual({ items: [] });
  });

  it('PRC-5 at most ten upstream pages are read for one page; then the cursor of the eleventh is answered', async () => {
    const pulls = Array.from({ length: 10 }, (_, i) => page(i + 3, [pull(90 - 2 * i), pull(89 - 2 * i)]));
    const r = replay([...pulls, page(13, [issue(1), issue(2)])]);
    expect(await searchIssues(r.ctx, { ...ARGS, cursor: '3', page_size: 2 })).toEqual({ items: [], nextCursor: '13' });
    expect(r.calls()).toBe(10);
  });

  it('PRC-5 a page with one issue among pull requests is answered as it is, with the next cursor', async () => {
    const answered = await searchIssues(replay([page(1, [pull(9), issue(8)])]).ctx, { ...ARGS, page_size: 2 });
    expect(idsOf(answered.items)).toEqual(['8']);
    expect(answered.nextCursor).toBe('2');
  });

  it('PRC-5 a cursor that is not a page number is refused and nothing is sent', async () => {
    const r = replay([]);
    for (const cursor of ['', '0', '01', '-1', '1.5', 'abc', '2&page=9', '1234567890', 2, null]) {
      await expect(searchIssues(r.ctx, { ...ARGS, cursor }), String(cursor)).rejects.toThrow(TypeError);
      await expect(listMilestones(r.ctx, { ...ARGS, cursor }), String(cursor)).rejects.toThrow(TypeError);
    }
    await expect(searchIssues(r.ctx, { ...ARGS, page: 2 })).rejects.toThrow(TypeError);
    expect(r.calls()).toBe(0);
  });
});

describe('OPS-5 GitHub issue search', () => {
  it('OPS-5 answers the profile fields: id a string, open beside state, names sorted, the scope from the issue itself', async () => {
    const raw = issue(7, {
      state: 'closed',
      // The description allows a label to be a name or an object.
      labels: [{ name: 'triage' }, 'bug'],
      assignees: [{ login: 'user-2' }],
      milestone: milestone(2, '1.1'),
      body: 'secret text',
    });
    const answered = await searchIssues(replay([page(1, [raw], 30)]).ctx, ARGS);
    expect(answered).toEqual({
      items: [
        {
          id: '7',
          title: 'Website issue 7',
          state: 'closed',
          open: false,
          labels: ['bug', 'triage'],
          milestone: '1.1',
          assignees: ['user-2'],
          updated_at: '2026-12-01T09:00:00Z',
          url: 'https://github.example.test/acme/website/issues/7',
          scope: SCOPE,
        },
      ],
      nextCursor: '2',
    });
  });

  it('OPS-5 open maps to state, and a state that contradicts open is refused unsent', async () => {
    for (const [args, state] of [[{}, 'all'], [{ open: true }, 'open'], [{ open: false }, 'closed'], [{ state: 'closed' }, 'closed'], [{ state: 'open', open: true }, 'open'], [{ state: 'all' }, 'all']] as const) {
      const r = replay([page(1, [], 30, { state })]);
      await searchIssues(r.ctx, { ...ARGS, ...args });
      expect(r.pending(), JSON.stringify(args)).toBe(0);
    }
    const none = replay([]);
    for (const args of [{ state: 'open', open: false }, { state: 'closed', open: true }, { state: 'all', open: true }, { state: 'merged' }, { open: 'true' }]) {
      await expect(searchIssues(none.ctx, { ...ARGS, ...args }), JSON.stringify(args)).rejects.toThrow(TypeError);
    }
    expect(none.calls()).toBe(0);
  });

  it('OPS-5 only an issue with every label asked for, exactly, is an answer, whatever GitHub answers', async () => {
    const some = [issue(3, { labels: [{ name: 'bug' }] }), issue(2, { labels: [{ name: 'Bug' }, { name: 'triage' }] }), issue(1, { labels: [{ name: 'triage' }, { name: 'bug' }] })];
    const answered = await searchIssues(replay([page(1, some, 30, { labels: 'bug,triage' })]).ctx, { ...ARGS, labels: ['bug', 'triage'] });
    expect(idsOf(answered.items)).toEqual(['1']);
    // No name asked for is no filter, and no `labels=` is sent.
    expect(idsOf((await searchIssues(replay([page(1, some, 30)]).ctx, { ...ARGS, labels: [] })).items)).toEqual(['3', '2', '1']);
  });

  it('OPS-5 milestone is resolved from title to number, over every page of the list, a short one in its middle included', async () => {
    const first = Array.from({ length: 100 }, (_, i) => milestone(i + 1, `m-${String(i + 1)}`));
    const r = replay([titles(1, first.slice(0, 40)), titles(2, [milestone(101, '2.0')]), titles(3, []), page(1, [issue(5, { milestone: milestone(101, '2.0') })], 30, { milestone: '101' })]);
    expect(idsOf((await searchIssues(r.ctx, { ...ARGS, milestone: '2.0' })).items)).toEqual(['5']);
    expect(r.pending()).toBe(0);
  });

  it('OPS-5 a title nobody has finds nothing and sends no issue request, also when it is a number or a word GitHub reads as a filter', async () => {
    const recorded = await recording('search-website-milestone-unknown');
    for (const title of ['no-such-milestone', '2', '*', 'none']) {
      const r = replay(recorded);
      expect(await searchIssues(r.ctx, { ...ARGS, milestone: title }), title).toEqual({ items: [] });
      expect(r.calls(), title).toBe(2);
    }
  });

  it('PRC-5 a title that is gone during a walk fails the next page: an empty last page would look complete', async () => {
    const r = replay([titles(1, [milestone(1, '1.0')]), titles(2, [])]);
    await expect(searchIssues(r.ctx, { ...ARGS, milestone: 'gone', cursor: '2' })).rejects.toThrow(new Error('issue search: the milestone this walk filters by is gone'));
    expect(r.calls()).toBe(2);
  });

  it('OPS-5 a title two milestones have, or a list that does not end, fails the search', async () => {
    await expect(searchIssues(replay([titles(1, [milestone(1, '1.0', 'closed'), milestone(2, '1.0')]), titles(2, [])]).ctx, { ...ARGS, milestone: '1.0' })).rejects.toThrow('more than one milestone');
    const full = (n: number): RecordedExchange => titles(n, Array.from({ length: 100 }, (_, i) => milestone((n - 1) * 100 + i + 1, `m-${String(n)}-${String(i)}`)));
    const twenty = Array.from({ length: 20 }, (_, i) => full(i + 1));
    // Twenty pages of entries and the empty one that ends them are a whole list.
    expect(await searchIssues(replay([...twenty, titles(21, [])]).ctx, { ...ARGS, milestone: '1.0' })).toEqual({ items: [] });
    const r = replay([...twenty, full(21)]);
    await expect(searchIssues(r.ctx, { ...ARGS, milestone: '1.0' })).rejects.toThrow('too many');
    expect(r.calls()).toBe(21);
  });

  it('SEC-3 a failed or malformed answer throws the code and the status only; a 403 is a failure and is not sent again', async () => {
    for (const status of [301, 403, 404, 410, 422, 429, 500]) {
      const r = replay([{ request: page(1, null, 30).request, response: { status, body: { message: 'upstream text' } } }]);
      await expect(searchIssues(r.ctx, ARGS)).rejects.toThrow(new Error(`issue search failed (http_status ${String(status)})`));
      expect(r.calls()).toBe(1);
    }
    for (const body of [{ items: [] }, [issue(1, { number: '1' })], [issue(1, { state: 'merged' })], [issue(1, { labels: [{ id: 1 }] })], [issue(1, { repository_url: 'x' })], [issue(1, { milestone: 'x' })]]) {
      await expect(searchIssues(replay([page(1, body, 30)]).ctx, ARGS)).rejects.toThrow(/^issue search: invalid/);
    }
  });

  it('OPS-5 arguments the schema would refuse throw before any request', async () => {
    const r = replay([]);
    for (const args of [{ scope: 'acme/..' }, { scope: './website' }, { scope: 'acme/website/x' }, { scope: 'acme' }, { fields: ['body'] }, { fields: [] }, { labels: ['a,b'] }, { labels: ['a', 'a'] }, { milestone: '' }, { milestone: 'a\nb' }, { page_size: 101 }, { page_size: 0 }, { q: 'x' }]) {
      await expect(searchIssues(r.ctx, { ...ARGS, ...args }), JSON.stringify(args)).rejects.toThrow(TypeError);
    }
    expect(r.calls()).toBe(0);
  });
});

describe('OPS-5 GitHub issues by number', () => {
  it('OPS-5 leaves out a pull request, an unknown number and a deleted issue (410)', async () => {
    const r = replay([answer('GET', '/issues/4', 200, issue(4, { body: 'text' })), answer('GET', '/issues/7', 200, pull(7)), answer('GET', '/issues/98', 410), answer('GET', '/issues/99', 404)]);
    const answered = await getIssues(r.ctx, { ...ARGS, ids: ['4', '7', '98', '99'] });
    expect(answered.items.map((i) => [i.id, i.body])).toEqual([['4', 'text']]);
    expect(r.pending()).toBe(0);
  });

  it('OPS-5 a transferred issue (301), a refusal or an answer for another number fails the read', async () => {
    for (const status of [301, 403, 500]) await expect(getIssues(replay([answer('GET', '/issues/4', status)]).ctx, { ...ARGS, ids: ['4'] })).rejects.toThrow(`issue read failed (http_status ${String(status)})`);
    await expect(getIssues(replay([answer('GET', '/issues/4', 200, issue(5))]).ctx, { ...ARGS, ids: ['4'] })).rejects.toThrow('invalid issue');
  });
});

describe('OPS-5 GitHub milestones', () => {
  const list = (n: number, size: number, body: unknown): RecordedExchange => ({ request: { method: 'GET', path: '/repos/acme/website/milestones', query: { state: 'all', per_page: String(size), page: String(n) } }, response: { status: 200, body } });

  it('PRC-5 pages by the same cursor: a full or a short page answers the next, only the empty one none', async () => {
    const full = await listMilestones(replay([list(2, 2, [milestone(3, 'c'), milestone(4, 'd')])]).ctx, { ...ARGS, cursor: '2', page_size: 2 });
    expect([idsOf(full.items), full.nextCursor]).toEqual([['3', '4'], '3']);
    const short = await listMilestones(replay([list(3, 2, [milestone(5, 'e')])]).ctx, { ...ARGS, cursor: '3', page_size: 2 });
    expect([idsOf(short.items), short.nextCursor]).toEqual([['5'], '4']);
    expect(await listMilestones(replay([list(4, 2, [])]).ctx, { ...ARGS, cursor: '4', page_size: 2 })).toEqual({ items: [] });
  });

  it('OPS-5 id is the number, not the id GitHub gives beside it, and scope comes from the milestone itself', async () => {
    const answered = await listMilestones(replay([list(1, 100, [{ ...milestone(3, '1.2', 'closed'), due_on: '2026-12-15T08:00:00Z', url: 'https://github-api.example.test/repos/Acme/Website/milestones/3' }])]).ctx, ARGS);
    expect(answered.items).toEqual([{ id: '3', title: '1.2', state: 'closed', open: false, due_on: '2026-12-15T08:00:00Z', scope: 'Acme/Website' }]);
  });

  it('PRC-5 ids are read one by one, filtered by state, and cut into pages; without a page size all fit one page and no cursor is answered', async () => {
    const three = (): RecordedExchange[] => [answer('GET', '/milestones/1', 200, milestone(1, 'a')), answer('GET', '/milestones/2', 200, milestone(2, 'b', 'closed')), answer('GET', '/milestones/3', 200, milestone(3, 'c')), answer('GET', '/milestones/9', 404)];
    const args = { ...ARGS, ids: ['1', '2', '3', '9'] };
    const all = await listMilestones(replay(three()).ctx, args);
    expect(idsOf(all.items)).toEqual(['1', '2', '3']);
    expect(all).not.toHaveProperty('nextCursor');
    const first = await listMilestones(replay(three()).ctx, { ...args, open: true, page_size: 1 });
    expect([idsOf(first.items), first.nextCursor]).toEqual([['1'], '2']);
    const second = await listMilestones(replay(three()).ctx, { ...args, open: true, page_size: 1, cursor: '2' });
    expect(idsOf(second.items)).toEqual(['3']);
    expect(second).not.toHaveProperty('nextCursor');
  });

  it('SEC-3 a failed or malformed answer fails the read', async () => {
    await expect(listMilestones(replay([{ ...list(1, 100, null), response: { status: 403 } }]).ctx, ARGS)).rejects.toThrow(new Error('milestone list failed (http_status 403)'));
    await expect(listMilestones(replay([list(1, 100, [{ number: 1 }])]).ctx, ARGS)).rejects.toThrow('invalid');
    await expect(listMilestones(replay([answer('GET', '/milestones/1', 200, milestone(2, 'b'))]).ctx, { ...ARGS, ids: ['1'] })).rejects.toThrow('invalid');
  });
});
