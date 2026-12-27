// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What the code operations read from OpenProject's HAL+JSON answers (OPS-5). Upstream content is
 * data (SEC-5): only the keys named here leave this module, every one is checked for its type, and
 * a resource that does not have the expected shape is `undefined`, never a guess. The names are
 * those of the operation profile for tracker presets (ADR 0078, ADR 0087): `subject` is `title`, the
 * name of the status is `state`, the name of the target version is `milestone`, an ID is a string,
 * and `open` says whether the status of a work package, or a version, is not a closed one.
 */
import type { CodeHttpResponse } from '@mandate/connector-sdk';

/** A work package under the profile's names. `scope` is the ID of its project, as the `scope` argument has it. */
export interface Issue {
  /** The work package ID as a decimal string, as `ids` takes it. */
  readonly id: string;
  readonly title: string;
  /** The name of the status. */
  readonly state: string;
  /** False when the status is one OpenProject counts as closed (`isClosed`), true otherwise. */
  readonly open: boolean;
  /**
   * The name of the only target version, or null when the work package has none. With several
   * target versions it is the list of their names: such a work package has no single milestone,
   * and it must not read as one without a version (a diff would show `null` as its value before).
   */
  readonly milestone: string | null | readonly string[];
  /** The names of all target versions, in OpenProject's order. */
  readonly milestones: readonly string[];
  /** The name of the assignee, if there is one: OpenProject has at most one. */
  readonly assignees: readonly string[];
  readonly updated_at: string;
  readonly scope: string;
  /** The description as written (Markdown); empty when there is none. */
  readonly body: string;
}

/** What the writer needs of the work package it is about to change. */
export interface Current {
  readonly lockVersion: number;
  readonly scope: string;
  readonly targetVersions: number;
}

/** A work package of a list. `open` is there when the status list was read for it. */
export type SearchedIssue = Omit<Issue, 'open'> & { readonly open?: boolean };

/** The states of a version. */
export const VERSION_STATES = ['open', 'locked', 'closed'] as const;

export type VersionState = (typeof VERSION_STATES)[number];

/** A version under the profile's names for a milestone. */
export interface Milestone {
  /** The version ID as a decimal string, as `ids` takes it. */
  readonly id: string;
  readonly title: string;
  readonly state: VersionState;
  /**
   * False for `closed`, true for `open` and for `locked`: a locked version takes no new work
   * packages and is not finished, so it is not a closed one.
   */
  readonly open: boolean;
  readonly due_on: string | null;
  /**
   * The ID of the project that defines the version, as the `scope` argument has it. A project's
   * list also holds versions other projects share with it; those have another scope. Null when
   * OpenProject does not link the defining project, as for a user who cannot see it: such a
   * version is in the scope of no call.
   */
  readonly scope: string | null;
}

/** A status or a version by name, with the link OpenProject gives for it. */
export interface Named {
  readonly id: number;
  readonly name: string;
  readonly href: string;
}

/** A status of the installation, with whether OpenProject counts it as closed. */
export interface Status extends Named {
  readonly isClosed: boolean;
}

const PROJECT_HREF = /\/api\/v3\/projects\/([1-9][0-9]{0,9})$/;
/** A link as it may be sent back in a body: printable ASCII without quotes or spaces, of bounded length. */
const HREF = /^\/[\x21\x23-\x7e]{1,255}$/;
const RETRIABLE_CODES: ReadonlySet<string> = new Set(['timeout', 'network', 'busy']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** Rate limits, server errors and transport trouble are worth another attempt; anything else is not. */
export function isRetriable(res: Extract<CodeHttpResponse, { ok: false }>): boolean {
  if (res.status !== undefined && (res.status === 429 || res.status >= 500)) return true;
  return RETRIABLE_CODES.has(res.code);
}

/** True for the adapter's answer to a record OpenProject does not have or does not show. */
export function isNotFound(res: Extract<CodeHttpResponse, { ok: false }>): boolean {
  return res.code === 'http_status' && res.status === 404;
}

/** An error that names the response code and status only, never upstream text (SEC-3, SEC-5). */
export function failure(what: string, res: Extract<CodeHttpResponse, { ok: false }>): Error {
  return new Error(`${what} failed (${res.code}${res.status === undefined ? '' : ` ${String(res.status)}`})`);
}

/** `_links.<name>.title`; undefined when the link has no target or no title. */
function linkTitle(links: Record<string, unknown>, name: string): string | undefined {
  const link = links[name];
  return isRecord(link) && typeof link.href === 'string' && typeof link.title === 'string' ? link.title : undefined;
}

/** The project ID of `_links.<name>`; undefined when the link is not a project of this API. */
function projectOf(links: Record<string, unknown>, name: 'project' | 'definingProject' = 'project'): string | undefined {
  const link = links[name];
  if (!isRecord(link) || typeof link.href !== 'string') return undefined;
  return PROJECT_HREF.exec(link.href)?.[1];
}

/** The titles of `_links.targetVersions`; undefined when it is not a list of titled links. */
function targetVersions(links: Record<string, unknown>): string[] | undefined {
  const list = links.targetVersions;
  if (!Array.isArray(list)) return undefined;
  const titles: string[] = [];
  for (const link of list as unknown[]) {
    if (!isRecord(link) || typeof link.title !== 'string') return undefined;
    titles.push(link.title);
  }
  return titles;
}

/** A work package without `open`, and the link of its status, by which the status list is searched. */
function parseIssue(raw: unknown): { readonly issue: Omit<Issue, 'open'>; readonly status: string } | undefined {
  if (!isRecord(raw) || !isRecord(raw._links)) return undefined;
  const { id, subject, updatedAt, description, _links: links } = raw;
  if (!positiveInteger(id) || typeof subject !== 'string' || typeof updatedAt !== 'string') return undefined;
  const state = linkTitle(links, 'status');
  const scope = projectOf(links);
  const milestones = targetVersions(links);
  if (state === undefined || scope === undefined || milestones === undefined) return undefined;
  // `linkTitle` found a string there.
  const status = isRecord(links.status) && typeof links.status.href === 'string' ? links.status.href : undefined;
  if (status === undefined) return undefined;
  // An unassigned work package has `assignee: { href: null }`.
  const assignee = links.assignee;
  if (assignee !== undefined && !isRecord(assignee)) return undefined;
  const assigned = linkTitle(links, 'assignee');
  if (assignee !== undefined && assignee.href !== null && assigned === undefined) return undefined;
  const body = isRecord(description) && typeof description.raw === 'string' ? description.raw : '';
  return {
    issue: {
      id: String(id),
      title: subject,
      state,
      milestone: milestones.length > 1 ? milestones : (milestones[0] ?? null),
      milestones,
      assignees: assigned === undefined ? [] : [assigned],
      updated_at: updatedAt,
      scope,
      body,
    },
    status,
  };
}

/** `isClosed` of the status a work package read on its own embeds; undefined unless it is the status its link names. */
function embeddedClosed(raw: Record<string, unknown>, href: string): boolean | undefined {
  const status = isRecord(raw._embedded) ? raw._embedded.status : undefined;
  if (!isRecord(status) || typeof status.isClosed !== 'boolean') return undefined;
  const self = isRecord(status._links) && isRecord(status._links.self) ? status._links.self.href : undefined;
  return self === href ? status.isClosed : undefined;
}

/**
 * A work package read on its own, under the profile's names; undefined for anything that is not a
 * complete work package. `open` comes from the status OpenProject embeds in such an answer, so it
 * costs no further request; without that status the work package is not read.
 */
export function toIssue(raw: unknown): Issue | undefined {
  const parsed = parseIssue(raw);
  // `parseIssue` returned something, so `raw` is an object.
  if (parsed === undefined || !isRecord(raw)) return undefined;
  const closed = embeddedClosed(raw, parsed.status);
  return closed === undefined ? undefined : { ...parsed.issue, open: !closed };
}

/**
 * A work package of a list, which embeds no status. With `closed` (the status list, by link)
 * `open` is looked up, and a status the list does not have is answered `unknown_status`, apart
 * from a malformed work package (undefined); without `closed`, `open` is left out.
 */
export function toSearched(raw: unknown, closed: ReadonlyMap<string, boolean> | undefined): SearchedIssue | 'unknown_status' | undefined {
  const parsed = parseIssue(raw);
  if (parsed === undefined) return undefined;
  if (closed === undefined) return parsed.issue;
  const isClosed = closed.get(parsed.status);
  return isClosed === undefined ? 'unknown_status' : { ...parsed.issue, open: !isClosed };
}

/** The lock version, project and number of target versions of a work package; undefined when one is missing. */
export function toCurrent(raw: unknown): Current | undefined {
  if (!isRecord(raw) || !isRecord(raw._links)) return undefined;
  const { lockVersion } = raw;
  const scope = projectOf(raw._links);
  const versions = raw._links.targetVersions;
  if (typeof lockVersion !== 'number' || !Number.isSafeInteger(lockVersion) || lockVersion < 0) return undefined;
  if (scope === undefined || !Array.isArray(versions)) return undefined;
  return { lockVersion, scope, targetVersions: versions.length };
}

/** The elements of a collection; undefined when the body is not one. */
export function elementsOf(body: unknown): { readonly elements: readonly unknown[]; readonly total: number } | undefined {
  if (!isRecord(body) || !isRecord(body._embedded) || !Array.isArray(body._embedded.elements)) return undefined;
  const { total } = body;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return undefined;
  return { elements: body._embedded.elements as unknown[], total };
}

/**
 * The elements of a collection that is not paged (statuses, versions); undefined when the body is
 * not one or holds fewer elements than its total, so a cut list is never read as the whole list.
 */
export function wholeList(body: unknown): readonly unknown[] | undefined {
  const collection = elementsOf(body);
  return collection === undefined || collection.elements.length !== collection.total ? undefined : collection.elements;
}

/**
 * A status or version with its own link. The link is sent back to OpenProject inside a body, so it
 * is taken only when it is plain and ends in the resource's own path with the same ID.
 */
export function toNamed(raw: unknown, kind: 'statuses' | 'versions'): Named | undefined {
  if (!isRecord(raw) || !isRecord(raw._links) || !isRecord(raw._links.self)) return undefined;
  const { id, name } = raw;
  const { href } = raw._links.self;
  if (!positiveInteger(id) || typeof name !== 'string' || typeof href !== 'string') return undefined;
  if (!HREF.test(href) || !href.endsWith(`/api/v3/${kind}/${String(id)}`)) return undefined;
  return { id, name, href };
}

/** A status with its link and whether it is a closed one; undefined when either is missing. */
export function toStatus(raw: unknown): Status | undefined {
  const named = toNamed(raw, 'statuses');
  if (named === undefined || !isRecord(raw) || typeof raw.isClosed !== 'boolean') return undefined;
  return { ...named, isClosed: raw.isClosed };
}

/**
 * The version under the profile's names; undefined for anything that is not a complete version,
 * and for a status that is not one of the three known (an unknown one is not called open). A
 * version that links no defining project of this API is read with the scope null.
 */
export function toMilestone(raw: unknown): Milestone | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, name, status, endDate } = raw;
  if (!positiveInteger(id) || typeof name !== 'string') return undefined;
  const state = VERSION_STATES.find((s) => s === status);
  if (state === undefined) return undefined;
  if (endDate !== null && endDate !== undefined && typeof endDate !== 'string') return undefined;
  const scope = (isRecord(raw._links) ? projectOf(raw._links, 'definingProject') : undefined) ?? null;
  return { id: String(id), title: name, state, open: state !== 'closed', due_on: endDate ?? null, scope };
}
