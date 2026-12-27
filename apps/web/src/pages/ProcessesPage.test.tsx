// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessesPage } from './ProcessesPage.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/app/processes');
});

const A = '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b';
const B = '44444444-4444-4444-8444-444444444444';
const C = '55555555-5555-4555-8555-555555555555';
const mine = { id: A, processId: 'release.close', title: 'Close a release', status: 'running', startedAt: '2030-01-01T08:00:00.000Z', progressedAt: '2030-01-01T09:00:00.000Z', mine: true };
const nightly = { id: B, processId: 'release.check', title: 'Check the release', status: 'stopped', stopCode: 'read_failed', startedAt: '2030-01-01T02:00:00.000Z', progressedAt: '2030-01-01T02:00:05.000Z', trigger: 'nightly', mine: false };
const others = { id: C, processId: 'release.close', title: 'Close a release', status: 'completed', startedAt: '2029-12-31T08:00:00.000Z', progressedAt: '2029-12-31T08:30:00.000Z', mine: false, starter: 'bob-id' };
const startable = {
  id: 'release.close',
  title: 'Close a release',
  description: 'Closes the milestone once nothing is open.',
  inputSchema: { type: 'object', required: ['milestone', 'project'], properties: { milestone: { type: 'string' }, project: { type: 'string' } } },
  triggers: [{ id: 'nightly', schedule: '0 2 * * *', timeZone: 'Europe/Kyiv' }],
};

/** Answers the list by its query and the catalogue; records every address asked. */
function stub(runs: (query: URLSearchParams) => { status?: number; body: unknown }, processes: unknown[] = [startable]): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      if (url === '/api/v1/processes') return Promise.resolve(new Response(JSON.stringify({ processes }), { status: 200 }));
      const answer = runs(new URL(url, 'http://localhost').searchParams);
      return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 }));
    }),
  );
  return urls;
}

const rowsText = (): string[][] =>
  within(screen.getByRole('table'))
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell').map((cell) => cell.textContent));

describe('UI-11 the page of process runs', () => {
  it('UI-11 lists the runs with the process linked to the run, the status in words, the times and who started each', async () => {
    const urls = stub(() => ({ body: { runs: [mine, nightly, others] } }));
    render(<ProcessesPage />);
    await screen.findByRole('table');
    expect(urls).toContain('/api/v1/process-runs');
    const rows = rowsText();
    expect(rows.map((cells) => [cells[0], cells[1], cells[4]])).toEqual([
      ['Close a release', 'Running', 'You'],
      ['Check the release', 'Stopped: a step could not read from the upstream system.', 'Schedule nightly'],
      ['Close a release', 'Completed', 'bob-id'],
    ]);
    expect(screen.getAllByRole('link', { name: 'Close a release' }).map((a) => a.getAttribute('href'))).toEqual([`/app/processes/${A}`, `/app/processes/${C}`]);
    // Times a machine can read: started and last moved.
    expect([...document.querySelectorAll('tbody tr:first-child time')].map((t) => t.getAttribute('datetime'))).toEqual([mine.startedAt, mine.progressedAt]);
    expect(screen.getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['Process', 'Status', 'Started', 'Last moved', 'Started by']);
  });

  it('UI-11 the status filter is a set of links; the one that is open is marked and is what the list is asked for', async () => {
    window.history.replaceState(null, '', '/app/processes?status=stopped');
    const urls = stub((query) => ({ body: { runs: query.get('status') === 'stopped' ? [nightly] : [mine, nightly] } }));
    render(<ProcessesPage />);
    await screen.findByRole('table');
    expect(urls).toContain('/api/v1/process-runs?status=stopped');
    expect(rowsText()).toHaveLength(1);
    const filter = screen.getByRole('navigation', { name: 'Status' });
    expect(within(filter).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('aria-current')])).toEqual([
      ['All', '/app/processes', null],
      ['Running', '/app/processes?status=running', null],
      ['Stopped', '/app/processes?status=stopped', 'page'],
      ['Completed', '/app/processes?status=completed', null],
      ['Cancelled', '/app/processes?status=cancelled', null],
    ]);
  });

  it('UI-11 a status the address names that is not one, or that the api refuses, is dropped: every run is listed', async () => {
    window.history.replaceState(null, '', '/app/processes?status=expired');
    let urls = stub(() => ({ body: { runs: [mine] } }));
    render(<ProcessesPage />);
    await screen.findByRole('table');
    expect(urls.filter((u) => u.startsWith('/api/v1/process-runs'))).toEqual(['/api/v1/process-runs']);
    cleanup();

    window.history.replaceState(null, '', '/app/processes?status=running');
    urls = stub((query) => (query.has('status') ? { status: 400, body: { error: 'bad_query' } } : { body: { runs: [mine] } }));
    render(<ProcessesPage />);
    await screen.findByRole('table');
    expect(urls.filter((u) => u.startsWith('/api/v1/process-runs'))).toEqual(['/api/v1/process-runs?status=running', '/api/v1/process-runs']);
    expect(within(screen.getByRole('navigation', { name: 'Status' })).getByRole('link', { name: 'All' }).getAttribute('aria-current')).toBe('page');
  });

  it('UI-11 "Show more" asks for the runs after the last and adds them; it goes away when there are no more', async () => {
    const urls = stub((query) => (query.get('cursor') === 'next-1' ? { body: { runs: [others] } } : { body: { runs: [mine, nightly], nextCursor: 'next-1' } }));
    render(<ProcessesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    await waitFor(() => {
      expect(rowsText()).toHaveLength(3);
    });
    expect(urls).toContain('/api/v1/process-runs?cursor=next-1');
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('UI-11 "Show more" pressed twice before the answer asks once and adds the runs once', async () => {
    const urls = stub((query) => (query.get('cursor') === 'next-1' ? { body: { runs: [others] } } : { body: { runs: [mine, nightly], nextCursor: 'next-1' } }));
    render(<ProcessesPage />);
    const button = await screen.findByRole('button', { name: 'Show more' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => {
      expect(rowsText()).toHaveLength(3);
    });
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(rowsText()).toHaveLength(3);
    expect(urls.filter((u) => u.includes('cursor='))).toEqual(['/api/v1/process-runs?cursor=next-1']);
  });

  it('UI-11 a "Show more" that fails keeps what is listed, says so, and can be pressed again', async () => {
    let fail = true;
    stub((query) => {
      if (query.get('cursor') !== 'next-1') return { body: { runs: [mine, nightly], nextCursor: 'next-1' } };
      if (fail) return { status: 500, body: {} };
      return { body: { runs: [others] } };
    });
    render(<ProcessesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect((await screen.findByRole('alert')).textContent).toBe('More runs could not be loaded. Try again.');
    expect(rowsText()).toHaveLength(2);
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => {
      expect(rowsText()).toHaveLength(3);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('UI-11 without a run it says so, and names the filter when one is set', async () => {
    stub(() => ({ body: { runs: [] } }));
    render(<ProcessesPage />);
    expect(await screen.findByText('No process run yet.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    cleanup();
    window.history.replaceState(null, '', '/app/processes?status=cancelled');
    stub(() => ({ body: { runs: [] } }));
    render(<ProcessesPage />);
    expect(await screen.findByText('No run is cancelled.')).toBeTruthy();
  });

  it('UI-11 names the processes the viewer can start: what each needs and when a schedule starts it; the page starts nothing', async () => {
    stub(() => ({ body: { runs: [] } }));
    render(<ProcessesPage />);
    const section = (await screen.findByRole('heading', { name: 'Processes you can start' })).closest('section');
    if (section === null) throw new Error('no section');
    const item = within(section).getByRole('listitem');
    expect(within(item).getByText('Close a release')).toBeTruthy();
    expect(within(item).getByText('release.close')).toBeTruthy();
    expect(within(item).getByText('Closes the milestone once nothing is open.')).toBeTruthy();
    expect(item.textContent).toContain('Needs milestone, project');
    expect(item.textContent).toContain('Started by the schedule nightly: 0 2 * * * (Europe/Kyiv)');
    // UI-11: read-only. No form, no button: a run is started from an AI client or by a schedule.
    expect(section.querySelector('form, button, input')).toBeNull();
    expect(section.textContent).toContain('from your AI client');
  });

  it('UI-11 a viewer who can start nothing is told so, and still sees the runs', async () => {
    stub(() => ({ body: { runs: [nightly] } }), []);
    render(<ProcessesPage />);
    await screen.findByRole('table');
    expect(screen.getByText('No process is available for you to start.')).toBeTruthy();
  });

  it('UI-11 without a session the page starts the login and comes back here', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { assign, search: '', pathname: '/app/processes' });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 401 }))));
    render(<ProcessesPage />);
    await waitFor(() => {
      expect(assign).toHaveBeenCalled();
    });
    expect(String(assign.mock.calls[0]?.[0])).toContain(encodeURIComponent('/app/processes'));
  });

  it('UI-11 an api that fails says the page could not be loaded', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 500 }))));
    render(<ProcessesPage />);
    expect((await screen.findByRole('alert')).textContent).toBe('The page could not be loaded.');
  });
});
