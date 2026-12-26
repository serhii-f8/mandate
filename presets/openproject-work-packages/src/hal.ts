// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What the code operations read from OpenProject's HAL+JSON answers (OPS-5). Upstream content is
 * data (SEC-5): only the keys named here leave this module, every one is checked for its type, and
 * a resource that does not have the expected shape is `undefined`, never a guess. The names are
 * those of the operation profile for tracker presets (ADR 0078): `subject` is `title`, the name of
 * the status is `state`, the name of the target version is `milestone`.
 */
import type { CodeHttpResponse } from '@mandate/connector-sdk';

/** A work package under the profile's names. `scope` is the ID of its project, as the `scope` argument has it. */
export interface Issue {
  readonly id: number;
  readonly title: string;
  /** The name of the status. */
  readonly state: string;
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

/** A version under the profile's names for a milestone. */
export interface Milestone {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly due_on: string | null;
}

/** A status or a version by name, with the link OpenProject gives for it. */
export interface Named {
  readonly id: number;
  readonly name: string;
  readonly href: string;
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

/** The project ID of `_links.project`; undefined when the link is not a project of this API. */
function projectOf(links: Record<string, unknown>): string | undefined {
  const link = links.project;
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

/** The work package under the profile's names; undefined for anything that is not a complete work package. */
export function toIssue(raw: unknown): Issue | undefined {
  if (!isRecord(raw) || !isRecord(raw._links)) return undefined;
  const { id, subject, updatedAt, description, _links: links } = raw;
  if (!positiveInteger(id) || typeof subject !== 'string' || typeof updatedAt !== 'string') return undefined;
  const state = linkTitle(links, 'status');
  const scope = projectOf(links);
  const milestones = targetVersions(links);
  if (state === undefined || scope === undefined || milestones === undefined) return undefined;
  // An unassigned work package has `assignee: { href: null }`.
  const assignee = links.assignee;
  if (assignee !== undefined && !isRecord(assignee)) return undefined;
  const assigned = linkTitle(links, 'assignee');
  if (assignee !== undefined && assignee.href !== null && assigned === undefined) return undefined;
  const body = isRecord(description) && typeof description.raw === 'string' ? description.raw : '';
  return {
    id,
    title: subject,
    state,
    milestone: milestones.length > 1 ? milestones : (milestones[0] ?? null),
    milestones,
    assignees: assigned === undefined ? [] : [assigned],
    updated_at: updatedAt,
    scope,
    body,
  };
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

/** The version under the profile's names; undefined for anything that is not a complete version. */
export function toMilestone(raw: unknown): Milestone | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, name, status, endDate } = raw;
  if (!positiveInteger(id) || typeof name !== 'string' || typeof status !== 'string') return undefined;
  if (endDate !== null && endDate !== undefined && typeof endDate !== 'string') return undefined;
  return { id, title: name, state: status, due_on: endDate ?? null };
}
