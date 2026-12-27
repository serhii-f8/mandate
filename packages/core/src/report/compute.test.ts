// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { computeReport } from './compute.js';
import type { ReportBlock, ReportDefinition } from './model.js';

const ITEMS = [
  { id: 1, title: 'Crash on save', state: 'open', labels: ['bug', 'p1'], points: 3 },
  { id: 2, title: 'Typo', state: 'closed', labels: ['docs'], points: 1 },
  { id: 3, title: 'Slow list', state: 'open', labels: ['bug'], points: 5 },
  { id: 4, title: 'No state', state: null, labels: [], points: 'n/a' },
  { id: 5, title: 'Missing' },
];
const definition = (blocks: ReportBlock[]): ReportDefinition => ({
  id: 'release.status',
  title: 'Release status',
  inputSchema: { type: 'object' },
  sources: [{ id: 'issues', call: 'issues.search', args: {}, maxRecords: 5000 }],
  blocks,
});
const run = (blocks: ReportBlock[], items: Record<string, unknown>[] = ITEMS, complete = true, input: Record<string, unknown> = {}) =>
  computeReport(definition(blocks), new Map([['issues', { items, complete }]]), input);
const base = { title: 'T', source: 'issues', where: [] } as const;

describe('RPT-3 computing a report', () => {
  it('RPT-3 a stat counts the records of its source, or sums a numeric field and says how many it could not add', () => {
    const result = run([{ kind: 'stat', ...base }, { kind: 'stat', ...base, title: 'Points', sum: 'points' }]);
    expect(result).toEqual({
      id: 'release.status',
      title: 'Release status',
      complete: true,
      blocks: [
        { kind: 'stat', title: 'T', value: 5, complete: true },
        // 'n/a' and the record without the field are not numbers.
        { kind: 'stat', title: 'Points', value: 9, complete: true, skipped: 2 },
      ],
    });
  });

  it('RPT-3 where filters first: a record field against a literal, an input, and absence', () => {
    const open = { equals: [{ from: 'issues', value: 'state' }, { value: 'open' }] } as const;
    const wanted = { equals: [{ from: 'issues', value: 'state' }, { input: 'state' }] } as const;
    const stateless = { absent: { from: 'issues', value: 'state' } } as const;
    const result = run(
      [
        { kind: 'stat', ...base, where: [open] },
        { kind: 'stat', ...base, where: [wanted] },
        // A field the upstream left out is absent, like one it gave as null.
        { kind: 'stat', ...base, where: [stateless] },
        { kind: 'stat', ...base, where: [open, { in: { from: 'issues', value: 'points' }, values: [5] }] },
      ],
      ITEMS,
      true,
      { state: 'closed' },
    );
    expect(result.blocks.map((b) => (b.kind === 'stat' ? b.value : undefined))).toEqual([2, 1, 2, 1]);
  });

  it('RPT-3 bars count per value, once per value of a list, largest first and then by label', () => {
    const result = run([{ kind: 'bars', ...base, countBy: 'state' }, { kind: 'bars', ...base, countBy: 'labels' }]);
    expect(result.blocks[0]).toEqual({ kind: 'bars', title: 'T', complete: true, bars: [{ label: '(none)', value: 2 }, { label: 'open', value: 2 }, { label: 'closed', value: 1 }] });
    // An empty list and a missing field are "(none)"; a record with two labels counts under both.
    expect(result.blocks[1]).toEqual({ kind: 'bars', title: 'T', complete: true, bars: [{ label: '(none)', value: 2 }, { label: 'bug', value: 2 }, { label: 'docs', value: 1 }, { label: 'p1', value: 1 }] });
  });

  it('RPT-3 at most 50 bars; the rest are summed as other', () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ k: `v${String(i).padStart(2, '0')}` }));
    const [block] = run([{ kind: 'bars', ...base, countBy: 'k' }], [...items, { k: 'v00' }]).blocks;
    expect(block).toMatchObject({ kind: 'bars', other: 10 });
    if (block?.kind !== 'bars') throw new Error('bars expected');
    expect(block.bars).toHaveLength(50);
    expect(block.bars[0]).toEqual({ label: 'v00', value: 2 });
  });

  it('RPT-3 a table shows the columns as text, at most 500 rows, and says how many there are', () => {
    const [small] = run([{ kind: 'table', ...base, columns: ['id', 'title', 'labels', 'state'] }]).blocks;
    expect(small).toEqual({
      kind: 'table',
      title: 'T',
      complete: true,
      columns: ['id', 'title', 'labels', 'state'],
      rows: [
        ['1', 'Crash on save', 'bug, p1', 'open'],
        ['2', 'Typo', 'docs', 'closed'],
        ['3', 'Slow list', 'bug', 'open'],
        ['4', 'No state', '', ''],
        ['5', 'Missing', '', ''],
      ],
      total: 5,
      shown: 5,
    });
    const [large] = run([{ kind: 'table', ...base, columns: ['n'] }], Array.from({ length: 501 }, (_, n) => ({ n }))).blocks;
    expect(large).toMatchObject({ total: 501, shown: 500 });
    if (large?.kind !== 'table') throw new Error('table expected');
    expect(large.rows).toHaveLength(500);
  });

  it('RPT-3 SEC-5 upstream text is data: control characters are removed, long text is cut, objects are not shown', () => {
    const items = [{ k: 'a\u0000b\u001b[31m\u202Ec\n', long: 'x'.repeat(300), nested: { secret: 1 }, flag: true }];
    const [table, bars] = run([{ kind: 'table', ...base, columns: ['k', 'long', 'nested', 'flag'] }, { kind: 'bars', ...base, countBy: 'nested' }], items).blocks;
    if (table?.kind !== 'table' || bars?.kind !== 'bars') throw new Error('table and bars expected');
    expect(table.rows[0]?.[0]).toBe('ab[31mc');
    expect(table.rows[0]?.[1]).toHaveLength(100);
    expect(table.rows[0]?.[2]).toBe('(object)');
    expect(table.rows[0]?.[3]).toBe('true');
    expect(bars.bars).toEqual([{ label: '(object)', value: 1 }]);
  });
});

describe('RPT-4 a report over part of a source says so', () => {
  it('RPT-4 a block over a source that was cut is not complete, and neither is the report', () => {
    const result = computeReport(
      { ...definition([{ kind: 'stat', ...base }, { kind: 'stat', ...base, source: 'other' }]), sources: [{ id: 'issues', call: 'a', args: {}, maxRecords: 2 }, { id: 'other', call: 'b', args: {}, maxRecords: 5000 }] },
      new Map([['issues', { items: ITEMS.slice(0, 2), complete: false }], ['other', { items: [], complete: true }]]),
      {},
    );
    expect(result.complete).toBe(false);
    // RPT-4: a block over part of its source says how many records that part is.
    expect(result.blocks).toEqual([{ kind: 'stat', title: 'T', value: 2, complete: false, read: 2 }, { kind: 'stat', title: 'T', value: 0, complete: true }]);
  });

  it('RPT-4 a block whose source was not read fails the computation: nothing is shown as zero', () => {
    expect(() => computeReport(definition([{ kind: 'stat', ...base }]), new Map(), {})).toThrow('source issues was not read');
  });
});
