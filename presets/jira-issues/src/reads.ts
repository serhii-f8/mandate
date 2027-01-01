// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The three reads (OPS-5, PSET-14). Code, because a filter is a JQL text, names have to be looked up
 * and no answer has the profile's fields. A failed request, or an answer of another shape than
 * documented, throws: a read never answers less than it found as if that were all. The message names
 * the request, the adapter's code and the status, nothing of the answer (SEC-3).
 */
import type { CodeContext, CodeReadResult } from '@mandate/connector-sdk';
import { isKeyOf, parseGetManyArgs, parseMilestonesArgs, parseSearchArgs, type SearchArgs } from './args.js';
import { all, API, type Issue, ISSUE_FIELDS, isRecord, milestoneState, toIssue } from './issue.js';
import { type FailedResponse, type Lookup, readProject, readStatusIds, readVersions } from './lookup.js';

/** Pages without a match read past in one call; each is a request, and a read has sixty seconds. */
const MAX_EMPTY_PAGES = 10;

function failed(what: string, res: FailedResponse): Error {
  return new Error(`${what} failed (${res.code}${res.status === undefined ? '' : ` ${String(res.status)}`})`);
}

function found<T>(what: string, invalid: string, lookup: Lookup<T>): T {
  if (lookup.ok) return lookup.value;
  throw lookup.why === 'invalid' ? new Error(`${what}: ${invalid}`) : failed(what, lookup.why);
}

/** The parameter `site_url` without a trailing slash; undefined when it is empty. */
function siteOf(ctx: CodeContext): string | undefined {
  const value = ctx.params?.site_url;
  if (value === undefined || value === '') return undefined;
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined || !/^https?:$/.test(url.protocol) || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('the parameter site_url is not the address of a site');
  }
  return url.href.replace(/\/+$/, '');
}

/** A JQL string: quoted, so nothing in it is read as JQL. */
function quoted(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

interface Filter {
  readonly jql: string;
  readonly matches: (issue: Issue) => boolean;
}

/** The query of a search; undefined when a name it needs does not exist, so nothing can match. */
async function filterOf(ctx: CodeContext, a: SearchArgs): Promise<Filter | undefined> {
  const clauses = [`project = ${quoted(a.scope)}`];
  if (a.open !== undefined) clauses.push(`statusCategory ${a.open ? '!=' : '='} Done`);
  if (a.state !== undefined) {
    const ids = found('status list', 'invalid response', await readStatusIds(ctx, a.scope, a.state));
    if (ids.length === 0) return undefined;
    clauses.push(`status in (${ids.join(', ')})`);
  }
  let versionId: string | undefined;
  if (a.milestone !== undefined) {
    // By ID: a name that is a number could be taken for the ID of another version.
    versionId = found('version list', 'invalid version', await readVersions(ctx, a.scope)).find((v) => v.name === a.milestone)?.id;
    if (versionId === undefined) return undefined;
    clauses.push(`fixVersion = ${versionId}`);
  }
  for (const label of a.labels) clauses.push(`labels = ${quoted(label)}`);
  // A phrase of the text search is quoted inside the JQL string.
  if (a.phrase !== undefined) clauses.push(`summary ~ ${quoted(`"${a.phrase}"`)}`);
  return {
    jql: `${clauses.join(' AND ')} ORDER BY created DESC`,
    // The search index follows a change with a delay, while the fields of the answer may be newer.
    matches: (issue) =>
      (a.open === undefined || issue.record.open === a.open) &&
      (a.state === undefined || issue.record.state === a.state) &&
      (versionId === undefined || issue.versions.some((v) => v.id === versionId)) &&
      a.labels.every((label) => issue.record.labels.includes(label)),
  };
}

/** The issues of one page and the token of the next; no token means Jira said this is the last one. */
function pageOf(json: unknown, site: string | undefined): { readonly issues: readonly Issue[]; readonly next?: string } {
  if (!isRecord(json) || !Array.isArray(json.issues)) throw new Error('issue search: invalid response');
  const issues = all(json.issues, (raw) => toIssue(raw, site === undefined ? {} : { site }));
  if (issues === undefined) throw new Error('issue search: invalid issue');
  const { isLast, nextPageToken: next = null } = json;
  if (isLast === true) return { issues };
  if (next === null && isLast !== false) return { issues };
  // "Not the last page" without a way on would end a walk early and look complete.
  if (typeof next !== 'string' || next === '') throw new Error('issue search: invalid response');
  return { issues, next };
}

/** `GET /search/jql`, a page per call. The length of a page says nothing: Jira may answer fewer issues than asked for. */
export async function searchIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseSearchArgs(args);
  const site = siteOf(ctx);
  const filter = await filterOf(ctx, a);
  if (filter === undefined) {
    // On a later page the name was there before: an empty answer would end the walk as if it were complete.
    if (a.cursor !== undefined) throw new Error('issue search: a name this walk filters by is gone');
    return { items: [] };
  }
  let token = a.cursor;
  for (let page = 1; ; page += 1) {
    const query = { jql: filter.jql, fields: ISSUE_FIELDS.join(','), maxResults: a.pageSize, ...(token === undefined ? {} : { nextPageToken: token }) };
    const res = await ctx.http.send({ method: 'GET', path: `${API}/search/jql`, query });
    if (!res.ok) throw failed('issue search', res);
    const { issues, next } = pageOf(res.json, site);
    // The former key of a renamed project still finds it, and its issues have another scope now.
    if (issues.some((issue) => issue.projectKey !== a.scope)) throw new Error('issue search: an issue of another project');
    const items = issues.filter(filter.matches).map((issue) => issue.record);
    if (next === undefined) return { items };
    if (items.length > 0 || page >= MAX_EMPTY_PAGES) return { items, nextCursor: next };
    token = next;
  }
}

/** `POST /issue/bulkfetch`: it reads the issues themselves, not the search index, so a write is seen at once. */
export async function getIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseGetManyArgs(args);
  const site = siteOf(ctx);
  const keys = a.ids.filter((id) => isKeyOf(id, a.scope));
  if (keys.length === 0) return { items: [] };
  const body = { issueIdsOrKeys: keys, fields: [...ISSUE_FIELDS, ...(a.body ? ['description'] : [])], ...(a.nextStates ? { expand: ['transitions'] } : {}) };
  const res = await ctx.http.send({ method: 'POST', path: `${API}/issue/bulkfetch`, body });
  if (!res.ok) throw failed('issue read', res);
  if (!isRecord(res.json) || !Array.isArray(res.json.issues)) throw new Error('issue read: invalid response');
  const { issueErrors = [] } = res.json;
  // An unknown key is no error here; these are issues Jira has and could not load this time.
  if (!Array.isArray(issueErrors) || issueErrors.length > 0) throw new Error('issue read: Jira could not load every issue');
  const issues = all(res.json.issues, (raw) => toIssue(raw, { ...(site === undefined ? {} : { site }), body: a.body, nextStates: a.nextStates }));
  if (issues === undefined) throw new Error('issue read: invalid issue');
  // A moved issue is found by its former key and answers its new one, which nobody asked for.
  const byKey = new Map(issues.filter((i) => i.projectKey === a.scope).map((i) => [i.key, i.record]));
  return { items: keys.flatMap((key) => byKey.get(key) ?? []) };
}

/** `GET /project/{key}/versions`: the whole list, filtered and cut into pages here. */
export async function listMilestones(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseMilestonesArgs(args);
  const project = found('project read', 'invalid response', await readProject(ctx, a.scope));
  // A version names its project by ID only, so this is where the scope of the records comes from.
  if (project.key !== a.scope) throw new Error('project read: the project has another key');
  const versions = found('version list', 'invalid version', await readVersions(ctx, a.scope));
  if (versions.some((v) => v.projectId !== project.id)) throw new Error('version list: invalid version');
  const chosen = a.ids === undefined ? versions : a.ids.flatMap((id) => versions.find((v) => v.id === id) ?? []);
  const matching = chosen.filter((v) => (a.open === undefined || v.released !== a.open) && (a.state === undefined || milestoneState(v) === a.state));
  const end = a.offset + a.pageSize;
  const items = matching.slice(a.offset, end).map((v) => ({ id: v.id, title: v.name, state: milestoneState(v), open: !v.released, due_on: v.releaseDate, scope: project.key }));
  return { items, ...(end < matching.length ? { nextCursor: String(end) } : {}) };
}
