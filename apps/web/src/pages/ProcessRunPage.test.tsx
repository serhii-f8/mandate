// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessRunPage, STOP_CODE_TEXT } from './ProcessRunPage.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ID = '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b';
const CS = '44444444-4444-4444-8444-444444444444';
const run = {
  id: ID,
  processId: 'release.close',
  title: 'Close a release',
  status: 'running',
  startedAt: '2030-01-01T00:00:00.000Z',
  steps: [
    { id: 'found', operation: 'issues.search', status: 'read_done' },
    { id: 'rename', operation: 'issues.update', status: 'waiting', changeset: { id: CS, status: 'pending_approval', visible: true } },
    { id: 'after', operation: 'issues.comment', status: 'pending' },
  ],
};

function stub(status: number, body: unknown): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }),
  );
  return urls;
}

describe('UI-8 the page of a process run', () => {
  it('UI-8 shows the process, the status and the steps in order with their status in words', async () => {
    const urls = stub(200, run);
    render(<ProcessRunPage id={ID} />);
    await screen.findByRole('heading', { name: 'Close a release' });
    expect(urls).toEqual([`/api/v1/process-runs/${ID}`]);
    expect(screen.getByText('release.close')).toBeTruthy();
    const steps = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(steps).toEqual(['1found issues.search Read', '2rename issues.update Waiting for its change-set pending_approval', '3after issues.comment Not reached']);
  });

  it('UI-8 marks where each step stands and the step the run stands at', async () => {
    stub(200, { ...run, steps: [...run.steps.slice(0, 2), { id: 'none', operation: 'issues.close', status: 'skipped_empty' }, { id: 'broke', operation: 'issues.comment', status: 'stopped' }, run.steps[2]] });
    render(<ProcessRunPage id={ID} />);
    await screen.findByRole('heading', { name: 'Close a release' });
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-state'))).toEqual(['done', 'current', 'skipped', 'stopped', 'pending']);
    expect(items.map((li) => li.getAttribute('aria-current'))).toEqual([null, 'step', null, null, null]);
  });

  it('UI-8 a run that is running is read again, and a finished one is not', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const urls = stub(200, run);
    render(<ProcessRunPage id={ID} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(urls).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(urls).toHaveLength(2);
    cleanup();
    const finished = stub(200, { ...run, status: 'completed' });
    render(<ProcessRunPage id={ID} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(finished).toHaveLength(1);
  });

  it('UI-8 a write step links to its change-set only when the server marked it visible', async () => {
    stub(200, run);
    render(<ProcessRunPage id={ID} />);
    const link = await screen.findByRole('link', { name: 'pending_approval' });
    expect(link.getAttribute('href')).toBe(`/app/changesets/${CS}`);
    cleanup();
    stub(200, { ...run, steps: [{ id: 'rename', operation: 'issues.update', status: 'waiting', changeset: { id: CS, status: 'pending_approval', visible: false } }] });
    render(<ProcessRunPage id={ID} />);
    await screen.findByText('pending_approval');
    expect(screen.queryByRole('link', { name: 'pending_approval' })).toBeNull();
  });

  it('UI-8 a stopped run says why in words, and names the code of the step that stopped it', async () => {
    stub(200, { ...run, status: 'stopped', stopCode: 'requirement_failed', steps: [{ id: 'found', operation: 'issues.search', status: 'stopped', code: 'issues_still_open' }] });
    render(<ProcessRunPage id={ID} />);
    await screen.findByText('Stopped: a requirement of a step did not hold.');
    expect(screen.getByText('issues_still_open')).toBeTruthy();
  });

  it('UI-8 every stop code has its text', () => {
    expect(STOP_CODE_TEXT).toEqual({
      step_not_completed: "a step's change-set did not complete.",
      policy_denied: 'policy denied a step.',
      invalid_arguments: 'the arguments of a step were not valid.',
      requirement_failed: 'a requirement of a step did not hold.',
      read_truncated: 'a step read more than a run may hold, or only part of a list.',
      read_failed: 'a step could not read from the upstream system.',
      operation_missing: 'the operation of a step is no longer configured.',
      preparation_failed: 'a step could not be prepared.',
      expired: 'the run made no progress for too long.',
      wait_timeout: 'a condition a step waited for did not hold in time.',
      unconfirmed_write: 'a write of a scheduled run needed no approval, and nobody was there to confirm it.',
    });
  });

  it('UI-8 PRC-11 PRC-12 a waiting wait step says what it waits for, not that it waits for a change-set', async () => {
    stub(200, {
      ...run,
      steps: [
        { id: 'settle', operation: '', status: 'waiting', wait: 'time' },
        { id: 'green', operation: 'ci.builds.get', status: 'waiting', wait: 'condition' },
      ],
    });
    render(<ProcessRunPage id={ID} />);
    await waitFor(() => {
      expect(screen.getByText('Waiting for the set time')).toBeDefined();
    });
    expect(screen.getByText('Waiting for its condition')).toBeDefined();
    expect(screen.queryByText('Waiting for its change-set')).toBeNull();
  });

  it('UI-8 a 404 shows not found; a code the page does not know is shown as it is (SEC-5: as text)', async () => {
    stub(404, { error: 'not_found' });
    render(<ProcessRunPage id={ID} />);
    await screen.findByText('Process run not found.');
    cleanup();
    stub(200, { ...run, status: 'stopped', stopCode: '<b>new_code</b>', steps: [] });
    const { container } = render(<ProcessRunPage id={ID} />);
    await screen.findByText('Stopped: <b>new_code</b>');
    expect(container.querySelector('b')).toBeNull();
  });

  it('UI-8 a 401 starts a login that returns to the page', async () => {
    stub(401, {});
    const assign = vi.fn();
    // The pages only call location.assign; jsdom's own assign cannot be spied on.
    const spy = vi.spyOn(window, 'location', 'get').mockReturnValue({ assign } as unknown as Location);
    render(<ProcessRunPage id={ID} />);
    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith(`/auth/login?return_to=${encodeURIComponent(`/app/processes/${ID}`)}`);
    });
    spy.mockRestore();
  });

  it('UI-8 TRG-2 says which trigger started the run; a run a person started says nothing of the kind', async () => {
    stub(200, { ...run, trigger: 'nightly' });
    const first = render(<ProcessRunPage id={ID} />);
    await screen.findByRole('heading', { name: 'Close a release' });
    expect(screen.getByText(/by the trigger/).textContent).toContain('nightly');
    first.unmount();
    stub(200, run);
    render(<ProcessRunPage id={ID} />);
    await screen.findByRole('heading', { name: 'Close a release' });
    expect(screen.queryByText(/by the trigger/)).toBeNull();
  });
});

describe('PRC-14 UI-8 what a waiting step waits for, and when the run last moved', () => {
  it('PRC-14 a step that waits for a time says until when; one that waits for a condition says how often it looks and when it gives up', async () => {
    const until = '2030-01-01T10:20:00.000Z';
    stub(200, {
      ...run,
      progressedAt: '2030-01-01T09:00:00.000Z',
      steps: [
        { id: 'settle', operation: '', status: 'waiting', wait: 'time', until },
        { id: 'green', operation: 'ci.builds.get', status: 'waiting', wait: 'condition', until, every: 120 },
        { id: 'slow', operation: 'ci.builds.get', status: 'waiting', wait: 'condition', until, every: 45 },
        { id: 'later', operation: 'ci.builds.get', status: 'pending', wait: 'condition' },
      ],
    });
    render(<ProcessRunPage id={ID} />);
    await screen.findByRole('heading', { name: 'Close a release' });
    const [time, condition, seconds, later] = screen.getAllByRole('listitem');
    // A wait for a time has no operation to name.
    expect(time?.textContent).toMatch(/^1settle {2}Waiting until /);
    expect(condition?.textContent).toMatch(/^2green ci\.builds\.get Checks every 2 minutes, gives up /);
    expect(seconds?.textContent).toMatch(/^3slow ci\.builds\.get Checks every 45 seconds, gives up /);
    expect(later?.textContent).toBe('4later ci.builds.get Not reached');
    // The deadlines are times a machine can read too.
    expect([...document.querySelectorAll('.run-steps time')].map((t) => t.getAttribute('datetime'))).toEqual([until, until, until]);
    expect(document.querySelector('.run-meta')?.textContent).toMatch(/last moved /);
    expect([...document.querySelectorAll('.run-meta time')].map((t) => t.getAttribute('datetime'))).toEqual(['2030-01-01T00:00:00.000Z', '2030-01-01T09:00:00.000Z']);
  });

  it('PRC-14 a waiting step without a deadline, as an older api answers, reads as before', async () => {
    stub(200, { ...run, steps: [{ id: 'settle', operation: '', status: 'waiting', wait: 'time' }] });
    render(<ProcessRunPage id={ID} />);
    await screen.findByRole('heading', { name: 'Close a release' });
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['1settle  Waiting for the set time']);
    expect(document.querySelector('.run-meta')?.textContent).not.toMatch(/last moved/);
  });
});
