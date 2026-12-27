// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code reads `search_issues`, `get_issues` and `search_milestones` (OPS-5, OPS-6). Code, not a
 * declarative read, because the tracker profile's names are not GitLab's and a mapping can rename
 * neither a field nor an argument, nor translate a value: `id` is the `iid` as a string, `url` is
 * `web_url`, `body` is `description`, `milestone` is the title inside an object, `open` does not
 * exist upstream, and the arguments `q`, `page_size`, `ids` and `open` are `search`, `per_page`,
 * `iids` and a `state`. Every request path is built from the scope argument; nothing GitLab
 * answered goes into a request.
 */
import type { CodeContext, CodeReadResult, WriteRecord } from '@mandate/connector-sdk';
import { MAX_PAGE_SIZE, parseGetManyArgs, parseMilestoneArgs, parseSearchArgs } from './args.js';
import { failure, projectOf, projectPath, toIssue, toMilestone } from './gitlab.js';

type Normalised = { readonly projectId: number; readonly record: WriteRecord } | undefined;

/** The records of a list answer. A record of another project fails the read instead of being returned (POL-2). */
function recordsOf(json: unknown, what: string, noun: string, projectId: number, normalise: (raw: unknown) => Normalised): WriteRecord[] {
  if (!Array.isArray(json)) throw new Error(`${what}: invalid response`);
  const items: WriteRecord[] = [];
  for (const raw of json as unknown[]) {
    const found = normalise(raw);
    if (found === undefined) throw new Error(`${what}: invalid ${noun} in response`);
    if (found.projectId !== projectId) throw new Error(`${what}: ${noun} of another project in response`);
    items.push(found.record);
  }
  return items;
}

/**
 * `GET /api/v4/projects/{scope}/issues`, newest first. Without a state GitLab answers every state.
 * `labels` must all be on an issue. GitLab gives the total only in a response header, which a code
 * operation does not see, so none is returned: an empty page ends a walk.
 */
export async function searchIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseSearchArgs(args);
  const project = await projectOf(ctx, a.scope);
  const res = await ctx.http.send({
    method: 'GET',
    path: `${projectPath(a.scope)}/issues`,
    query: {
      ...(a.q === undefined ? {} : { search: a.q }),
      ...(a.state === undefined ? {} : { state: a.state }),
      ...(a.labels === undefined ? {} : { labels: a.labels.join(',') }),
      ...(a.milestone === undefined ? {} : { milestone: a.milestone }),
      ...(a.ids === undefined ? {} : { iids: a.ids.join(',') }),
      ...(a.page === undefined ? {} : { page: a.page }),
      per_page: a.pageSize,
    },
  });
  if (!res.ok) throw failure('issue search', res);
  return { items: recordsOf(res.json, 'issue search', 'issue', project.id, (raw) => toIssue(raw, a.scope, project, false)) };
}

/**
 * The issues with the asked numbers, in the order asked, with `body`. One request: at most 100
 * numbers are taken and a page holds 100. A number the project does not have is left out, as
 * GitLab leaves it out; an issue that was not asked for fails the read, because core would key it
 * to a target.
 */
export async function getIssues(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseGetManyArgs(args);
  const project = await projectOf(ctx, a.scope);
  const res = await ctx.http.send({ method: 'GET', path: `${projectPath(a.scope)}/issues`, query: { iids: a.ids.join(','), per_page: MAX_PAGE_SIZE } });
  if (!res.ok) throw failure('issue read', res);
  const found = new Map<unknown, WriteRecord>();
  for (const record of recordsOf(res.json, 'issue read', 'issue', project.id, (raw) => toIssue(raw, a.scope, project, true))) found.set(record.id, record);
  for (const id of found.keys()) if (!a.ids.some((asked) => asked === id)) throw new Error('issue read: an issue that was not asked for in response');
  const items: WriteRecord[] = [];
  for (const id of a.ids) {
    const record = found.get(id);
    if (record !== undefined) items.push(record);
  }
  return { items };
}

/**
 * `GET /api/v4/projects/{scope}/milestones`: the project's own milestones, not those of its
 * groups, whose numbers count separately and which this project's path cannot close.
 */
export async function searchMilestones(ctx: CodeContext, args: unknown): Promise<CodeReadResult> {
  const a = parseMilestoneArgs(args);
  const project = await projectOf(ctx, a.scope);
  const res = await ctx.http.send({
    method: 'GET',
    path: `${projectPath(a.scope)}/milestones`,
    query: {
      ...(a.state === undefined ? {} : { state: a.state }),
      ...(a.ids === undefined ? {} : { iids: a.ids.join(',') }),
      ...(a.page === undefined ? {} : { page: a.page }),
      per_page: a.pageSize,
    },
  });
  if (!res.ok) throw failure('milestone list', res);
  return { items: recordsOf(res.json, 'milestone list', 'milestone', project.id, (raw) => toMilestone(raw, a.scope, project)) };
}
