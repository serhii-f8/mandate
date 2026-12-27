// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Hand-written narrowing of the code operations' arguments (OPS-5). The input schema already ran,
 * but the connection test passes its declared arguments unchecked and Ajv applies no defaults, so
 * every value is checked here before any request; a bad value throws `TypeError`. Two rules live
 * only here, because a schema without a combinator at its root cannot say them: `state` and `open`
 * must not contradict each other, and a milestone title must not be one of the words GitLab reads
 * as a filter of its own.
 */

/** An issue number, a milestone number or a project ID: a decimal string. */
const DECIMAL = /^[1-9][0-9]{0,9}$/;
/** `group/project`, with subgroups: segments of letters, digits, `_`, `-` and `.`, none starting with `.` or `-`. */
const PROJECT_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
/** One line without control characters. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const LINE = /^[^\u0000-\u001f\u007f]+$/;
/** A label name: one line, and no comma, because the list travels comma-joined in a query. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const LABEL = /^[^,\u0000-\u001f\u007f]+$/;
const MAX_NAME = 255;
const MAX_SCOPE = 255;
/** GitLab answers at most 100 records per page, whatever `per_page` asks for. */
export const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;
/** One page holds every asked ID, so a read by IDs is one request. */
const MAX_IDS = 100;
const MAX_FILTER_LABELS = 10;
const MAX_BODY = 65_535;
const ISSUE_STATES = ['opened', 'closed', 'all'] as const;
const MILESTONE_STATES = ['active', 'closed'] as const;
/** What GitLab reads in `milestone=` and `labels=` as a filter of its own, in any letter case, not as a name. */
const MILESTONE_WORDS: ReadonlySet<string> = new Set(['none', 'any', 'upcoming', 'started']);
const LABEL_WORDS: ReadonlySet<string> = new Set(['none', 'any']);

export type IssueStateFilter = 'opened' | 'closed';
export type MilestoneState = (typeof MILESTONE_STATES)[number];

export interface SearchArgs {
  readonly scope: string;
  readonly q?: string;
  /** Left out: every state. */
  readonly state?: IssueStateFilter;
  readonly labels?: readonly string[];
  readonly milestone?: string;
  /** Issue numbers, in argument order. */
  readonly ids?: readonly string[];
  readonly page?: number;
  readonly pageSize: number;
}

export interface GetManyArgs {
  readonly scope: string;
  /** Issue numbers, in argument order. */
  readonly ids: readonly string[];
}

export interface MilestoneArgs {
  readonly scope: string;
  /** Left out: every state. */
  readonly state?: MilestoneState;
  /** Milestone numbers (`iid`), in argument order. */
  readonly ids?: readonly string[];
  readonly page?: number;
  readonly pageSize: number;
}

export interface CommentArgs {
  readonly scope: string;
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

/** True for a decimal ID string. */
export function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL.test(value);
}

/** True for a project: its numeric ID as a decimal string, or its full path. */
export function isScope(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_SCOPE && (DECIMAL.test(value) || PROJECT_PATH.test(value));
}

/** True for a title: one line of 1-255 characters. */
export function isLine(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_NAME && LINE.test(value);
}

/**
 * True for an issue title a caller may write: a line that has no space at either end. GitLab
 * strips those spaces (recorded: `observed/title-outer-space-stripped`), so the issue would hold
 * another title than the change-set, and core would report that nothing changed.
 */
export function isTitle(value: unknown): value is string {
  return isLine(value) && !value.startsWith(' ') && !value.endsWith(' ');
}

/** True for a label name a caller may write: one line of 1-255 characters without a comma. */
export function isLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_NAME && LABEL.test(value);
}

/** True for a milestone title a caller may name: a title that GitLab does not read as a filter word. */
export function isMilestoneTitle(value: unknown): value is string {
  return isLine(value) && !MILESTONE_WORDS.has(value.toLowerCase());
}

/** True when no line of the text starts with a slash, also after spaces or tabs: GitLab runs such a line as a quick action. */
export function hasNoQuickAction(text: string): boolean {
  return text.split(/[\r\n]/).every((line) => !/^[ \t]*\//.test(line));
}

function scopeOf(value: unknown): string {
  if (!isScope(value)) fail('scope');
  return value;
}

function integer(value: unknown, max: number, what: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) fail(what);
  return value;
}

/** `fields` is used by the platform's projection only; here it must be a non-empty list of strings. */
function fields(value: unknown): void {
  if (!Array.isArray(value) || value.length < 1 || !value.every((f) => typeof f === 'string')) fail('fields');
}

/** A list of distinct decimal strings, at most `MAX_IDS`; undefined when absent and `required` is false. */
function ids(value: unknown, required: boolean): readonly string[] | undefined {
  if (value === undefined && !required) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IDS || !value.every(isDecimal) || new Set(value).size !== value.length) fail('ids');
  return value;
}

/**
 * The one state `state` and `open` ask for; undefined for every state. `open` says the same as a
 * `state` or the two contradict each other, and a contradiction is refused, not resolved: `all`
 * with any `open`, `opened` with `open: false`, `closed` with `open: true`.
 */
function stateOf<S extends string>(state: unknown, open: unknown, states: readonly string[], whenOpen: S, whenClosed: S, all?: string): S | undefined {
  if (open !== undefined && typeof open !== 'boolean') fail('open');
  if (state !== undefined && (typeof state !== 'string' || !states.includes(state))) fail('state');
  const fromOpen = open === undefined ? undefined : open ? whenOpen : whenClosed;
  if (state === undefined) return fromOpen;
  if (fromOpen !== undefined && state !== fromOpen) fail('state and open contradict each other');
  if (state === all) return undefined;
  return state === whenOpen ? whenOpen : whenClosed;
}

function paging(a: Record<string, unknown>): { page?: number; pageSize: number } {
  const page = integer(a.page, Number.MAX_SAFE_INTEGER, 'page');
  return { ...(page === undefined ? {} : { page }), pageSize: integer(a.page_size, MAX_PAGE_SIZE, 'page_size') ?? DEFAULT_PAGE_SIZE };
}

export function parseSearchArgs(args: unknown): SearchArgs {
  const a = record(args, ['scope', 'q', 'state', 'open', 'labels', 'milestone', 'page', 'page_size', 'fields', 'ids']);
  fields(a.fields);
  const q = a.q;
  if (q !== undefined && (typeof q !== 'string' || q.length < 1 || q.length > MAX_NAME)) fail('q');
  const state = stateOf<IssueStateFilter>(a.state, a.open, ISSUE_STATES, 'opened', 'closed', 'all');
  const labels = a.labels;
  if (labels !== undefined) {
    const valid = Array.isArray(labels) && labels.length >= 1 && labels.length <= MAX_FILTER_LABELS && labels.every((l) => isLabel(l) && !LABEL_WORDS.has(l.toLowerCase()));
    if (!valid || new Set(labels).size !== labels.length) fail('labels');
  }
  const milestone = a.milestone;
  if (milestone !== undefined && !isMilestoneTitle(milestone)) fail('milestone');
  const asked = ids(a.ids, false);
  return {
    scope: scopeOf(a.scope),
    ...(q === undefined ? {} : { q }),
    ...(state === undefined ? {} : { state }),
    // Checked element by element above.
    ...(labels === undefined ? {} : { labels: labels as readonly string[] }),
    ...(milestone === undefined ? {} : { milestone }),
    ...(asked === undefined ? {} : { ids: asked }),
    ...paging(a),
  };
}

export function parseGetManyArgs(args: unknown): GetManyArgs {
  const a = record(args, ['scope', 'ids', 'fields']);
  fields(a.fields);
  // `ids(…, true)` never answers undefined; the fallback only satisfies the type.
  return { scope: scopeOf(a.scope), ids: ids(a.ids, true) ?? [] };
}

export function parseMilestoneArgs(args: unknown): MilestoneArgs {
  const a = record(args, ['scope', 'state', 'open', 'ids', 'fields', 'page', 'page_size']);
  fields(a.fields);
  const state = stateOf<MilestoneState>(a.state, a.open, MILESTONE_STATES, 'active', 'closed');
  const asked = ids(a.ids, false);
  return { scope: scopeOf(a.scope), ...(state === undefined ? {} : { state }), ...(asked === undefined ? {} : { ids: asked }), ...paging(a) };
}

export function parseCommentArgs(args: unknown): CommentArgs {
  const a = record(args, ['scope', 'id', 'body']);
  if (!isDecimal(a.id)) fail('id');
  const body = a.body;
  if (typeof body !== 'string' || body.length < 1 || body.length > MAX_BODY || !hasNoQuickAction(body)) fail('body');
  return { scope: scopeOf(a.scope), id: a.id, body };
}
