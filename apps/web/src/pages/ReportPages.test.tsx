// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportPage } from './ReportPage.js';
import { ReportsPage } from './ReportsPage.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SESSION = { subject: 's', roles: [], csrfToken: 'csrf-1', authTime: '2030-01-01T00:00:00.000Z', fresh: true, expiresAt: '2030-01-01T08:00:00.000Z', viewAudit: false };
const DESCRIBED = {
  id: 'release.status',
  title: 'Release status',
  description: 'Open and closed issues of a milestone.',
  inputSchema: {
    type: 'object',
    required: ['milestone'],
    properties: {
      milestone: { type: 'string', title: 'Milestone' },
      state: { type: 'string', enum: ['open', 'closed'] },
      limit: { type: 'integer' },
      mine: { type: 'boolean' },
      labels: { type: 'array', items: { type: 'string' } },
    },
  },
};
const RESULT = { report: { id: 'release.status', title: 'Release status', complete: true, blocks: [{ kind: 'stat', title: 'Issues', value: 12, complete: true }] } };

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** Answers by address; `result` is what the computation answers. */
function stub(options: { described?: unknown; describedStatus?: number; result?: unknown; resultStatus?: number; retryAfter?: string; list?: unknown } = {}): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}) });
      const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
      if (url === '/api/v1/session') return answer(200, SESSION);
      if (url === '/api/v1/reports') return answer(200, options.list ?? { reports: [] });
      if (url.endsWith('/result')) return answer(options.resultStatus ?? 200, options.result ?? RESULT, options.retryAfter === undefined ? {} : { 'retry-after': options.retryAfter });
      return answer(options.describedStatus ?? 200, options.described ?? DESCRIBED);
    }),
  );
  return calls;
}

describe('UI-9 the report list', () => {
  it('UI-9 links each report the viewer is listed, with its description', async () => {
    stub({ list: { reports: [DESCRIBED, { id: 'catalog.overview', title: 'Catalog overview', inputSchema: { type: 'object' } }] } });
    render(<ReportsPage />);
    const link = await screen.findByRole('link', { name: 'Release status' });
    expect(link.getAttribute('href')).toBe('/app/reports/release.status');
    expect(screen.getByText('Open and closed issues of a milestone.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Catalog overview' }).getAttribute('href')).toBe('/app/reports/catalog.overview');
  });

  it('UI-9 says so when no report is available', async () => {
    stub();
    render(<ReportsPage />);
    expect(await screen.findByText('No report is available to you.')).toBeTruthy();
  });
});

describe('UI-9 the page of a report', () => {
  it('UI-9 builds the form from the input schema: text, a choice, a number, a checkbox, and JSON for anything else', async () => {
    stub();
    render(<ReportPage id="release.status" />);
    await screen.findByRole('heading', { level: 1, name: 'Release status' });
    expect(screen.getByLabelText<HTMLInputElement>('Milestone (required)').type).toBe('text');
    expect(within(screen.getByLabelText('state')).getAllByRole('option').map((o) => o.textContent)).toEqual(['', 'open', 'closed']);
    expect(screen.getByLabelText<HTMLInputElement>('limit').type).toBe('number');
    expect(screen.getByLabelText<HTMLInputElement>('mine').type).toBe('checkbox');
    expect(screen.getByLabelText('labels (JSON)').tagName).toBe('TEXTAREA');
    // Nothing is computed until the viewer asks.
    expect(screen.queryByRole('region', { name: 'Issues' })).toBeNull();
  });

  it('UI-9 SEC-8 Show posts the typed input with the CSRF token and shows the report', async () => {
    const calls = stub();
    render(<ReportPage id="release.status" />);
    fireEvent.change(await screen.findByLabelText('Milestone (required)'), { target: { value: 'v1.2' } });
    fireEvent.change(screen.getByLabelText('limit'), { target: { value: '5' } });
    fireEvent.click(screen.getByLabelText('mine'));
    fireEvent.change(screen.getByLabelText('labels (JSON)'), { target: { value: '["bug"]' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(within(await screen.findByRole('region', { name: 'Issues' })).getByText('12')).toBeTruthy();
    const sent = calls.find((c) => c.method === 'POST');
    expect(sent?.url).toBe('/api/v1/reports/release.status/result');
    expect(sent?.headers['x-csrf-token']).toBe('csrf-1');
    // An empty optional field is left out; a number is a number, not text.
    expect(sent?.body).toEqual({ input: { milestone: 'v1.2', limit: 5, mine: true, labels: ['bug'] } });
    // The input is never in an address (SEC-3).
    expect(calls.every((c) => !c.url.includes('v1.2'))).toBe(true);
  });

  it('UI-9 a field that is not valid JSON is refused in the form and nothing is sent', async () => {
    const calls = stub();
    render(<ReportPage id="release.status" />);
    fireEvent.change(await screen.findByLabelText('Milestone (required)'), { target: { value: 'v1' } });
    fireEvent.change(screen.getByLabelText('labels (JSON)'), { target: { value: '[bug' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect((await screen.findByRole('alert')).textContent).toBe('labels is not valid JSON.');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('UI-9 a report without input is computed as soon as the page opens', async () => {
    const calls = stub({ described: { id: 'release.status', title: 'Release status', inputSchema: { type: 'object' } } });
    render(<ReportPage id="release.status" />);
    expect(within(await screen.findByRole('region', { name: 'Issues' })).getByText('12')).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ input: {} });
  });

  it.each([
    [403, { error: 'policy_denied', source: 'issues', detail: 'out_of_scope' }, undefined, 'Policy does not allow you to read what this report needs (issues: out_of_scope). Nothing is shown.'],
    [403, { error: 'policy_denied' }, undefined, 'Policy does not allow you to read what this report needs. Nothing is shown.'],
    [502, { error: 'read_failed', source: 'issues', detail: 'upstream_error' }, undefined, 'The report could not read from the upstream system (issues: upstream_error). Nothing is shown.'],
    [400, { error: 'invalid_input' }, undefined, 'The input is not valid for this report.'],
    [429, { error: 'rate_limited' }, '30', 'Too many requests. Try again in 30 seconds.'],
    [503, { error: 'unavailable' }, undefined, 'The report could not be computed now. Try again later.'],
    [403, { error: 'csrf' }, undefined, 'The report could not be computed now. Try again later.'],
  ])('RPT-5 an answer %i %o is said in words, and no part of a report is shown', async (resultStatus, result, retryAfter, message) => {
    stub({ resultStatus, result, ...(retryAfter === undefined ? {} : { retryAfter }) });
    render(<ReportPage id="release.status" />);
    fireEvent.change(await screen.findByLabelText('Milestone (required)'), { target: { value: 'v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(message);
    });
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('UI-9 a report the viewer is not listed is not found', async () => {
    stub({ describedStatus: 404, described: { error: 'not_found' } });
    render(<ReportPage id="release.status" />);
    expect(await screen.findByText('Report not found.')).toBeTruthy();
  });
});
