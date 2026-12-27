// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Computes a report's blocks from what its sources read (RPT-3, RPT-4). Pure and deterministic:
 * the same records give the same report. Upstream values are shown as text and nothing else
 * (SEC-5): control and format characters are removed and long text is cut.
 */
import { failedRequirement } from '../process/references.js';
import type { ProcessPredicate, ProcessReference } from '../process/model.js';
import { ACTIVITY_TIME_FIELDS, MAX_REPORT_BARS, MAX_REPORT_ROWS, type ReportBlock, type ReportDefinition } from './model.js';

/** What one source read. `complete` is false when it stopped at its record limit. */
export interface ReportSourceData {
  readonly items: readonly Readonly<Record<string, unknown>>[];
  readonly complete: boolean;
}

/** `read` (RPT-4): on a block that is not complete, the number of records its source read. */
export type ReportBlockResult =
  /** `skipped`: records whose field was not a number, left out of a sum or an average. `counted`: on an average, the records it is over. */
  | { readonly kind: 'stat'; readonly title: string; readonly value: number; readonly complete: boolean; readonly skipped?: number; readonly counted?: number; readonly read?: number }
  /** `other`: the records under the values that are not among the shown bars. */
  | { readonly kind: 'bars'; readonly title: string; readonly bars: readonly { readonly label: string; readonly value: number }[]; readonly other?: number; readonly complete: boolean; readonly read?: number }
  | { readonly kind: 'table'; readonly title: string; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[]; readonly total: number; readonly shown: number; readonly complete: boolean; readonly read?: number };

export interface ReportResult {
  readonly id: string;
  readonly title: string;
  /** False when any block is over part of its source. */
  readonly complete: boolean;
  readonly blocks: readonly ReportBlockResult[];
}

/** Longest text of a label or a cell. */
export const MAX_REPORT_TEXT = 100;
const NONE = '(none)';

/** Cut by code points, so no half of a surrogate pair is left at the end. */
const clean = (text: string): string => Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, '')).slice(0, MAX_REPORT_TEXT).join('');

/** A value as text. A mapping is never shown: what is in it was not asked for by name. */
function text(value: unknown, missing: string): string {
  if (value === null || value === undefined) return missing;
  if (typeof value === 'string') return clean(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (Array.isArray(value)) return value.length === 0 ? missing : clean(value.map((element) => text(element, '')).join(', '));
  return '(object)';
}

const fieldOf = (ref: ProcessReference): string | undefined => ('value' in ref ? ref.value : undefined);

/** The record fields a block's `where` reads. */
function whereFields(where: readonly ProcessPredicate[]): readonly string[] {
  const fields = new Set<string>();
  const add = (operand: ProcessReference | { readonly value: unknown }): void => {
    const field = 'from' in operand ? fieldOf(operand) : undefined;
    if (field !== undefined) fields.add(field);
  };
  for (const predicate of where) {
    if ('present' in predicate) add(predicate.present);
    else if ('absent' in predicate) add(predicate.absent);
    else if ('in' in predicate) add(predicate.in);
    else predicate.equals.forEach(add);
  }
  return [...fields];
}

function matching(block: ReportBlock, data: ReportSourceData, input: Readonly<Record<string, unknown>>): readonly Readonly<Record<string, unknown>>[] {
  if (block.where.length === 0) return data.items;
  const fields = whereFields(block.where);
  return data.items.filter((item) => {
    // A field the upstream left out is absent, like one it gave as null.
    const missing = fields.filter((field) => !Object.hasOwn(item, field));
    const value = missing.length === 0 ? item : { ...item, ...Object.fromEntries(missing.map((field) => [field, null])) };
    return failedRequirement([{ code: 'where', require: block.where }], { input, results: new Map([[block.source, { kind: 'record', value }]]) }) === undefined;
  });
}

function bars(items: readonly Readonly<Record<string, unknown>>[], field: string, byTime: boolean): { bars: { label: string; value: number }[]; other?: number } {
  const counts = new Map<string, number>();
  for (const item of items) {
    const value = item[field];
    // A list counts once per distinct value in it.
    const labels = Array.isArray(value) && value.length > 0 ? new Set(value.map((element) => text(element, NONE))) : [text(value, NONE)];
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const byLabel = (a: { label: string }, b: { label: string }): number => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  const all = [...counts].map(([label, value]) => ({ label, value }));
  // RPT-7: days and weeks read in the order of time; when there are too many, the latest are shown.
  const sorted = byTime ? all.sort(byLabel) : all.sort((a, b) => b.value - a.value || byLabel(a, b));
  const shown = byTime ? sorted.slice(-MAX_REPORT_BARS) : sorted.slice(0, MAX_REPORT_BARS);
  const other = (byTime ? sorted.slice(0, -MAX_REPORT_BARS) : sorted.slice(MAX_REPORT_BARS)).reduce((sum, bar) => sum + bar.value, 0);
  return { bars: shown, ...(other === 0 ? {} : { other }) };
}

/**
 * The inputs the `equals` and `in` clauses of a report compare a record with (RPT-5): a view must
 * give each, because a comparison with nothing holds for no record. `present` and `absent` ask
 * whether an input was given, so they are answered without it.
 */
export function reportWhereInputs(definition: ReportDefinition): readonly string[] {
  const inputs = new Set<string>();
  const add = (operand: ProcessReference | { readonly value: unknown }): void => {
    if ('input' in operand) inputs.add(operand.input);
  };
  for (const block of definition.blocks) {
    for (const predicate of block.where) {
      if ('present' in predicate || 'absent' in predicate) continue;
      if ('in' in predicate) add(predicate.in);
      else predicate.equals.forEach(add);
    }
  }
  return [...inputs];
}

/** The rows of one table block for a file (RPT-8). `read`: over a source that was cut, the number of records it read. */
export interface ReportTableRows {
  readonly title: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly complete: boolean;
  readonly read?: number;
}

/**
 * Every record a table block matches, as the text a view shows (RPT-8): a view stops at
 * `MAX_REPORT_ROWS`, a file does not. Undefined when `block` is not the position of a table.
 */
export function reportTableRows(
  definition: ReportDefinition,
  sources: ReadonlyMap<string, ReportSourceData>,
  input: Readonly<Record<string, unknown>>,
  block: number,
): ReportTableRows | undefined {
  const table = Number.isInteger(block) ? definition.blocks[block] : undefined;
  if (table?.kind !== 'table') return undefined;
  const data = sources.get(table.source);
  // Never an empty file for what was not read.
  if (data === undefined) throw new Error(`source ${table.source} was not read`);
  const rows = matching(table, data, input).map((item) => table.columns.map((column) => text(item[column], '')));
  return { title: table.title, columns: table.columns, rows, complete: data.complete, ...(data.complete ? {} : { read: data.items.length }) };
}

export function computeReport(definition: ReportDefinition, sources: ReadonlyMap<string, ReportSourceData>, input: Readonly<Record<string, unknown>>): ReportResult {
  const blocks = definition.blocks.map((block): ReportBlockResult => {
    const data = sources.get(block.source);
    // Never a zero for what was not read.
    if (data === undefined) throw new Error(`source ${block.source} was not read`);
    const items = matching(block, data, input);
    const head = { title: block.title, complete: data.complete, ...(data.complete ? {} : { read: data.items.length }) };
    if (block.kind === 'bars') {
      const ownRecord = definition.sources.some((source) => source.id === block.source && 'records' in source);
      return { kind: 'bars', ...head, ...bars(items, block.countBy, ownRecord && ACTIVITY_TIME_FIELDS.has(block.countBy)) };
    }
    if (block.kind === 'table') {
      const rows = items.slice(0, MAX_REPORT_ROWS).map((item) => block.columns.map((column) => text(item[column], '')));
      return { kind: 'table', ...head, columns: block.columns, rows, total: items.length, shown: rows.length };
    }
    const field = block.sum ?? block.avg;
    if (field === undefined) return { kind: 'stat', ...head, value: items.length };
    const numbers = items.map((item) => item[field]).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const skipped = items.length - numbers.length;
    const total = numbers.reduce((sum, value) => sum + value, 0);
    if (block.avg === undefined) return { kind: 'stat', ...head, value: total, ...(skipped === 0 ? {} : { skipped }) };
    // An average over nothing is no number: `counted: 0` says so, and the value is not shown.
    return { kind: 'stat', ...head, value: numbers.length === 0 ? 0 : total / numbers.length, counted: numbers.length, ...(skipped === 0 ? {} : { skipped }) };
  });
  return { id: definition.id, title: definition.title, complete: blocks.every((block) => block.complete), blocks };
}
