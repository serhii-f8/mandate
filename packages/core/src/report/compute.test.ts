// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { computeReport, reportTableRows } from './compute.js';
import { ACTIVITY_FIELDS, resolveWindow, usesActivity, type ReportBlock, type ReportDefinition } from './model.js';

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

describe('RPT-7 computing over the installation\'s own record', () => {
  const activity = (blocks: ReportBlock[]): ReportDefinition => ({
    id: 'activity',
    title: 'Activity',
    inputSchema: { type: 'object' },
    sources: [{ id: 'changes', records: 'changesets', window: { from: { input: 'from' }, to: { input: 'to' } }, maxRecords: 50_000 }],
    blocks,
  });
  const CHANGES = [
    { id: 'a', created_week: '2026-W52', created_day: '2026-12-21', approval_seconds: 60, operation: 'issues.set_labels' },
    { id: 'b', created_week: '2026-W50', created_day: '2026-12-07', approval_seconds: 120, operation: 'issues.set_labels' },
    { id: 'c', created_week: '2026-W50', created_day: '2026-12-08', operation: 'issues.comment' },
    { id: 'd', created_week: '2026-W51', created_day: '2026-12-14', approval_seconds: null, operation: 'issues.set_labels' },
  ];
  const over = (blocks: ReportBlock[], items: Record<string, unknown>[] = CHANGES) => computeReport(activity(blocks), new Map([['changes', { items, complete: true }]]), {}).blocks;
  const b = { title: 'T', source: 'changes', where: [] } as const;

  it('RPT-1 a stat averages a numeric field over the records that have it and says how many it counted', () => {
    expect(over([{ kind: 'stat', ...b, avg: 'approval_seconds' }])).toEqual([{ kind: 'stat', title: 'T', complete: true, value: 90, counted: 2, skipped: 2 }]);
    // Nothing to average is said as nothing counted, never as an average of zero that looks like an answer.
    expect(over([{ kind: 'stat', ...b, avg: 'approval_seconds' }], [{ id: 'c' }])).toEqual([{ kind: 'stat', title: 'T', complete: true, value: 0, counted: 0, skipped: 1 }]);
  });

  it('RPT-7 bars over a day or a week of the record are in the order of time, not of size; other bars keep the order of size', () => {
    expect(over([{ kind: 'bars', ...b, countBy: 'created_week' }])[0]).toMatchObject({ bars: [{ label: '2026-W50', value: 2 }, { label: '2026-W51', value: 1 }, { label: '2026-W52', value: 1 }] });
    expect(over([{ kind: 'bars', ...b, countBy: 'operation' }])[0]).toMatchObject({ bars: [{ label: 'issues.set_labels', value: 3 }, { label: 'issues.comment', value: 1 }] });
    // An upstream field that happens to have the name is not a time of the record.
    const upstream = run([{ kind: 'bars', title: 'T', source: 'issues', where: [], countBy: 'created_week' }], [{ created_week: 'b' }, { created_week: 'a' }, { created_week: 'a' }]);
    expect(upstream.blocks[0]).toMatchObject({ bars: [{ label: 'a', value: 2 }, { label: 'b', value: 1 }] });
  });

  it('RPT-7 bars over more than 50 weeks keep the latest 50 in the order of time and sum the earlier ones as other', () => {
    const weeks = Array.from({ length: 60 }, (_, i) => `2025-W${String(i + 1).padStart(2, '0')}`);
    // The earliest weeks are the largest: by size they would be kept.
    const records = weeks.flatMap((created_week, i) => Array.from({ length: i < 10 ? 3 : 1 }, () => ({ created_week })));
    const block = computeReport(activity([{ kind: 'bars', title: 'T', source: 'changes', where: [], countBy: 'created_week' }]), new Map([['changes', { items: records, complete: true }]]), {}).blocks[0];
    if (block?.kind !== 'bars') throw new Error('not bars');
    expect(block.bars.map((bar) => bar.label)).toEqual(weeks.slice(10));
    expect(block.bars.every((bar) => bar.value === 1)).toBe(true);
    expect(block.other).toBe(30);
  });

  it('RPT-7 the field lists are closed and hold no item data; a report over them is one that uses activity', () => {
    expect(ACTIVITY_FIELDS.changesets).toEqual(['id', 'operation', 'connection', 'requester', 'client_id', 'action', 'status', 'error_code', 'items', 'items_written', 'items_failed', 'process', 'created_at', 'created_day', 'created_week', 'submitted_at', 'decided_at', 'approval_seconds', 'execution_started_at', 'rolled_back']);
    expect(ACTIVITY_FIELDS.approvals).toEqual(['changeset_id', 'operation', 'round', 'step', 'role', 'approver', 'decision', 'channel', 'items', 'ts', 'day', 'week']);
    expect(usesActivity(activity([]))).toBe(true);
    expect(usesActivity(definition([]))).toBe(false);
  });
});

describe('RPT-7 the window of a source over the record', () => {
  const window = (from: unknown, to: unknown, input: Record<string, unknown> = {}) => resolveWindow({ from: from as never, to: to as never }, input);

  it('RPT-7 takes dates and instants from literals and inputs; from is inclusive and to exclusive', () => {
    expect(window('2026-12-01', '2027-01-01')).toEqual({ ok: true, from: new Date('2026-12-01T00:00:00Z'), to: new Date('2027-01-01T00:00:00Z') });
    expect(window({ input: 'from' }, { input: 'to' }, { from: '2026-12-01T08:00:00+01:00', to: '2026-12-02T00:00:00Z' })).toEqual({ ok: true, from: new Date('2026-12-01T07:00:00Z'), to: new Date('2026-12-02T00:00:00Z') });
    // Exactly 366 days is the longest.
    expect(window('2024-01-01', '2025-01-01').ok).toBe(true);
  });

  it('RPT-7 refuses what is not a date, an inverted or empty window, and one longer than 366 days', () => {
    for (const [from, to, input] of [
      ['2026-12-01', '2026-12-01', {}],
      ['2026-12-02', '2026-12-01', {}],
      ['2025-01-01', '2026-01-03', {}],
      ['2026-02-30', '2026-03-01', {}],
      ['yesterday', '2026-03-01', {}],
      ['2026-12-01T00:00:00', '2026-12-02', {}],
      // An instant on a day or at an hour that does not exist is no instant: `Date` would roll it over.
      ['2026-02-30T00:00:00Z', '2026-03-05', {}],
      ['2026-02-27T24:00:00Z', '2026-03-05', {}],
      ['2026-02-27T10:60:00Z', '2026-03-05', {}],
      ['2026-02-27T10:00:00+25:00', '2026-03-05', {}],
      [{ input: 'from' }, '2026-12-02', { from: '2025-02-29T00:00:00+01:00' }],
      [{ input: 'from' }, '2026-12-02', {}],
      [{ input: 'from' }, '2026-12-02', { from: 20261201 }],
      [{ input: 'from' }, '2026-12-02', { from: null }],
      [{ input: 'from' }, '2026-12-02', { from: '' }],
    ] as const) {
      expect(window(from, to, input), JSON.stringify([from, to, input])).toEqual({ ok: false });
    }
  });
});

describe('RPT-8 the rows of a table, for a file', () => {
  const many = Array.from({ length: 700 }, (_, i) => ({ id: i + 1, state: i % 2 === 0 ? 'open' : 'closed', title: i === 0 ? `=cmd()\u0007 ${'x'.repeat(200)}` : `Issue ${String(i + 1)}` }));
  const blocks: ReportBlock[] = [
    { kind: 'stat', ...base },
    { kind: 'table', ...base, title: 'Open', where: [{ equals: [{ from: 'issues', value: 'state' }, { value: 'open' }] }], columns: ['id', 'title'] },
    { kind: 'bars', ...base, countBy: 'state' },
  ];
  const rowsOf = (block: number, complete = true) => reportTableRows(definition(blocks), new Map([['issues', { items: many, complete }]]), {}, block);

  it('RPT-8 are every record the block matches, not the 500 a view shows, each cell the text a view shows', () => {
    const table = rowsOf(1);
    expect(table).toMatchObject({ title: 'Open', columns: ['id', 'title'], complete: true });
    expect(table?.rows).toHaveLength(350);
    expect(table?.rows[1]).toEqual(['3', 'Issue 3']);
    // SEC-5: control characters removed and the text cut, as in the view; the formula guard is the file's.
    expect(table?.rows[0]).toEqual(['1', `=cmd() ${'x'.repeat(93)}`]);
    expect(table).not.toHaveProperty('read');
  });

  it('RPT-8 RPT-4 over a source that was cut say so, and over how many records they are', () => {
    expect(rowsOf(1, false)).toMatchObject({ complete: false, read: 700 });
  });

  it('RPT-8 a block that is no table, and a number that is no block, have none', () => {
    for (const block of [0, 2, 3, -1, 1.5, Number.NaN]) expect(rowsOf(block), String(block)).toBeUndefined();
  });

  it('RPT-8 a source that was not read is an error, never an empty file', () => {
    expect(() => reportTableRows(definition(blocks), new Map(), {}, 1)).toThrow('source issues was not read');
  });
});
