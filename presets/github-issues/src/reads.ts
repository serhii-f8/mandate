// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code reads `search_issues`, `get_issues` and `list_milestones` (OPS-5, OPS-6). Code, not
 * declarative reads: the `scope` argument is two path segments, the profile's `id` and `open` are
 * GitHub's `number` and `state` under other names and types, a milestone is asked for by title and
 * filtered by number, and GitHub answers pull requests among the issues. Errors name the response
 * code and status only, never upstream text (SEC-3, SEC-5).
 *
 * Both lists page by cursor (PRC-5). The cursor is GitHub's page number, and a list ends on an empty
 * page only: GitHub does not promise that a page before the last is full, and the code sees no
 * response header, so GitHub's own `Link` cannot be followed.
 */
import type { CodeContext, CodeReadResult, WriteRecord } from '@mandate/connector-sdk';
import { parseGetManyArgs, parseMilestonesArgs, parseSearchArgs } from './args.js';
import { type GitHubIssue, type GitHubMilestone, isPullRequest, repoPath, toIssue, toMilestone } from './issue.js';
import { milestoneNumbers } from './lookup.js';
import { type FailedResponse, send } from './request.js';

/** The most pages of GitHub's issue list one page of the walk may read while it meets pull requests only. */
const MAX_SKIPPED_PAGES = 10;

function failure(what: string, res: FailedResponse): Error {
  return new Error(`${what} failed (${res.code}${res.status === undefined ? '' : ` ${String(res.status)}`})`);
}

/** The issue, undefined for a pull request; a malformed issue throws rather than vanish from the read. */
function issueOrSkip(raw: unknown, what: string): GitHubIssue | undefined {
  if (isPullRequest(raw)) return undefined;
  const issue = toIssue(raw);
  if (issue === undefined) throw new Error(`${what}: invalid issue in response`);
  return issue;
}

/** The number of the milestone with this title; undefined when none has it. Two that have it, or an unreadable list, throw. */
async function milestoneFilter(ctx: CodeContext, base: string, title: string): Promise<number | undefined> {
  const found = await milestoneNumbers(ctx, base);
  if (!found.ok) {
    if (found.why === 'invalid') throw new Error('milestone lookup: invalid response');
    if (found.why === 'too_long') throw new Error('milestone lookup: too many milestones');
    throw failure('milestone lookup', found.why);
  }
  const number = found.numbers.get(title);
  if (number === 'ambiguous') throw new Error('issue search: more than one milestone has this title');
  return number;
}

/**
 * `GET /repos/{owner}/{repo}/issues`, one page of it, or more while a page holds no issue that is an
 * answer: a page of pull requests only would be an empty page in the middle of the walk. After
 * `MAX_SKIPPED_PAGES` it answers no items and the cursor to go on from. With `milestone`, the title
 * is looked up before, on every page: a read keeps nothing from the one before it.
 */
export async function searchIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseSearchArgs(args);
  const base = repoPath(a.repo);
  const filter: Record<string, string | number> = { state: a.state, per_page: a.pageSize };
  if (a.labels !== undefined && a.labels.length > 0) filter.labels = a.labels.join(',');
  if (a.milestone !== undefined) {
    const number = await milestoneFilter(ctx, base, a.milestone);
    if (number === undefined) {
      // On a later page the title was there before: an empty answer would end the walk as if it were complete.
      if (a.page > 1) throw new Error('issue search: the milestone this walk filters by is gone');
      // No milestone has the title: nothing can match, and GitHub is not asked.
      return { items: [] };
    }
    filter.milestone = number;
  }
  const end = a.page + MAX_SKIPPED_PAGES;
  for (let page = a.page; page < end; page += 1) {
    const res = await send(ctx, { method: 'GET', path: `${base}/issues`, query: { ...filter, page } });
    if (!res.ok) throw failure('issue search', res);
    if (!Array.isArray(res.json)) throw new Error('issue search: invalid response');
    if (res.json.length === 0) return { items: [] };
    const items: WriteRecord[] = [];
    for (const raw of res.json as unknown[]) {
      const issue = issueOrSkip(raw, 'issue search');
      if (issue === undefined) continue;
      // GitHub's description does not say what an unknown name or a name in another case finds, so
      // the filters are applied once more: only an issue that has every name and the title is an answer.
      if (a.milestone !== undefined && issue.milestone !== a.milestone) continue;
      if (a.labels !== undefined && !a.labels.every((name) => issue.labels.includes(name))) continue;
      // The text of an issue is a field of `issues.get_many` only.
      const found: Record<string, unknown> = { ...issue };
      delete found.body;
      items.push(found);
    }
    if (items.length > 0) return { items, nextCursor: String(page + 1) };
  }
  return { items: [], nextCursor: String(end) };
}

/**
 * One `GET /repos/{owner}/{repo}/issues/{issue_number}` per ID, in order. Left out: a pull request,
 * a 404, and a 410, which GitHub answers for a deleted issue. A 301 (the issue was transferred, or
 * the repository moved) fails the read: the status does not say which.
 */
export async function getIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseGetManyArgs(args);
  const base = repoPath(a.repo);
  const items: WriteRecord[] = [];
  for (const id of a.ids) {
    // A decimal string, checked: it needs no encoding.
    const res = await send(ctx, { method: 'GET', path: `${base}/issues/${id}` });
    if (!res.ok) {
      if (res.code === 'http_status' && (res.status === 404 || res.status === 410)) continue;
      throw failure('issue read', res);
    }
    const issue = issueOrSkip(res.json, 'issue read');
    if (issue === undefined) continue;
    // An answer for another number would be keyed to the wrong target by core.
    if (issue.id !== id) throw new Error('issue read: invalid issue in response');
    items.push({ ...issue });
  }
  return { items };
}

function milestoneOrThrow(raw: unknown): GitHubMilestone {
  const milestone = toMilestone(raw);
  if (milestone === undefined) throw new Error('milestone read: invalid milestone in response');
  return milestone;
}

/**
 * The milestones of one repository. Without `ids`: one page of `GET /repos/{owner}/{repo}/milestones`.
 * With `ids`: one `GET …/milestones/{milestone_number}` per ID, in order, the state filter applied to
 * what was read, and the page cut from what is left. The default page holds more than `ids` may
 * name, so a read before a write never answers a cursor.
 */
export async function listMilestones(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseMilestonesArgs(args);
  const base = `${repoPath(a.repo)}/milestones`;
  const next = String(a.page + 1);
  if (a.ids === undefined) {
    // Always sent: GitHub's own default is `open`, the profile's is both.
    const res = await send(ctx, { method: 'GET', path: base, query: { state: a.state, per_page: a.pageSize, page: a.page } });
    if (!res.ok) throw failure('milestone list', res);
    if (!Array.isArray(res.json)) throw new Error('milestone list: invalid response');
    const items = (res.json as unknown[]).map((raw) => ({ ...milestoneOrThrow(raw) }));
    return items.length === 0 ? { items } : { items, nextCursor: next };
  }
  const found: WriteRecord[] = [];
  for (const id of a.ids) {
    const res = await send(ctx, { method: 'GET', path: `${base}/${id}` });
    if (!res.ok) {
      if (res.code === 'http_status' && res.status === 404) continue;
      throw failure('milestone read', res);
    }
    const milestone = milestoneOrThrow(res.json);
    if (milestone.id !== id) throw new Error('milestone read: invalid milestone in response');
    if (a.state !== 'all' && milestone.state !== a.state) continue;
    found.push({ ...milestone });
  }
  const end = a.page * a.pageSize;
  const items = found.slice(end - a.pageSize, end);
  return found.length > end ? { items, nextCursor: next } : { items };
}
