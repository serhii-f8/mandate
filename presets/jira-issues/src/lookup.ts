// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The requests more than one operation makes (OPS-5). Of a failed answer the code sees the adapter's
 * code and the status only, no header and no body. A project's lists of versions and statuses are
 * one answer each, whole by Jira's documentation, so there is no page to miss.
 */
import type { CodeContext, CodeHttpResponse } from '@mandate/connector-sdk';
import { isDecimal } from './args.js';
import { all, API, isRecord, type NamedId, toNamedId, toVersion, type Version } from './issue.js';

export type FailedResponse = Extract<CodeHttpResponse, { ok: false }>;

/** What a request found, or why it found nothing: the failed answer, or an answer of another shape. */
export type Lookup<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly why: FailedResponse | 'invalid' };

async function get<T>(ctx: CodeContext, path: string, convert: (json: unknown) => T | undefined, query?: Readonly<Record<string, string>>): Promise<Lookup<T>> {
  const res = await ctx.http.send({ method: 'GET', path: `${API}${path}`, ...(query === undefined ? {} : { query }) });
  if (!res.ok) return { ok: false, why: res };
  const value = convert(res.json);
  return value === undefined ? { ok: false, why: 'invalid' } : { ok: true, value };
}

/** The key and the ID a project has now: Jira also answers to a key the project had before. */
export function readProject(ctx: CodeContext, scope: string): Promise<Lookup<{ readonly id: string; readonly key: string }>> {
  return get(ctx, `/project/${scope}`, (json) => (isRecord(json) && isDecimal(json.id) && typeof json.key === 'string' ? { id: json.id, key: json.key } : undefined));
}

export function readVersions(ctx: CodeContext, scope: string): Promise<Lookup<Version[]>> {
  return get(ctx, `/project/${scope}/versions`, (json) => all(json, toVersion));
}

export function readVersion(ctx: CodeContext, id: string): Promise<Lookup<Version>> {
  return get(ctx, `/version/${id}`, toVersion);
}

/** The IDs of the project's statuses with exactly this name. Each issue type has its own list, and two may have different statuses of one name. */
export function readStatusIds(ctx: CodeContext, scope: string, name: string): Promise<Lookup<string[]>> {
  return get(ctx, `/project/${scope}/statuses`, (json) => {
    const lists = all(json, (type) => (isRecord(type) ? all(type.statuses, toNamedId) : undefined));
    const ids = lists?.flat().filter((s) => s.name === name).map((s) => s.id);
    return ids?.every(isDecimal) === true ? [...new Set(ids)] : undefined;
  });
}

/** What a writer has to know about an issue before it sends anything. */
export interface IssueNow {
  readonly state: string;
  readonly versions: readonly NamedId[];
}

/**
 * The issue as it is now; `elsewhere` when it is not this issue of this project (POL-2). Jira finds
 * a moved issue by the key it had before, so the key of the path alone does not say which project
 * is written to.
 */
export function readIssueNow(ctx: CodeContext, scope: string, key: string): Promise<Lookup<IssueNow | 'elsewhere'>> {
  return get(
    ctx,
    `/issue/${key}`,
    (json) => {
      if (!isRecord(json) || !isRecord(json.fields)) return undefined;
      const { project, status, fixVersions } = json.fields;
      const versions = all(fixVersions, toNamedId);
      if (!isRecord(project) || !isRecord(status) || typeof status.name !== 'string' || versions === undefined) return undefined;
      return json.key === key && project.key === scope ? { state: status.name, versions } : 'elsewhere';
    },
    { fields: 'project,status,fixVersions' },
  );
}
