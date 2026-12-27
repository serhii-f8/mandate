// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ReportTableRows } from '@mandate/core';
import { REPORT_CSV_CHUNK_ROWS, reportCsvChunks } from './report-csv.js';

const table = (rows: string[][], rest: Partial<ReportTableRows> = {}): ReportTableRows => ({ title: 'T', columns: ['requester', 'error_code'], rows, complete: true, ...rest });
const csv = (t: ReportTableRows): string => [...reportCsvChunks(t)].join('');

describe('RPT-8 a report table as CSV', () => {
  it('RPT-8 starts with the byte order mark and the header, then one line per row, every cell quoted, lines ended CRLF', () => {
    expect(csv(table([['alice', ''], ['bob', 'upstream_failed']]))).toBe('\uFEFF"requester","error_code"\r\n"alice",""\r\n"bob","upstream_failed"\r\n');
  });

  it('RPT-8 SEC-5 a cell that starts like a formula is guarded, a quote is doubled and a line break stays inside its cell', () => {
    const out = csv(table([['=HYPERLINK("http://x")', '+1'], ['-2', '@sum'], ['say "hi"', 'two\nlines']]));
    expect(out.split('\r\n').slice(1, 4)).toEqual([`"'=HYPERLINK(""http://x"")","'+1"`, `"'-2","'@sum"`, `"say ""hi""","two\nlines"`]);
  });

  it('RPT-8 RPT-4 a table over a source that was cut ends with a line that says so; a whole one does not', () => {
    const cut = csv(table([['alice', '']], { complete: false, read: 50_000 }));
    expect(cut.endsWith('"alice",""\r\n"Incomplete: only the first 50000 records of the source were read"\r\n')).toBe(true);
    expect(csv(table([['alice', '']]))).not.toContain('Incomplete');
    // A header and the line, even with no row.
    expect(csv(table([], { complete: false, read: 0 })).split('\r\n')).toHaveLength(3);
  });

  it('RPT-8 many rows are written in pieces, and none is lost', () => {
    const rows = Array.from({ length: REPORT_CSV_CHUNK_ROWS * 2 + 1 }, (_, i) => [`user-${String(i)}`, '']);
    const chunks = [...reportCsvChunks(table(rows))];
    expect(chunks).toHaveLength(4);
    expect(chunks.join('').split('\r\n').filter((line) => line !== '')).toHaveLength(rows.length + 1);
  });
});
