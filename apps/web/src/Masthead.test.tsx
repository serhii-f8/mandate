// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Masthead } from './Masthead.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubSession(status: number, session: Record<string, unknown> = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(JSON.stringify({ subject: 's-1', roles: [], csrfToken: 'x', authTime: '', fresh: false, expiresAt: '', viewAudit: false, ...session }), { status }))),
  );
}

describe('UI-10 the frame of every trusted page', () => {
  it('UI-10 names the signed-in user and marks the page that is open', async () => {
    stubSession(200, { username: 'alice' });
    render(<Masthead current="reports" />);
    expect((await screen.findByText('alice')).closest('[aria-label="Signed in as"]')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Reports' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Approvals' }).getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('link', { name: 'Mandate' }).getAttribute('href')).toBe('/app/');
  });

  it('UI-10 a session without a user name shows the subject', async () => {
    stubSession(200, {});
    render(<Masthead current="index" />);
    expect(await screen.findByText('s-1')).toBeTruthy();
  });

  it('UI-10 links the audit page only for a session that may view it (the api enforces it regardless, SEC-1)', async () => {
    for (const viewAudit of [true, false]) {
      stubSession(200, { username: 'alice', viewAudit });
      render(<Masthead current="index" />);
      await screen.findByText('alice');
      expect(screen.queryByRole('link', { name: 'Audit' }) !== null).toBe(viewAudit);
      cleanup();
    }
  });

  it('UI-10 links the processes page only for a session the api says has one, and marks it on the list and on a run', async () => {
    for (const processes of [true, false]) {
      stubSession(200, { username: 'alice', processes });
      render(<Masthead current="process" />);
      await screen.findByText('alice');
      expect(screen.queryByRole('link', { name: 'Processes' }) !== null).toBe(processes);
      if (processes) expect(screen.getByRole('link', { name: 'Processes' }).getAttribute('aria-current')).toBe('page');
      cleanup();
    }
    stubSession(200, { username: 'alice', processes: true });
    render(<Masthead current="processes" />);
    await screen.findByText('alice');
    const link = screen.getByRole('link', { name: 'Processes' });
    expect([link.getAttribute('href'), link.getAttribute('aria-current')]).toEqual(['/app/processes', 'page']);
  });

  it('UI-10 without a session it names nobody and still links the pages; the page itself starts the login', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { assign });
    stubSession(401);
    render(<Masthead current="approvals" />);
    await waitFor(() => {
      expect(fetch).toHaveBeenCalled();
    });
    expect(screen.queryByLabelText('Signed in as')).toBeNull();
    expect(screen.getByRole('link', { name: 'Credentials' })).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it('NFR-21 UI-10 the frame shows the demo line when the session says so, and none without it or without a session', async () => {
    const LINE = 'Demo installation with development secrets. Not for real data.';
    stubSession(200, { username: 'alice', demo: true });
    render(<Masthead current="index" />);
    const line = await screen.findByText(LINE);
    expect([line.tagName, line.className, line.getAttribute('role')]).toEqual(['P', 'demo', 'note']);
    expect(line.compareDocumentPosition(screen.getByRole('navigation')) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    cleanup();

    stubSession(200, { username: 'alice' });
    render(<Masthead current="index" />);
    await screen.findByText('alice');
    expect(screen.queryByText(LINE)).toBeNull();
    cleanup();

    // Without a session nothing the answer says is shown.
    stubSession(401, { demo: true });
    render(<Masthead current="index" />);
    await waitFor(() => {
      expect(fetch).toHaveBeenCalled();
    });
    expect(screen.queryByText(LINE)).toBeNull();
  });
});
