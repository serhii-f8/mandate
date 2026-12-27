// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * A report (RPT-1): a declared, read-only view computed on request from read operations its viewer
 * is granted. It has no expression language: sources take literals and inputs, and blocks come
 * from a closed set. Nothing a report reads is stored.
 */
import type { ArgTemplate, ProcessPredicate } from '../process/model.js';

/** Most records a source keeps; also the default. */
export const MAX_REPORT_RECORDS = 5000;
/** Most rows a table block shows. */
export const MAX_REPORT_ROWS = 500;
/** Most bars a bars block shows; the rest are summed. */
export const MAX_REPORT_BARS = 50;

/** Most records a source over the installation's own record keeps; also its default (RPT-7). */
export const MAX_ACTIVITY_RECORDS = 50_000;
/** The longest window of such a source, in days. */
export const MAX_ACTIVITY_WINDOW_DAYS = 366;

/** One read operation, with arguments of literals and `{ input: <name> }`. */
export interface ReportCallSource {
  readonly id: string;
  /** The read operation, by ID. */
  readonly call: string;
  readonly args: Readonly<Record<string, ArgTemplate>>;
  readonly maxRecords: number;
}

export type ActivityKind = 'changesets' | 'approvals';

/** A date (`2026-12-01`, midnight UTC) or an instant with its zone, as a literal or from an input. */
export type WindowBound = string | { readonly input: string };

/** RPT-7: the change-sets or the approval decisions of a time window, read from the installation's own tables. */
export interface ReportRecordsSource {
  readonly id: string;
  readonly records: ActivityKind;
  /** `from` inclusive, `to` exclusive. */
  readonly window: { readonly from: WindowBound; readonly to: WindowBound };
  readonly maxRecords: number;
}

export type ReportSource = ReportCallSource | ReportRecordsSource;

/**
 * RPT-7: every field of a record of the installation's own, and there is no other. None is an
 * argument, an item value, a comment or a file name: what was changed stays in the change-set.
 */
export const ACTIVITY_FIELDS: Readonly<Record<ActivityKind, readonly string[]>> = {
  changesets: [
    'id',
    'operation',
    'connection',
    'requester',
    'client_id',
    'action',
    'status',
    'error_code',
    'items',
    'items_written',
    'items_failed',
    'process',
    'created_at',
    'created_day',
    'created_week',
    'submitted_at',
    'decided_at',
    'approval_seconds',
    'execution_started_at',
    'rolled_back',
  ],
  approvals: ['changeset_id', 'operation', 'round', 'step', 'role', 'approver', 'decision', 'channel', 'items', 'ts', 'day', 'week'],
};

/** The fields that are a day or a week: bars over one are in the order of time. */
export const ACTIVITY_TIME_FIELDS: ReadonlySet<string> = new Set(['created_day', 'created_week', 'day', 'week']);

/** Whether a report reads the installation's own record, and so is for those who may view the audit log (RPT-7). */
export function usesActivity(definition: Pick<ReportDefinition, 'sources'>): boolean {
  return definition.sources.some((source) => 'records' in source);
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANT = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** `Date` rolls 30 February over into March: a day that does not exist is not a date. */
const isDay = (text: string): boolean => {
  const at = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text;
};

/** The instant a bound names, or undefined when it names none: no text, no date, a day that does not exist. */
export function windowInstant(bound: WindowBound, input: Readonly<Record<string, unknown>>): Date | undefined {
  const text = typeof bound === 'string' ? bound : Object.hasOwn(input, bound.input) ? input[bound.input] : undefined;
  if (typeof text !== 'string') return undefined;
  if (DAY.test(text)) return isDay(text) ? new Date(`${text}T00:00:00Z`) : undefined;
  const instant = INSTANT.exec(text);
  if (instant === null) return undefined;
  const [, date = '', hour, minute, second = '0', offsetHour = '0', offsetMinute = '0'] = instant;
  // Every part is one that exists: `Date` would take hour 24 for the next day.
  if (!isDay(date) || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || Number(offsetHour) > 23 || Number(offsetMinute) > 59) return undefined;
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** The window of a records source for one view; not ok when a bound is no date, or the window is empty, inverted or longer than 366 days. */
export function resolveWindow(
  window: ReportRecordsSource['window'],
  input: Readonly<Record<string, unknown>>,
): { readonly ok: true; readonly from: Date; readonly to: Date } | { readonly ok: false } {
  const from = windowInstant(window.from, input);
  const to = windowInstant(window.to, input);
  if (from === undefined || to === undefined) return { ok: false };
  const length = to.getTime() - from.getTime();
  if (length <= 0 || length > MAX_ACTIVITY_WINDOW_DAYS * 86_400_000) return { ok: false };
  return { ok: true, from, to };
}

/** What reads the installation's own record for a report (RPT-7); implemented over the database. */
export interface ActivityRecords {
  /** The first `limit` records of the window by time; `complete` is false when there are more. */
  read(kind: ActivityKind, window: { readonly from: Date; readonly to: Date }, limit: number): Promise<{ readonly items: readonly Readonly<Record<string, unknown>>[]; readonly complete: boolean }>;
}

interface BlockBase {
  readonly title: string;
  readonly source: string;
  /** All must hold for a record to count. A record's field is `{ from: <source>, value: <field> }`. */
  readonly where: readonly ProcessPredicate[];
}

export type ReportBlock =
  /** The number of records, or the sum or the average of a numeric field over them. */
  | (BlockBase & { readonly kind: 'stat'; readonly sum?: string; readonly avg?: string })
  /** The number of records per value of a field; a list-valued field counts once per value. */
  | (BlockBase & { readonly kind: 'bars'; readonly countBy: string })
  | (BlockBase & { readonly kind: 'table'; readonly columns: readonly string[] });

export interface ReportDefinition {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  /** JSON Schema of the report's input; `type: object` at its root. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly sources: readonly ReportSource[];
  readonly blocks: readonly ReportBlock[];
}
