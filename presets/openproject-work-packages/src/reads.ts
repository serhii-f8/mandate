// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code reads `search_issues`, `get_issues` and `search_milestones` (OPS-5, OPS-6). Code, not a
 * declarative read, because OpenProject answers HAL+JSON whose names are not the profile's: the
 * title is `subject`, the state is the title of `_links.status`, the milestone is in
 * `_links.targetVersions`, and a list is in `_embedded.elements`. Errors name the response code and
 * status only, never upstream text (SEC-3, SEC-5).
 */
import type { CodeContext, CodeReadResult, WriteRecord } from '@mandate/connector-sdk';
import { parseGetManyArgs, parseMilestoneArgs, parseSearchArgs } from './args.js';
import { elementsOf, failure, isNotFound, toIssue } from './hal.js';
import { listMilestones, listStatuses, listVersions, named } from './lookups.js';

const EMPTY: CodeReadResult = { items: [], total: 0 };
/** Newest first by ID: an order that does not change when a work package is edited. */
const SORT = '[["id","desc"]]';

type Filter = Readonly<Record<string, { readonly operator: string; readonly values: readonly string[] }>>;

/**
 * `GET /api/v3/work_packages` with OpenProject's filters. A status or version name that nothing
 * has yields an empty result without asking for work packages. With a scope, a work package of
 * another project in the answer fails the read instead of being returned.
 */
export async function searchIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseSearchArgs(args);
  const filters: Filter[] = [];
  // The project filter matches the project itself, not its subprojects.
  if (a.scope !== undefined) filters.push({ project: { operator: '=', values: [a.scope] } });
  if (a.state === undefined) {
    // Without a status filter OpenProject returns open work packages only.
    filters.push({ status: { operator: '*', values: [] } });
  } else {
    const statuses = await listStatuses(ctx);
    if (!statuses.ok) throw failure('status list', statuses.res);
    const ids = named(statuses.list, a.state).map((s) => String(s.id));
    if (ids.length === 0) return EMPTY;
    filters.push({ status: { operator: '=', values: ids } });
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
  const items: WriteRecord[] = [];
  for (const raw of collection.elements) {
    const issue = toIssue(raw);
    if (issue === undefined) throw new Error('work package search: invalid work package in response');
    if (a.scope !== undefined && issue.scope !== a.scope) throw new Error('work package search: work package of another project in response');
    items.push({ ...issue });
  }
  return { items, total: collection.total };
}

/**
 * One `GET /api/v3/work_packages/{id}` per ID, in order. A 404 (unknown, or not visible to the
 * token) is omitted, and so is a work package of another project than the scope. OpenProject's id
 * filter is not used: one unknown ID fails the whole list with a 400.
 */
export async function getIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseGetManyArgs(args);
  const items: WriteRecord[] = [];
  for (const id of a.ids) {
    const res = await ctx.http.send({ method: 'GET', path: `/api/v3/work_packages/${String(id)}` });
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

/** The versions of `GET /api/v3/projects/{id}/versions` or `GET /api/v3/versions`, optionally of one state. */
export async function searchMilestones(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseMilestoneArgs(args);
  const versions = await listMilestones(ctx, a.scope);
  if (!versions.ok) throw failure('version list', versions.res);
  return { items: versions.list.filter((v) => a.state === undefined || v.state === a.state).map((v) => ({ ...v })) };
}
