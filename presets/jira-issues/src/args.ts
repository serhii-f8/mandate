// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Hand-written narrowing of the code operations' arguments (OPS-5). The input schema already ran,
 * but Ajv applies no defaults (F13) and the connection test passes declared arguments unchecked,
 * so every value is checked here before any request; a bad value throws `TypeError`.
 */

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,63}$/;
const ISSUE_KEY = /^([A-Z][A-Z0-9_]{1,63})-[1-9][0-9]{0,11}$/;
const DECIMAL = /^[1-9][0-9]{0,17}$/;
/** The cursor of the version list: how many of the matching versions were answered before. */
const OFFSET = /^[1-9][0-9]{0,8}$/;
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f]/;
const MILESTONE_STATES = ['unreleased', 'released', 'archived'] as const;
const SEARCH_FIELDS: ReadonlySet<string> = new Set(['id', 'title', 'state', 'open', 'labels', 'milestone', 'assignees', 'updated_at', 'url', 'scope']);
const ISSUE_FIELDS: ReadonlySet<string> = new Set([...SEARCH_FIELDS, 'body', 'next_states']);
const MILESTONE_FIELDS: ReadonlySet<string> = new Set(['id', 'title', 'state', 'open', 'due_on', 'scope']);
const MAX_LABELS = 10;
/** The longest name, label and phrase taken. */
const MAX_LINE = 255;
const MAX_CURSOR = 2048;
const MAX_PAGE_SIZE = 100;
/** Jira's own default page. */
const DEFAULT_ISSUES_PAGE = 50;
const MAX_IDS = 50;
/** Jira's limit for the text of a comment. */
const MAX_BODY = 32_767;

export type MilestoneState = (typeof MILESTONE_STATES)[number];

export interface SearchArgs {
  /** The project key. */
  readonly scope: string;
  /** A phrase of at least one character, without the signs Jira's text search gives a meaning. */
  readonly phrase?: string;
  /** A status name. */
  readonly state?: string;
  readonly open?: boolean;
  readonly labels: readonly string[];
  /** A version name. */
  readonly milestone?: string;
  /** Jira's `nextPageToken`. */
  readonly cursor?: string;
  readonly pageSize: number;
}

export interface GetManyArgs {
  readonly scope: string;
  /** Issue keys in argument order, of any project. */
  readonly ids: readonly string[];
  readonly body: boolean;
  readonly nextStates: boolean;
}

export interface MilestonesArgs {
  readonly scope: string;
  readonly state?: MilestoneState;
  readonly open?: boolean;
  /** Only these versions, in argument order. */
  readonly ids?: readonly string[];
  readonly offset: number;
  readonly pageSize: number;
}

export interface CommentArgs {
  readonly scope: string;
  /** An issue key of the project `scope`. */
  readonly id: string;
  readonly body: string;
}

function fail(what: string): never {
  throw new TypeError(`invalid argument: ${what}`);
}

/** The arguments as an object with no key outside `allowed`; an `undefined` value counts as absent. */
function record(args: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) fail('arguments');
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!allowed.includes(key)) fail('unknown key');
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function isProjectKey(value: unknown): value is string {
  return typeof value === 'string' && PROJECT_KEY.test(value);
}

export function isIssueKey(value: unknown): value is string {
  return typeof value === 'string' && ISSUE_KEY.test(value);
}

/** True for an issue key that begins with the key of this project. */
export function isKeyOf(value: unknown, scope: string): value is string {
  return typeof value === 'string' && ISSUE_KEY.exec(value)?.[1] === scope;
}

/** True for an ID of Jira (a version, a status, a transition, a project) as a decimal string. */
export function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL.test(value);
}

/** One line of 1 to 255 characters, none of them a control character. */
export function isLine(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_LINE && !CONTROL.test(value);
}

/** A label: a line without white space. */
export function isLabel(value: unknown): value is string {
  return isLine(value) && !/\s/.test(value);
}

function scopeOf(value: unknown): string {
  return isProjectKey(value) ? value : fail('scope');
}

function uniqueStrings(value: unknown, min: number, max: number, what: string): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) fail(what);
  if (!value.every((v): v is string => typeof v === 'string') || new Set(value).size !== value.length) fail(what);
  return value;
}

function fields(value: unknown, known: ReadonlySet<string>): string[] {
  const list = uniqueStrings(value, 1, known.size, 'fields');
  return list.every((f) => known.has(f)) ? list : fail('fields');
}

function optionalLine(value: unknown, what: string): string | undefined {
  return value === undefined || isLine(value) ? value : fail(what);
}

function optionalBoolean(value: unknown, what: string): boolean | undefined {
  return value === undefined || typeof value === 'boolean' ? value : fail(what);
}

function pageSize(value: unknown, standard: number): number {
  if (value === undefined) return standard;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_PAGE_SIZE ? value : fail('page_size');
}

/**
 * The phrase of `q`. A quote or a backslash would end the phrase inside Jira's text search, and `*`
 * and `?` are its wildcards: each becomes a space, so every `q` is a plain phrase.
 */
function phrase(value: unknown): string | undefined {
  const line = optionalLine(value, 'q');
  if (line === undefined) return undefined;
  const words = line.replace(/["\\*?]/g, ' ').replace(/\s+/g, ' ').trim();
  return words === '' ? fail('q') : words;
}

export function parseSearchArgs(args: unknown): SearchArgs {
  const a = record(args, ['scope', 'fields', 'q', 'state', 'open', 'labels', 'milestone', 'cursor', 'page_size']);
  const scope = scopeOf(a.scope);
  fields(a.fields, SEARCH_FIELDS);
  const labels = a.labels === undefined ? [] : uniqueStrings(a.labels, 0, MAX_LABELS, 'labels');
  if (!labels.every(isLabel)) fail('labels');
  const words = phrase(a.q);
  const state = optionalLine(a.state, 'state');
  const open = optionalBoolean(a.open, 'open');
  const milestone = optionalLine(a.milestone, 'milestone');
  const { cursor } = a;
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor === '' || cursor.length > MAX_CURSOR || CONTROL.test(cursor) || /\s/.test(cursor))) fail('cursor');
  return {
    scope,
    labels,
    pageSize: pageSize(a.page_size, DEFAULT_ISSUES_PAGE),
    ...(words === undefined ? {} : { phrase: words }),
    ...(state === undefined ? {} : { state }),
    ...(open === undefined ? {} : { open }),
    ...(milestone === undefined ? {} : { milestone }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function parseGetManyArgs(args: unknown): GetManyArgs {
  const a = record(args, ['scope', 'ids', 'fields']);
  const scope = scopeOf(a.scope);
  const wanted = fields(a.fields, ISSUE_FIELDS);
  const ids = uniqueStrings(a.ids, 1, MAX_IDS, 'ids');
  if (!ids.every(isIssueKey)) fail('ids');
  return { scope, ids, body: wanted.includes('body'), nextStates: wanted.includes('next_states') };
}

export function parseMilestonesArgs(args: unknown): MilestonesArgs {
  const a = record(args, ['scope', 'state', 'open', 'ids', 'fields', 'cursor', 'page_size']);
  const scope = scopeOf(a.scope);
  fields(a.fields, MILESTONE_FIELDS);
  const open = optionalBoolean(a.open, 'open');
  const state = a.state === undefined ? undefined : (MILESTONE_STATES.find((s) => s === a.state) ?? fail('state'));
  const ids = a.ids === undefined ? undefined : uniqueStrings(a.ids, 1, MAX_IDS, 'ids');
  if (ids !== undefined && !ids.every(isDecimal)) fail('ids');
  return {
    scope,
    offset: a.cursor === undefined ? 0 : typeof a.cursor === 'string' && OFFSET.test(a.cursor) ? Number(a.cursor) : fail('cursor'),
    // The whole list is one answer of Jira, so by default one page holds as much of it as it can.
    pageSize: pageSize(a.page_size, MAX_PAGE_SIZE),
    ...(open === undefined ? {} : { open }),
    ...(state === undefined ? {} : { state }),
    ...(ids === undefined ? {} : { ids }),
  };
}

export function parseCommentArgs(args: unknown): CommentArgs {
  const a = record(args, ['scope', 'id', 'body']);
  const scope = scopeOf(a.scope);
  if (!isKeyOf(a.id, scope)) fail('id');
  // White space only is no comment.
  if (typeof a.body !== 'string' || a.body.length > MAX_BODY || a.body.trim() === '') fail('body');
  return { scope, id: a.id, body: a.body };
}
