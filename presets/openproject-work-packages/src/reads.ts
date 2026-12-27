// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code reads `search_issues`, `get_issues` and `search_milestones` (OPS-5, OPS-6). Code, not a
 * declarative read, because OpenProject answers HAL+JSON whose names are not the profile's: the
 * title is `subject`, the state is the title of `_links.status`, the milestone is in
 * `_links.targetVersions`, an ID is a number, `open` is the opposite of the status's `isClosed`,
 * and a list is in `_embedded.elements`. Errors name the response code and status only, never
 * upstream text (SEC-3, SEC-5).
 */
import type { CodeContext, CodeReadResult, WriteRecord } from '@mandate/connector-sdk';
import { parseGetManyArgs, parseMilestoneArgs, parseSearchArgs } from './args.js';
import { elementsOf, failure, isNotFound, type Milestone, type Status, toIssue, toSearched } from './hal.js';
import { listMilestones, listStatuses, listVersions, named } from './lookups.js';

const EMPTY: CodeReadResult = { items: [], total: 0 };
/** Newest first by ID: an order that does not change when a work package is edited. */
const SORT = '[["id","desc"]]';

type Filter = Readonly<Record<string, { readonly operator: string; readonly values: readonly string[] }>>;

/**
 * `GET /api/v3/work_packages` with OpenProject's filters. A status or version name that nothing
 * has yields an empty result without asking for work packages. With a scope, a work package of
 * another project in the answer fails the read instead of being returned.
 *
 * `open`. As an argument it is OpenProject's own status filter: operator `o` (the status is not a
 * closed one) or `c` (it is). Together with `state` the statuses of that name are kept that are
 * open or closed as asked, because OpenProject does not combine two status filters. As a field it
 * needs the status list: an element of the list of work packages links its status and does not
 * embed it. The list is read once per call, and only when `open` is among the fields asked for (or
 * `state` needs it anyway), so a search that does not return `open` sends no further request.
 */
export async function searchIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseSearchArgs(args);
  let statuses: readonly Status[] | undefined;
  if (a.state !== undefined || a.wantsOpen) {
    const listed = await listStatuses(ctx);
    if (!listed.ok) throw failure('status list', listed.res);
    statuses = listed.list;
  }
  const filters: Filter[] = [];
  // The project filter matches the project itself, not its subprojects.
  if (a.scope !== undefined) filters.push({ project: { operator: '=', values: [a.scope] } });
  if (a.state !== undefined) {
    // `statuses` was read above for a state.
    const ids = named(statuses ?? [], a.state)
      .filter((s) => a.open === undefined || s.isClosed !== a.open)
      .map((s) => String(s.id));
    if (ids.length === 0) return EMPTY;
    filters.push({ status: { operator: '=', values: ids } });
  } else if (a.open !== undefined) {
    filters.push({ status: { operator: a.open ? 'o' : 'c', values: [] } });
  } else {
    // Without a status filter OpenProject returns open work packages only.
    filters.push({ status: { operator: '*', values: [] } });
  }
  if (a.milestone !== undefined) {
    const versions = await listVersions(ctx, a.scope);
    if (!versions.ok) throw failure('version list', versions.res);
    // Without a scope several projects may each have a version of this name.
    const ids = named(versions.list, a.milestone).map((v) => String(v.id));
    if (ids.length === 0) return EMPTY;
    filters.push({ version: { operator: '=', values: ids } });
  }
  if (a.q !== undefined) filters.push({ search: { operator: '**', values: [a.q] } });
  const res = await ctx.http.send({
    method: 'GET',
    path: '/api/v3/work_packages',
    query: { filters: JSON.stringify(filters), sortBy: SORT, offset: a.page, pageSize: a.pageSize },
  });
  if (!res.ok) throw failure('work package search', res);
  const collection = elementsOf(res.json);
  if (collection === undefined) throw new Error('work package search: invalid response');
  const closed = statuses === undefined ? undefined : new Map(statuses.map((s) => [s.href, s.isClosed]));
  const items: WriteRecord[] = [];
  for (const raw of collection.elements) {
    const issue = toSearched(raw, closed);
    if (issue === undefined) throw new Error('work package search: invalid work package in response');
    // Not a malformed answer: the work package is sound and its status is one the list read before does not hold.
    if (issue === 'unknown_status') throw new Error('work package search: a work package has a status that the status list does not have');
    if (a.scope !== undefined && issue.scope !== a.scope) throw new Error('work package search: work package of another project in response');
    if (a.open !== undefined && issue.open !== undefined && issue.open !== a.open) throw new Error('work package search: a work package in the response is not open as asked');
    items.push({ ...issue });
  }
  return { items, total: collection.total };
}

/**
 * One `GET /api/v3/work_packages/{id}` per ID, in order. A 404 (unknown, or not visible to the
 * token) is omitted, and so is a work package of another project than the scope. OpenProject's id
 * filter is not used: one unknown ID fails the whole list with a 400. A work package read on its
 * own embeds its status, which is where `open` comes from.
 */
export async function getIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseGetManyArgs(args);
  const items: WriteRecord[] = [];
  for (const id of a.ids) {
    // The ID is a decimal string checked in args.ts, so the path needs no encoding.
    const res = await ctx.http.send({ method: 'GET', path: `/api/v3/work_packages/${id}` });
    if (!res.ok) {
      if (isNotFound(res)) continue;
      throw failure('work package read', res);
    }
    const issue = toIssue(res.json);
    // An answer for another ID would be keyed to the wrong target by core.
    if (issue?.id !== id) throw new Error('work package read: invalid work package in response');
    if (a.scope !== undefined && issue.scope !== a.scope) continue;
    items.push({ ...issue });
  }
  return { items };
}

/**
 * The versions of `GET /api/v3/projects/{id}/versions` or `GET /api/v3/versions`: the whole list in
 * one answer, which OpenProject does not page and cannot filter by status. So `state`, `open` and
 * `ids` are applied here. With `ids` the versions come back in the order asked, and an ID the list
 * does not have is left out.
 */
export async function searchMilestones(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseMilestoneArgs(args);
  const versions = await listMilestones(ctx, a.scope);
  if (!versions.ok) throw failure('version list', versions.res);
  const wanted = (v: Milestone): boolean => (a.state === undefined || v.state === a.state) && (a.open === undefined || v.open === a.open);
  const byId = new Map(versions.list.map((v) => [v.id, v]));
  const chosen = a.ids === undefined ? versions.list : a.ids.flatMap((id) => byId.get(id) ?? []);
  return { items: chosen.filter(wanted).map((v) => ({ ...v })) };
}
