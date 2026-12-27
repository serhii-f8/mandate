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

/** One read operation, with arguments of literals and `{ input: <name> }`. */
export interface ReportSource {
  readonly id: string;
  /** The read operation, by ID. */
  readonly call: string;
  readonly args: Readonly<Record<string, ArgTemplate>>;
  readonly maxRecords: number;
}

interface BlockBase {
  readonly title: string;
  readonly source: string;
  /** All must hold for a record to count. A record's field is `{ from: <source>, value: <field> }`. */
  readonly where: readonly ProcessPredicate[];
}

export type ReportBlock =
  /** The number of records, or the sum of a numeric field over them. */
  | (BlockBase & { readonly kind: 'stat'; readonly sum?: string })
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
