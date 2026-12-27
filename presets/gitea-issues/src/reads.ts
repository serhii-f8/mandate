// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code reads `search_issues`, `get_issues` and `list_milestones` (OPS-5, OPS-6). Code, not
 * declarative reads: the `scope` argument is two path segments, the profile's `id` and `open`
 * are Gitea's `number` and `state` under other names and types, labels arrive as objects but are
 * compared as names, and Gitea answers more than was asked for in three places, which is checked
 * here: it drops a label name or a milestone title it does not know from a filter, and two of its
 * lookups fall back to something else (a milestone ID for a title, a title for an ID). Errors name
 * the response code and status only, never upstream text (SEC-3, SEC-5).
 */
import type { CodeContext, CodeHttpResponse, CodeReadResult, WriteRecord } from '@mandate/connector-sdk';
import { parseGetManyArgs, parseMilestonesArgs, parseSearchArgs } from './args.js';
import { type GiteaIssue, type GiteaMilestone, isPullRequest, repoPath, toIssue, toMilestone } from './issue.js';

function failure(what: string, res: Extract<CodeHttpResponse, { ok: false }>): Error {
  return new Error(`${what} failed (${res.code}${res.status === undefined ? '' : ` ${String(res.status)}`})`);
}

/** Exactly the adapter's answer for something that does not exist (F3). */
function notFound(res: Extract<CodeHttpResponse, { ok: false }>): boolean {
  return res.code === 'http_status' && res.status === 404;
}

/** The issue, undefined for a pull request; a malformed issue throws rather than vanish from the read. */
function issueOrSkip(raw: unknown, what: string): GiteaIssue | undefined {
  if (isPullRequest(raw)) return undefined;
  const issue = toIssue(raw);
  if (issue === undefined) throw new Error(`${what}: invalid issue in response`);
  return issue;
}

/** Gitea's `max_response_items`: the most milestones one lookup of a title can answer. */
const LOOKUP_PAGE = 50;

/**
 * Throws when more than one milestone of the repository has exactly this title. Gitea's issue
 * list matches a title to the first such milestone only, so the search would answer the issues
 * of one of them and look complete. One request; `name` matches inside a title, so the answer is
 * compared again. Beyond 50 milestones whose title contains the text, a second one may go unseen.
 */
async function refuseAmbiguousTitle(ctx: CodeContext, base: string, title: string): Promise<void> {
  const res = await ctx.http.send({ method: 'GET', path: `${base}/milestones`, query: { state: 'all', name: title, page: 1, limit: LOOKUP_PAGE } });
  if (!res.ok) throw failure('milestone lookup', res);
  if (!Array.isArray(res.json)) throw new Error('milestone lookup: invalid response');
  const same = (res.json as unknown[]).filter((raw) => milestoneOrThrow(raw).title === title);
  if (same.length > 1) throw new Error('issue search: more than one milestone has this title');
}

/**
 * `GET /repos/{owner}/{repo}/issues`; no `total`, since the count is only in a header. With
 * `milestone`, the first page is preceded by one lookup of the title.
 */
export async function searchIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseSearchArgs(args);
  // Once per walk: every walk starts at the first page.
  if (a.milestone !== undefined && a.page === 1) await refuseAmbiguousTitle(ctx, repoPath(a.repo), a.milestone);
  const query: Record<string, string | number> = { state: a.state, type: 'issues', page: a.page, limit: a.pageSize };
  if (a.labels !== undefined && a.labels.length > 0) query.labels = a.labels.join(',');
  if (a.milestone !== undefined) query.milestones = a.milestone;
  if (a.q !== undefined) query.q = a.q;
  const res = await ctx.http.send({ method: 'GET', path: `${repoPath(a.repo)}/issues`, query });
  if (!res.ok) throw failure('issue search', res);
  if (!Array.isArray(res.json)) throw new Error('issue search: invalid response');
  const items: WriteRecord[] = [];
  for (const raw of res.json as unknown[]) {
    const issue = issueOrSkip(raw, 'issue search');
    if (issue === undefined) continue;
    // Gitea matches `milestones` by title, then by ID, and drops a value that is neither, which
    // answers every issue. Only an issue whose milestone has the title asked for is an answer.
    if (a.milestone !== undefined && issue.milestone !== a.milestone) continue;
    // Gitea answers the issues that have all the label names it knows and drops a name it does
    // not know, down to no filter at all. Only an issue that has every name asked for is an answer.
    if (a.labels !== undefined && !a.labels.every((name) => issue.labels.includes(name))) continue;
    // The text of an issue is a field of `issues.get_many` only.
    const found: Record<string, unknown> = { ...issue };
    delete found.body;
    items.push(found);
  }
  return { items };
}

/** One `GET /repos/{owner}/{repo}/issues/{n}` per ID, in order; a 404 or a pull request is omitted. */
export async function getIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseGetManyArgs(args);
  const base = repoPath(a.repo);
  const items: WriteRecord[] = [];
  for (const id of a.ids) {
    // A decimal string, checked: it needs no encoding.
    const res = await ctx.http.send({ method: 'GET', path: `${base}/issues/${id}` });
    if (!res.ok) {
      if (notFound(res)) continue;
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

function milestoneOrThrow(raw: unknown): GiteaMilestone {
  const milestone = toMilestone(raw);
  if (milestone === undefined) throw new Error('milestone read: invalid milestone in response');
  return milestone;
}

/**
 * The milestones of one repository. Without `ids`: one page of `GET /repos/{owner}/{repo}/milestones`.
 * With `ids`: one `GET …/milestones/{id}` per ID, in order, the state filter applied to what was
 * read, and the page cut from what is left, so no page is empty before the last. A milestone's answer names no repository, so `scope` of a record is the scope
 * that was asked: the path is what ties the milestone to it.
 */
export async function listMilestones(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseMilestonesArgs(args);
  const base = `${repoPath(a.repo)}/milestones`;
  const items: WriteRecord[] = [];
  if (a.ids === undefined) {
    // Always sent: Gitea's own default is `open`, the profile's is both.
    const res = await ctx.http.send({ method: 'GET', path: base, query: { state: a.state, page: a.page, limit: a.pageSize } });
    if (!res.ok) throw failure('milestone list', res);
    if (!Array.isArray(res.json)) throw new Error('milestone list: invalid response');
    for (const raw of res.json as unknown[]) items.push({ ...milestoneOrThrow(raw), scope: a.repo.scope });
    return { items };
  }
  const first = (a.page - 1) * a.pageSize;
  // Fewer IDs than the pages before this one hold: nothing can be here, so nothing is asked.
  if (a.ids.length <= first) return { items };
  for (const id of a.ids) {
    const res = await ctx.http.send({ method: 'GET', path: `${base}/${id}` });
    if (!res.ok) {
      if (notFound(res)) continue;
      throw failure('milestone read', res);
    }
    const milestone = milestoneOrThrow(res.json);
    // Gitea looks `{id}` up as an ID and then as a title. A milestone found by its title is not
    // the one that was asked for: the ID asked for does not exist.
    if (milestone.id !== id) continue;
    if (a.state !== 'all' && milestone.state !== a.state) continue;
    items.push({ ...milestone, scope: a.repo.scope });
  }
  return { items: items.slice(first, first + a.pageSize) };
}
