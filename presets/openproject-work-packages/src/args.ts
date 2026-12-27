// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Hand-written narrowing of the code operations' arguments (OPS-5). The input schema already ran,
 * but the connection test passes its declared arguments unchecked and Ajv applies no defaults, so
 * every value is checked here before any request; a bad value throws `TypeError`.
 */
import { VERSION_STATES, type VersionState } from './hal.js';

/** A project or work package ID as core passes target IDs: a decimal string. */
const DECIMAL = /^[1-9][0-9]{0,9}$/;
/** One line without control characters. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const LINE = /^[^\u0000-\u001f\u007f]+$/;
const MAX_NAME = 255;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;
const MAX_IDS = 50;
const MAX_VERSION_IDS = 100;
const MAX_BODY = 65_535;

export interface SearchArgs {
  readonly scope?: string;
  readonly q?: string;
  readonly state?: string;
  /** Only work packages whose status is open (true) or closed (false). */
  readonly open?: boolean;
  readonly milestone?: string;
  readonly page: number;
  readonly pageSize: number;
  /** Whether `open` is among the fields asked for: only then is it worth a read of the status list. */
  readonly wantsOpen: boolean;
}

export interface GetManyArgs {
  readonly scope?: string;
  /** Work package IDs as decimal strings, in argument order. */
  readonly ids: readonly string[];
}

export interface MilestoneArgs {
  readonly scope?: string;
  readonly state?: VersionState;
  /** Only versions that are not closed (true) or closed (false). */
  readonly open?: boolean;
  /** Only these versions, as decimal strings, in argument order. */
  readonly ids?: readonly string[];
}

export interface CommentArgs {
  readonly scope?: string;
  readonly id: number;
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

/** True for a status or version name, or a title: one line of 1-255 characters. */
export function isName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_NAME && LINE.test(value);
}

function scopeOf(value: unknown): { scope?: string } {
  if (value === undefined) return {};
  if (!isDecimal(value)) fail('scope');
  return { scope: value };
}

function name(value: unknown, what: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isName(value)) fail(what);
  return value;
}

function integer(value: unknown, fallback: number, max: number, what: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) fail(what);
  return value;
}

/** `fields` is what the platform's projection keeps; here it must be a non-empty list of strings. */
function fields(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || !value.every((f): f is string => typeof f === 'string')) fail('fields');
  return value;
}

function flag(value: unknown, what: string): { open?: boolean } {
  if (value === undefined) return {};
  if (typeof value !== 'boolean') fail(what);
  return { open: value };
}

/** A list of 1 to `max` different decimal IDs. */
function decimals(value: unknown, max: number): readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max || !value.every(isDecimal) || new Set(value).size !== value.length) fail('ids');
  return value;
}

export function parseSearchArgs(args: unknown): SearchArgs {
  const a = record(args, ['scope', 'q', 'state', 'open', 'milestone', 'page', 'page_size', 'fields']);
  const wanted = fields(a.fields);
  const q = a.q;
  if (q !== undefined && (typeof q !== 'string' || q.length < 1 || q.length > MAX_NAME)) fail('q');
  const state = name(a.state, 'state');
  const milestone = name(a.milestone, 'milestone');
  return {
    ...scopeOf(a.scope),
    ...(q === undefined ? {} : { q }),
    ...(state === undefined ? {} : { state }),
    ...flag(a.open, 'open'),
    ...(milestone === undefined ? {} : { milestone }),
    page: integer(a.page, 1, Number.MAX_SAFE_INTEGER, 'page'),
    pageSize: integer(a.page_size, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, 'page_size'),
    wantsOpen: wanted.includes('open'),
  };
}

export function parseGetManyArgs(args: unknown): GetManyArgs {
  const a = record(args, ['scope', 'ids', 'fields']);
  fields(a.fields);
  return { ...scopeOf(a.scope), ids: decimals(a.ids, MAX_IDS) };
}

export function parseMilestoneArgs(args: unknown): MilestoneArgs {
  const a = record(args, ['scope', 'state', 'open', 'ids', 'fields']);
  fields(a.fields);
  const state = a.state === undefined ? undefined : VERSION_STATES.find((s) => s === a.state);
  if (a.state !== undefined && state === undefined) fail('state');
  return { ...scopeOf(a.scope), ...(state === undefined ? {} : { state }), ...flag(a.open, 'open'), ...(a.ids === undefined ? {} : { ids: decimals(a.ids, MAX_VERSION_IDS) }) };
}

export function parseCommentArgs(args: unknown): CommentArgs {
  const a = record(args, ['scope', 'id', 'body']);
  if (!isDecimal(a.id)) fail('id');
  const body = a.body;
  if (typeof body !== 'string' || body.length < 1 || body.length > MAX_BODY) fail('body');
  return { ...scopeOf(a.scope), id: Number(a.id), body };
}
