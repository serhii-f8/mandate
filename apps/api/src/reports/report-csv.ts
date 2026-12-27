// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * A table of a report as a CSV file (RPT-8): RFC 4180, UTF-8 with a byte order mark, every cell
 * quoted and guarded against formulas by `csvLine` (SEC-5), CRLF. A table over a source that was
 * cut ends with a line that says so, because a file is read without the page around it (RPT-4).
 */
import type { ReportTableRows } from '@mandate/core';
import { csvLine } from '../export/csv.js';

const BOM = '\uFEFF';
/** Rows written to the response at a time. */
export const REPORT_CSV_CHUNK_ROWS = 500;

export function* reportCsvChunks(table: ReportTableRows): Generator<string> {
  yield BOM + csvLine(table.columns);
  for (let at = 0; at < table.rows.length; at += REPORT_CSV_CHUNK_ROWS) {
    yield table.rows
      .slice(at, at + REPORT_CSV_CHUNK_ROWS)
      .map((row) => csvLine(row))
      .join('');
  }
  if (!table.complete) yield csvLine([`Incomplete: only the first ${String(table.read ?? table.rows.length)} records of the source were read`]);
}
