// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What Jira answers, as the records of the tracker profile (OPS-5, PSET-14). Upstream content is
 * data (SEC-5): only the members named here are read, and a value of another shape than documented
 * is no record (undefined) rather than a guess. Who an issue is assigned to is never answered as an
 * e-mail address, because the user name of the connection is one; a title or a text is answered as
 * it is, whatever it holds.
 */
import { textOf } from './adf.js';
import { isDecimal, isIssueKey, isProjectKey, type MilestoneState } from './args.js';

/** Where the preset's requests go. */
export const API = '/rest/api/3';

/** The issue fields a read asks for. */
export const ISSUE_FIELDS: readonly string[] = ['summary', 'status', 'labels', 'fixVersions', 'assignee', 'updated', 'project'];

/** Jira's status categories. `undefined` is the category of a status that has none. */
const CATEGORY_IS_OPEN: ReadonlyMap<unknown, boolean> = new Map([
  ['new', true],
  ['indeterminate', true],
  ['undefined', true],
  ['done', false],
]);
/** `2026-12-01T10:00:00.000+0100`; the offset has no colon, which ISO 8601 parsers may refuse. */
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:Z|([+-]\d{2}):?(\d{2}))$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface NamedId {
  readonly id: string;
  readonly name: string;
}

export interface Transition {
  readonly id: string;
  /** The name of the status it leads to. */
  readonly to: string;
}

/** An issue as the code needs it; `record` holds the profile's fields. */
export interface Issue {
  readonly key: string;
  readonly projectKey: string;
  readonly versions: readonly NamedId[];
  readonly record: Readonly<Record<string, unknown>> & { readonly state: string; readonly open: boolean; readonly labels: readonly string[] };
}

export interface Version extends NamedId {
  readonly released: boolean;
  readonly archived: boolean;
  readonly projectId: string;
  readonly releaseDate: string | null;
}

/** Every entry converted; undefined when the value is no list or one entry cannot be converted. */
export function all<T>(value: unknown, convert: (entry: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: T[] = [];
  for (const entry of value as unknown[]) {
    const converted = convert(entry);
    if (converted === undefined) return undefined;
    out.push(converted);
  }
  return out;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

export function toNamedId(value: unknown): NamedId | undefined {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' ? { id: value.id, name: value.name } : undefined;
}

/** The transitions an issue can take now; one Jira calls not available is left out. */
export function toTransitions(value: unknown): Transition[] | undefined {
  const list = all(value, (entry) => {
    if (!isRecord(entry) || !isDecimal(entry.id) || !isRecord(entry.to) || typeof entry.to.name !== 'string') return undefined;
    return { id: entry.id, to: entry.to.name, available: entry.isAvailable !== false };
  });
  return list?.filter((t) => t.available).map(({ id, to }) => ({ id, to }));
}

function toInstant(value: unknown): string | undefined {
  const [, local, hours, minutes] = typeof value === 'string' ? (TIMESTAMP.exec(value) ?? []) : [];
  if (local === undefined) return undefined;
  const date = new Date(`${local}${hours === undefined ? 'Z' : `${hours}:${minutes ?? '00'}`}`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The assignee's display name; the account ID when the name is an e-mail address. */
function toAssignees(value: unknown): string[] | undefined {
  if (value === null || value === undefined) return [];
  if (!isRecord(value)) return undefined;
  const name = text(value.displayName);
  if (name !== undefined && !name.includes('@')) return [name];
  const account = text(value.accountId);
  return account === undefined || account.includes('@') ? undefined : [account];
}

/** One name, null for no version, and the list of names when there are several: never one of them alone. */
function toMilestone(versions: readonly NamedId[]): string | null | string[] {
  const names = versions.map((v) => v.name).sort();
  return names.length > 1 ? names : (names[0] ?? null);
}

export function toIssue(raw: unknown, options: { readonly site?: string; readonly body?: boolean; readonly nextStates?: boolean } = {}): Issue | undefined {
  if (!isRecord(raw) || !isIssueKey(raw.key) || !isRecord(raw.fields)) return undefined;
  const { key, fields } = raw;
  const { status, project } = fields;
  if (!isRecord(status) || !isRecord(status.statusCategory) || !isRecord(project) || !isProjectKey(project.key)) return undefined;
  const title = text(fields.summary);
  const state = text(status.name);
  const open = CATEGORY_IS_OPEN.get(status.statusCategory.key);
  const labels = all(fields.labels, text);
  const versions = all(fields.fixVersions, toNamedId);
  const assignees = toAssignees(fields.assignee);
  const updated = toInstant(fields.updated);
  if (title === undefined || state === undefined || open === undefined || labels === undefined || versions === undefined || assignees === undefined || updated === undefined) return undefined;
  const body = options.body === true ? textOf(fields.description) : '';
  const nextStates = options.nextStates === true ? toTransitions(raw.transitions) : [];
  if (body === undefined || nextStates === undefined) return undefined;
  return {
    key,
    projectKey: project.key,
    versions,
    record: {
      id: key,
      title,
      state,
      open,
      // Sorted, because core compares lists by order.
      labels: [...labels].sort(),
      milestone: toMilestone(versions),
      assignees,
      updated_at: updated,
      scope: project.key,
      ...(options.site === undefined ? {} : { url: `${options.site}/browse/${key}` }),
      ...(options.body === true ? { body } : {}),
      // One entry per transition: a name that is there twice cannot be chosen by name.
      ...(options.nextStates === true ? { next_states: nextStates.map((t) => t.to).sort() } : {}),
    },
  };
}

export function toVersion(raw: unknown): Version | undefined {
  const named = toNamedId(raw);
  if (named === undefined || !isDecimal(named.id) || !isRecord(raw)) return undefined;
  const { released, archived, projectId, releaseDate = null } = raw;
  if (typeof released !== 'boolean' || typeof archived !== 'boolean' || typeof projectId !== 'number') return undefined;
  if (releaseDate !== null && (typeof releaseDate !== 'string' || !DAY.test(releaseDate))) return undefined;
  return { ...named, released, archived, projectId: String(projectId), releaseDate };
}

/** `archived` first: an archived version may be released or not, which `open` still says. */
export function milestoneState(version: Version): MilestoneState {
  if (version.archived) return 'archived';
  return version.released ? 'released' : 'unreleased';
}
