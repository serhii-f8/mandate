// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

describe('ReportView: an average and a download', () => {
  it('RPT-3 an average says over how many records it is, and how many had no number', () => {
    render(<ReportView report={report({ blocks: [{ kind: 'stat', title: 'Time to approval', value: 61.5, counted: 2, skipped: 1, complete: true }] })} />);
    const stat = screen.getByRole('region', { name: 'Time to approval' });
    expect(within(stat).getByText('61.5')).toBeTruthy();
    expect(within(stat).getByText('Average over 2 of 3 records; 1 without a number was left out.')).toBeTruthy();
  });

  it('RPT-3 an average over every record says so in fewer words, and one over none is no number, never a zero', () => {
    render(
      <ReportView
        report={report({
          blocks: [
            { kind: 'stat', title: 'Whole', value: 4, counted: 3, complete: true },
            { kind: 'stat', title: 'Nothing', value: 0, counted: 0, skipped: 2, complete: true },
          ],
        })}
      />,
    );
    expect(within(screen.getByRole('region', { name: 'Whole' })).getByText('Average over 3 records.')).toBeTruthy();
    const nothing = screen.getByRole('region', { name: 'Nothing' });
    expect(within(nothing).getByText('No number')).toBeTruthy();
    expect(within(nothing).queryByText('0')).toBeNull();
    expect(within(nothing).getByText('None of 2 records has a number to average.')).toBeTruthy();
  });

  it('RPT-8 UI-9 a table with rows offers its download where the host gives one, and names the block; a widget gives none', () => {
    const onDownload = vi.fn();
    const blocks: ReportViewModel['blocks'] = [
      { kind: 'stat', title: 'Issues', value: 12, complete: true },
      { kind: 'table', title: 'Open', complete: true, columns: ['id'], rows: [['1']], total: 1, shown: 1 },
      { kind: 'table', title: 'Empty', complete: true, columns: ['id'], rows: [], total: 0, shown: 0 },
    ];
    const { unmount } = render(<ReportView report={report({ blocks })} onDownload={onDownload} />);
    const buttons = screen.getAllByRole('button', { name: 'Download CSV' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(within(screen.getByRole('region', { name: 'Open' })).getByRole('button', { name: 'Download CSV' }));
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(1);
    unmount();
    render(<ReportView report={report({ blocks })} />);
    expect(screen.queryByRole('button', { name: 'Download CSV' })).toBeNull();
  });

  it('RPT-8 a download in progress cannot be started twice, and one that failed says so beside its table', () => {
    const blocks: ReportViewModel['blocks'] = [{ kind: 'table', title: 'Open', complete: true, columns: ['id'], rows: [['1']], total: 1, shown: 1 }];
    const { rerender } = render(<ReportView report={report({ blocks })} onDownload={vi.fn()} download={{ block: 0, state: 'busy' }} />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Download CSV' }).disabled).toBe(true);
    rerender(<ReportView report={report({ blocks })} onDownload={vi.fn()} download={{ block: 0, state: 'failed', message: 'The file could not be made now. Try again later.' }} />);
    expect(within(screen.getByRole('region', { name: 'Open' })).getByRole('alert').textContent).toBe('The file could not be made now. Try again later.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Download CSV' }).disabled).toBe(false);
  });
});
