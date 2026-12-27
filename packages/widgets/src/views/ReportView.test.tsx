// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ReportView, type ReportViewModel } from './ReportView.js';

afterEach(cleanup);

const HOSTILE = '<img src=x onerror=alert(1)>';
const report = (over: Partial<ReportViewModel> = {}): ReportViewModel => ({
  id: 'release.status',
  title: 'Release status',
  complete: true,
  blocks: [
    { kind: 'stat', title: 'Issues', value: 12, complete: true },
    { kind: 'bars', title: 'By state', complete: true, bars: [{ label: 'open', value: 8 }, { label: 'closed', value: 4 }] },
    { kind: 'table', title: 'Open', complete: true, columns: ['id', 'title'], rows: [['1', 'Crash'], ['2', HOSTILE]], total: 2, shown: 2 },
  ],
  ...over,
});

describe('ReportView', () => {
  it('UI-9 shows the title and each block: a number, bars with their values, and a table', () => {
    render(<ReportView report={report()} />);
    expect(screen.getByRole('heading', { level: 2, name: 'Release status' })).toBeTruthy();
    const stat = screen.getByRole('region', { name: 'Issues' });
    expect(within(stat).getByText('12')).toBeTruthy();
    const bars = screen.getByRole('region', { name: 'By state' });
    expect(within(bars).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['open8', 'closed4']);
    // The bar is a meter scaled to the largest value: it is read out as a number too.
    expect(within(bars).getAllByRole('meter').map((m) => [m.getAttribute('value'), m.getAttribute('max')])).toEqual([['8', '8'], ['4', '8']]);
    const table = within(screen.getByRole('region', { name: 'Open' })).getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['id', 'title']);
    expect(within(table).getAllByRole('row')).toHaveLength(3);
  });

  it('UI-9 numbers that follow each other stand together in one row; a lone number stands alone', () => {
    const stat = (title: string): ReportViewModel['blocks'][number] => ({ kind: 'stat', title, value: 1, complete: true });
    const bars: ReportViewModel['blocks'][number] = { kind: 'bars', title: 'By state', complete: true, bars: [] };
    const { container } = render(<ReportView report={report({ blocks: [stat('A'), stat('B'), stat('C'), bars, stat('D')] })} />);
    const rows = [...container.querySelectorAll('.report-stats')];
    expect(rows.map((row) => [...row.querySelectorAll('h3')].map((h) => h.textContent))).toEqual([['A', 'B', 'C'], ['D']]);
    // The order of the report is the order on the page.
    expect([...container.querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['A', 'B', 'C', 'By state', 'D']);
  });

  it('UI-9 SEC-5 upstream text is shown as text, never as markup', () => {
    const { container } = render(<ReportView report={report({ blocks: [{ kind: 'bars', title: HOSTILE, complete: true, bars: [{ label: HOSTILE, value: 1 }] }, ...report().blocks] })} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getAllByText(HOSTILE).length).toBeGreaterThan(0);
  });

  it('RPT-4 a report over part of its sources says so, on the report and on each part', () => {
    render(
      <ReportView
        report={report({
          complete: false,
          blocks: [
            { kind: 'stat', title: 'Points', value: 30, complete: false, skipped: 2, read: 5000 },
            { kind: 'bars', title: 'By state', complete: true, bars: [{ label: 'open', value: 8 }], other: 3 },
            { kind: 'table', title: 'Open', complete: true, columns: ['id'], rows: [['1']], total: 700, shown: 1 },
          ],
        })}
      />,
    );
    expect(screen.getByRole('status').textContent).toBe('Incomplete: at least one part is computed over the first records only.');
    const stat = screen.getByRole('region', { name: 'Points' });
    // RPT-4: the size of the part, so a reader can tell 100 records from 5000.
    expect(within(stat).getByText('First 5,000 records only.')).toBeTruthy();
    expect(within(stat).getByText('2 records without a number were left out.')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'By state' })).getByText('Other values: 3')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Open' })).getByText('Showing 1 of 700 rows.')).toBeTruthy();
  });

  it('UI-9 an empty part says that there is nothing, not a blank', () => {
    render(<ReportView report={report({ blocks: [{ kind: 'bars', title: 'By state', complete: true, bars: [] }, { kind: 'table', title: 'Open', complete: true, columns: ['id'], rows: [], total: 0, shown: 0 }] })} />);
    expect(within(screen.getByRole('region', { name: 'By state' })).getByText('No records.')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Open' })).getByText('No records.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
