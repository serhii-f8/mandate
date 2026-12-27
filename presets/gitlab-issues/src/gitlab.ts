// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What the code operations share: the project segment of a request path, GitLab's issue and
 * milestone as the tracker profile names their fields, and how a failed request becomes an
 * outcome. Upstream content is data (SEC-5): only the fields named here are read, each with its
 * type checked, and an answer that does not have them fails the operation instead of being
 * guessed at. Errors name a response code and status only, never upstream text (SEC-3).
 */
import type { CodeContext, CodeHttpResponse, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';

type Failed = Extract<CodeHttpResponse, { ok: false }>;

const RETRIABLE_CODES: ReadonlySet<string> = new Set(['timeout', 'network', 'busy']);
const DECIMAL = /^[1-9][0-9]{0,9}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Rate limits, server errors and transport trouble are worth another attempt; anything else is not. */
export function isRetriable(res: Failed): boolean {
  if (res.status !== undefined && (res.status === 429 || res.status >= 500)) return true;
  return RETRIABLE_CODES.has(res.code);
}

/** The outcome of a record that a failed request stopped. */
export function outcomeOf(res: Failed): 'failed' | 'retriable' {
  return isRetriable(res) ? 'retriable' : 'failed';
}

/** The outcome of a record's own write: a 2xx has landed, also one the client could not read; core's verify read decides. */
export function writeOutcome(res: CodeHttpResponse): RecordOutcome {
  return res.ok || res.code === 'invalid_response' ? 'ok' : outcomeOf(res);
}

/** An error for a failed read: the code and the status, nothing GitLab wrote. */
export function failure(what: string, res: Failed): Error {
  return new Error(`${what}: ${res.code}${res.status === undefined ? '' : ` ${String(res.status)}`}`);
}

/**
 * The path of a project. The scope is a decimal ID or a full path whose shape `isScope` checked;
 * a path's slashes are percent-encoded, as GitLab asks, so the scope is always one segment.
 */
export function projectPath(scope: string): string {
  return `/api/v4/projects/${encodeURIComponent(scope)}`;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/** A positive integer given as a number or as a decimal string, the way core passes target IDs. */
export function idOf(value: unknown): number | undefined {
  if (typeof value === 'string') return DECIMAL.test(value) ? Number(value) : undefined;
  return positiveInteger(value);
}

/** A project as GitLab answered it: its numeric ID, and its name in the form the scope has. */
export interface Project {
  readonly id: number;
  /**
   * What a record carries as `project` and a writer compares with the scope of its call: under a
   * path scope the `path_with_namespace` GitLab answered, under an ID scope undefined, and the
   * record then names the `project_id` of its own answer.
   */
  readonly path?: string;
}

/** The project of a scope could not be established; nothing else was sent. */
export class ProjectError extends Error {
  override readonly name = 'ProjectError';
}

/**
 * The project a scope names. A decimal scope is the ID. A path is asked for once
 * (`GET /projects/{path}`): GitLab resolves a path in any letter case, so the scope must be the
 * project's own `path_with_namespace`, character for character, or a `ProjectError` is thrown.
 * The ID is compared with the `project_id` of every record; it is never put into a request path.
 */
export async function projectOf(ctx: CodeContext, scope: string): Promise<Project> {
  if (DECIMAL.test(scope)) return { id: Number(scope) };
  const res = await ctx.http.send({ method: 'GET', path: projectPath(scope) });
  if (!res.ok) throw new ProjectError(failure('project read', res).message);
  const id = isRecord(res.json) ? positiveInteger(res.json.id) : undefined;
  if (id === undefined || !isRecord(res.json)) throw new ProjectError('project read: invalid response');
  const path = res.json.path_with_namespace;
  if (typeof path !== 'string' || path !== scope) throw new ProjectError("project read: the scope is not the project's own path");
  return { id, path };
}

/**
 * True when a record that core carried from its read belongs to the project of the call. The
 * record's `project` is what GitLab answered for it (see `Project`), so this fails for a record
 * that a read of another project produced, whatever its `scope` field, the argument echoed, says.
 */
export function ofProject(record: WriteRecord, scope: string): boolean {
  return record.project === scope;
}

const stringOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';

/** Compares two names by code point: an order that does not depend on the database's collation, nor on UTF-16 surrogates. */
function byCodePoint(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0) ?? 0);
  const y = Array.from(b, (c) => c.codePointAt(0) ?? 0);
  for (let i = 0; i < x.length && i < y.length; i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** The names in the order every read returns them: by code point. */
export function sorted(names: readonly string[]): string[] {
  return [...names].sort(byCodePoint);
}

/** True when the names are in the order `sorted` gives them. */
export function isSorted(names: readonly string[]): boolean {
  const order = sorted(names);
  return names.every((name, i) => name === order[i]);
}

/**
 * GitLab's issue as a record of the profile; undefined when a field the record is built from is
 * missing or of another type. `id` is the `iid`, as a string. `state` is `opened` or `closed`
 * and `open` says the same as a boolean; any other state is refused, so `open` is never a guess.
 * `milestone` is the title of the issue's one milestone, or null. `assignees` are usernames.
 * With `body`, the description is added (an issue without one has the empty string). `scope` is
 * the argument of the call, the value a grant compares; `project` is the project as GitLab
 * answered it (see `Project`), the value a writer compares.
 */
export function toIssue(raw: unknown, scope: string, project: Project, withBody: boolean): { readonly projectId: number; readonly record: WriteRecord } | undefined {
  if (!isRecord(raw)) return undefined;
  const iid = positiveInteger(raw.iid);
  const projectId = positiveInteger(raw.project_id);
  const { title, state, labels, milestone, assignees, updated_at, web_url, description, created_at, closed_at, due_date, confidential } = raw;
  if (iid === undefined || projectId === undefined || typeof title !== 'string') return undefined;
  if (state !== 'opened' && state !== 'closed') return undefined;
  if (!Array.isArray(labels) || !labels.every((l): l is string => typeof l === 'string')) return undefined;
  if (milestone !== null && milestone !== undefined && !(isRecord(milestone) && typeof milestone.title === 'string')) return undefined;
  if (!Array.isArray(assignees)) return undefined;
  const usernames: string[] = [];
  for (const assignee of assignees as unknown[]) {
    if (!isRecord(assignee) || typeof assignee.username !== 'string') return undefined;
    usernames.push(assignee.username);
  }
  if (typeof updated_at !== 'string' || typeof web_url !== 'string' || typeof created_at !== 'string') return undefined;
  if (!stringOrNull(closed_at) || !stringOrNull(due_date) || typeof confidential !== 'boolean') return undefined;
  if (withBody && !stringOrNull(description)) return undefined;
  return {
    projectId,
    record: {
      id: String(iid),
      title,
      state,
      open: state === 'opened',
      labels: sorted(labels),
      milestone: isRecord(milestone) && typeof milestone.title === 'string' ? milestone.title : null,
      assignees: usernames,
      updated_at,
      url: web_url,
      scope,
      project: project.path ?? String(projectId),
      created_at,
      closed_at,
      due_date,
      confidential,
      ...(withBody ? { body: typeof description === 'string' ? description : '' } : {}),
    },
  };
}

/**
 * GitLab's project milestone as a record of the profile; undefined when a field is missing or of
 * another type, or when it is a group's milestone (no `project_id`). `id` is the `iid`, the number
 * in the milestone's address, as a string; `global_id` is the ID GitLab's API takes in a path.
 * `state` is `active` or `closed` and `open` says the same as a boolean.
 */
export function toMilestone(raw: unknown, scope: string, project: Project): { readonly projectId: number; readonly record: WriteRecord } | undefined {
  if (!isRecord(raw)) return undefined;
  const iid = positiveInteger(raw.iid);
  const globalId = positiveInteger(raw.id);
  const projectId = positiveInteger(raw.project_id);
  const { title, state, due_date } = raw;
  if (iid === undefined || globalId === undefined || projectId === undefined || typeof title !== 'string') return undefined;
  if (state !== 'active' && state !== 'closed') return undefined;
  if (due_date !== undefined && !stringOrNull(due_date)) return undefined;
  return { projectId, record: { id: String(iid), title, state, open: state === 'active', due_on: due_date ?? null, global_id: globalId, scope, project: project.path ?? String(projectId) } };
}

/**
 * Runs `write` over the records a writer can send, in order, and answers one outcome per record.
 * A record `toTarget` cannot read is `failed` and never sent. A retriable outcome stops sending:
 * that record and every later sendable one are `retriable`, so read-before-write decides on the
 * retry what is already applied (OPS-6).
 */
export async function writeEach<T>(records: readonly WriteRecord[], toTarget: (record: WriteRecord) => T | undefined, write: (target: T) => Promise<RecordOutcome>): Promise<readonly RecordOutcome[]> {
  const outcomes: RecordOutcome[] = [];
  let stopped = false;
  for (const record of records) {
    const target = toTarget(record);
    if (target === undefined) {
      outcomes.push('failed');
      continue;
    }
    if (stopped) {
      outcomes.push('retriable');
      continue;
    }
    const outcome = await write(target);
    if (outcome === 'retriable') stopped = true;
    outcomes.push(outcome);
  }
  return outcomes;
}
