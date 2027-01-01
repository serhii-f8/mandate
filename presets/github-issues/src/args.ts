// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Hand-written narrowing of the code operations' arguments (OPS-5). The input schema already ran,
 * but Ajv applies no defaults (F13) and the connection test passes declared arguments unchecked,
 * so every value is checked here before any request; a bad value throws `TypeError`.
 */
import { MAX_PAGE_SIZE } from './request.js';

/** An owner or a repository name (the input schema's pattern); `.` and `..` are refused as path segments. */
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
/** An issue or a milestone number as core passes target IDs: a decimal string. */
const DECIMAL = /^[1-9][0-9]{0,9}$/;
/** The cursor of the two lists: GitHub's page number (PRC-5). */
const CURSOR = /^[1-9][0-9]{0,8}$/;
const STATES = ['open', 'closed', 'all'] as const;
const SEARCH_FIELDS: ReadonlySet<string> = new Set(['id', 'title', 'state', 'open', 'labels', 'milestone', 'assignees', 'updated_at', 'url', 'scope']);
const ISSUE_FIELDS: ReadonlySet<string> = new Set([...SEARCH_FIELDS, 'body']);
const MILESTONE_FIELDS: ReadonlySet<string> = new Set(['id', 'title', 'state', 'open', 'due_on', 'scope']);
const MAX_LABELS = 10;
const MAX_LABEL_LENGTH = 50;
const MAX_MILESTONE_LENGTH = 255;
/** GitHub's own default page. */
const DEFAULT_ISSUES_PAGE = 30;
/** A repository's milestones are few: by default the largest page, so one call usually answers them all, and always every `ids`. */
const DEFAULT_MILESTONES_PAGE = MAX_PAGE_SIZE;
/** One request each, one after another: a read has sixty seconds. */
const MAX_IDS = 50;
const MAX_BODY = 65_535;

/** What GitHub's `state` parameter takes. */
export type StateFilter = (typeof STATES)[number];

/** A repository: the `scope` argument and its two path segments, both checked. */
export interface RepoScope {
  /** `owner/repo`, as given. */
  readonly scope: string;
  readonly owner: string;
  readonly repo: string;
}

export interface SearchArgs {
  readonly repo: RepoScope;
  readonly state: StateFilter;
  readonly labels?: readonly string[];
  /** A milestone's title. */
  readonly milestone?: string;
  /** GitHub's page number, from the cursor. */
  readonly page: number;
  readonly pageSize: number;
}

export interface GetManyArgs {
  readonly repo: RepoScope;
  /** Issue numbers as decimal strings, in argument order. */
  readonly ids: readonly string[];
}

export interface MilestonesArgs {
  readonly repo: RepoScope;
  readonly state: StateFilter;
  /** Only these milestones, by number as decimal strings, in argument order. */
  readonly ids?: readonly string[];
  /** GitHub's page number, from the cursor. */
  readonly page: number;
  readonly pageSize: number;
}

export interface CommentArgs {
  readonly repo: RepoScope;
  /** The issue number, a decimal string. */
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

function isName(value: string): boolean {
  return NAME.test(value) && value !== '.' && value !== '..';
}

/**
 * The repository a `scope` names: exactly `owner/repo`, each part a safe path segment. Undefined
 * for anything else, so a caller that builds a path has nothing to build it from.
 */
export function toRepoScope(value: unknown): RepoScope | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = value.split('/');
  const [owner, repo] = parts;
  if (parts.length !== 2 || owner === undefined || repo === undefined || !isName(owner) || !isName(repo)) return undefined;
  return { scope: value, owner, repo };
}

/** True for an issue number or a milestone number as a decimal string. */
export function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL.test(value);
}

function repoScope(value: unknown): RepoScope {
  return toRepoScope(value) ?? fail('scope');
}

function integer(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) fail(what);
  return value;
}

function uniqueStrings(value: unknown, min: number, max: number, what: string): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) fail(what);
  if (!value.every((v): v is string => typeof v === 'string') || new Set(value).size !== value.length) fail(what);
  return value;
}

function fields(value: unknown, known: ReadonlySet<string>): void {
  const list = uniqueStrings(value, 1, known.size, 'fields');
  if (!list.every((f) => known.has(f))) fail('fields');
}

function ids(value: unknown): string[] {
  const list = uniqueStrings(value, 1, MAX_IDS, 'ids');
  if (!list.every(isDecimal)) fail('ids');
  return list;
}

/** One line of 1 to `max` characters, none of them a control character: what a query value may be. */
function line(value: unknown, max: number): value is string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  return typeof value === 'string' && value.length >= 1 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

/** A label name GitHub takes in the comma-joined `labels`: a line without a comma, which would split it into two names. */
function listName(value: unknown, max: number): value is string {
  return line(value, max) && !value.includes(',');
}

/**
 * GitHub's `state` for the pair `state` and `open`. `open` is translated (true: `open`, false:
 * `closed`); neither given means both, `all`. A pair that does not say the same thing is refused
 * rather than one of the two being ignored: `all` with `open` is such a pair.
 */
function stateFilter(state: unknown, open: unknown): StateFilter {
  if (open !== undefined && typeof open !== 'boolean') fail('open');
  const given = state === undefined ? undefined : (STATES.find((s) => s === state) ?? fail('state'));
  if (open === undefined) return given ?? 'all';
  const wanted: StateFilter = open ? 'open' : 'closed';
  if (given !== undefined && given !== wanted) fail('state contradicts open');
  return wanted;
}

/** The upstream page a cursor names, 1 without one. */
function paging(a: Record<string, unknown>, defaultSize: number): { page: number; pageSize: number } {
  return {
    page: a.cursor === undefined ? 1 : typeof a.cursor === 'string' && CURSOR.test(a.cursor) ? Number(a.cursor) : fail('cursor'),
    pageSize: a.page_size === undefined ? defaultSize : integer(a.page_size, 1, MAX_PAGE_SIZE, 'page_size'),
  };
}

export function parseSearchArgs(args: unknown): SearchArgs {
  const a = record(args, ['scope', 'fields', 'state', 'open', 'labels', 'milestone', 'cursor', 'page_size']);
  const repo = repoScope(a.scope);
  fields(a.fields, SEARCH_FIELDS);
  const state = stateFilter(a.state, a.open);
  let labels: string[] | undefined;
  if (a.labels !== undefined) {
    labels = uniqueStrings(a.labels, 0, MAX_LABELS, 'labels');
    if (!labels.every((l) => listName(l, MAX_LABEL_LENGTH))) fail('labels');
  }
  let milestone: string | undefined;
  if (a.milestone !== undefined) {
    if (!line(a.milestone, MAX_MILESTONE_LENGTH)) fail('milestone');
    milestone = a.milestone;
  }
  return { repo, state, ...paging(a, DEFAULT_ISSUES_PAGE), ...(labels === undefined ? {} : { labels }), ...(milestone === undefined ? {} : { milestone }) };
}

export function parseGetManyArgs(args: unknown): GetManyArgs {
  const a = record(args, ['scope', 'ids', 'fields']);
  const repo = repoScope(a.scope);
  fields(a.fields, ISSUE_FIELDS);
  return { repo, ids: ids(a.ids) };
}

export function parseMilestonesArgs(args: unknown): MilestonesArgs {
  const a = record(args, ['scope', 'state', 'open', 'ids', 'fields', 'cursor', 'page_size']);
  const repo = repoScope(a.scope);
  fields(a.fields, MILESTONE_FIELDS);
  const state = stateFilter(a.state, a.open);
  return { repo, state, ...paging(a, DEFAULT_MILESTONES_PAGE), ...(a.ids === undefined ? {} : { ids: ids(a.ids) }) };
}

export function parseCommentArgs(args: unknown): CommentArgs {
  const a = record(args, ['scope', 'id', 'body']);
  const repo = repoScope(a.scope);
  if (!isDecimal(a.id)) fail('id');
  if (typeof a.body !== 'string' || a.body.length < 1 || a.body.length > MAX_BODY) fail('body');
  return { repo, id: a.id, body: a.body };
}
