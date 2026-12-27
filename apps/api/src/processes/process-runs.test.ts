// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { AuditEventInput, Caller, ProcessDefinition, ProcessRun, ProcessStep } from '@mandate/core';
import { InMemoryAuditLog, InMemoryChangeSetRepository, InMemoryProcessRunRepository } from '@mandate/testing';
import { ProcessRuns } from './process-runs.js';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const alice: Caller = { subject: 'alice-id', groups: ['release'], clientId: 'mandate-mcp' };
const bob: Caller = { subject: 'bob-id', groups: ['release'] };
const MARKER = 'zz-input-value';

const step = (id: string, call: string): ProcessStep => ({ id, call, args: {}, require: [], submit: 'manual' });
const DEFINITION: ProcessDefinition = { id: 'release.close', title: 'Close', inputSchema: { type: 'object' }, steps: [step('found', 'issues.search'), step('rename', 'catalog.update')] };

function setup(options: { failStart?: boolean; failSignal?: boolean; lists?: (caller: Pick<Caller, 'subject' | 'groups'>) => boolean; notifyTargets?: (run: ProcessRun) => readonly string[] } = {}) {
  const audit = new InMemoryAuditLog();
  const runs = new InMemoryProcessRunRepository(audit);
  const repository = new InMemoryChangeSetRepository(audit, undefined, { runs, now: () => NOW });
  const started: string[] = [];
  const signalled: string[] = [];
  const failures: string[] = [];
  let n = 0;
  const service = new ProcessRuns({
    runs,
    repository,
    links: {
      startProcess: (id) => {
        started.push(id);
        return options.failStart === true ? Promise.reject(new Error('temporal unreachable')) : Promise.resolve();
      },
      signalRun: (id) => {
        signalled.push(id);
        return options.failSignal === true ? Promise.reject(new Error('temporal unreachable')) : Promise.resolve();
      },
    },
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => NOW,
    onStartFailure: (runId) => failures.push(runId),
    ...(options.notifyTargets === undefined ? {} : { notifyTargets: options.notifyTargets }),
    // One fact, as the app wires it: the caller's roles list the process, or they do not.
    ...(options.lists === undefined ? {} : { listsProcess: options.lists, listedProcessIds: (caller) => (options.lists?.(caller) === true ? [DEFINITION.id] : []) }),
  });
  const start = (caller: Caller = alice) => service.start({ definition: DEFINITION, caller, correlationId: 'corr-1', input: { milestone: MARKER }, configHash: 'cfg' });
  const rows = (action: string): AuditEventInput[] => audit.events.filter((e) => e.action === action);
  return { audit, runs, repository, service, started, signalled, failures, start, rows };
}

describe('PRC-7 starting a process run', () => {
  it('PRC-7 stores the run with its definition, starter, input and configuration, then starts its one workflow', async () => {
    const t = setup();
    const result = await t.start();
    expect(result).toEqual({
      ok: true,
      view: { runId: '00000000-0000-4000-8000-000000000001', processId: 'release.close', status: 'running', progressedAt: expect.any(String) as string, steps: [{ id: 'found', status: 'pending' }, { id: 'rename', status: 'pending' }] },
    });
    expect(await t.runs.get('00000000-0000-4000-8000-000000000001')).toMatchObject({
      processId: 'release.close',
      definition: DEFINITION,
      starter: { subject: 'alice-id', groups: ['release'], clientId: 'mandate-mcp' },
      input: { milestone: MARKER },
      configHash: 'cfg',
      correlationId: 'corr-1',
      status: 'running',
      createdAt: NOW,
    });
    expect(t.started).toEqual(['00000000-0000-4000-8000-000000000001']);
  });

  it('PRC-9 SEC-3 the start is audited with the process, the run and the step count, never the input', async () => {
    const t = setup();
    await t.start();
    expect(t.rows('process.started')).toHaveLength(1);
    expect(t.rows('process.started')[0]).toMatchObject({ actor: 'alice-id', clientId: 'mandate-mcp', subject: 'release.close', correlationId: 'corr-1', details: { run_id: '00000000-0000-4000-8000-000000000001', steps: 2 } });
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
  });

  it('PRC-7 a workflow that cannot be started leaves no running run: it is stopped preparation_failed and the caller is told', async () => {
    const t = setup({ failStart: true });
    const result = await t.start();
    expect(result).toEqual({ ok: false, reason: 'executor_unavailable', runId: '00000000-0000-4000-8000-000000000001' });
    expect(await t.runs.get('00000000-0000-4000-8000-000000000001')).toMatchObject({ status: 'stopped', stopCode: 'preparation_failed' });
    expect(t.rows('process.ended')[0]).toMatchObject({ details: { status: 'stopped', stop_code: 'preparation_failed' } });
    expect(t.failures).toEqual(['00000000-0000-4000-8000-000000000001']);
  });
});

describe('PRC-7 looking at a run', () => {
  it('PRC-7 the starter sees the status, each step and the change-set a step holds', async () => {
    const t = setup();
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    const { runId } = started.view;
    await t.runs.recordStep(runId, 'found', ['pending'], { status: 'read_done', result: { kind: 'list', items: [{ id: MARKER }] } }, { id: 'e1', actor: 'alice-id', action: 'process.step', outcome: 'ok', correlationId: 'c', details: {} });
    const CS = '22222222-2222-4222-8222-222222222222';
    await t.repository.create({ id: CS, operation: 'catalog.update', connection: 'shop', requester: 'alice-id', args: {}, configHash: 'cfg', correlationId: 'c', createdAt: NOW, expiresAt: new Date(NOW.getTime() + 3_600_000), processRun: { id: runId, position: 1 } }, { id: 'e2', actor: 'alice-id', action: 'changeset.transition', outcome: 'ok', correlationId: 'c', details: {} });
    await t.runs.recordStep(runId, 'rename', ['pending'], { status: 'waiting', code: `auto:${CS}` }, { id: 'e3', actor: 'alice-id', action: 'process.step', outcome: 'ok', correlationId: 'c', details: {} });
    const view = await t.service.view(runId, alice);
    expect(view).toEqual({ runId, processId: 'release.close', status: 'running', progressedAt: expect.any(String) as string, steps: [{ id: 'found', status: 'read_done' }, { id: 'rename', status: 'waiting', changesetId: CS }] });
    // What a step read stays in the run: the view carries no result and no internal marker.
    expect(JSON.stringify(view)).not.toContain(MARKER);
    expect(JSON.stringify(view)).not.toContain('auto:');
  });

  it('PRC-7 a stopped run shows its stop code and the code of the step that stopped it', async () => {
    const t = setup();
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    const { runId } = started.view;
    await t.runs.end(runId, 'stopped', 'requirement_failed', { id: 'e1', actor: 'alice-id', action: 'process.ended', outcome: 'ok', correlationId: 'c', details: {} }, { stepId: 'found', from: ['pending'], change: { status: 'stopped', code: 'issues_still_open' } });
    expect(await t.service.view(runId, alice)).toEqual({ runId, processId: 'release.close', status: 'stopped', stopCode: 'requirement_failed', progressedAt: expect.any(String) as string, steps: [{ id: 'found', status: 'stopped', code: 'issues_still_open' }, { id: 'rename', status: 'pending' }] });
  });

  it('SEC-1 PRC-7 another caller, an unknown ID and a malformed one all see nothing', async () => {
    const t = setup();
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    expect(await t.service.view(started.view.runId, bob)).toBeUndefined();
    expect(await t.service.view('99999999-9999-4999-8999-999999999999', alice)).toBeUndefined();
    expect(await t.service.view("x' OR 1=1 --", alice)).toBeUndefined();
    expect(await t.service.view('\u0000', alice)).toBeUndefined();
  });
});

describe('PRC-7 cancelling a run', () => {
  it('PRC-7 the starter requests the cancel and the run is told', async () => {
    const t = setup();
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    expect(await t.service.cancel(started.view.runId, alice)).toBe('requested');
    expect(await t.runs.get(started.view.runId)).toMatchObject({ status: 'running', cancelRequested: true });
    expect(t.signalled).toEqual([started.view.runId]);
  });

  it('PRC-7 a signal that fails does not fail the cancel: the run sees the request at its next look', async () => {
    const t = setup({ failSignal: true });
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    expect(await t.service.cancel(started.view.runId, alice)).toBe('requested');
    expect(await t.runs.get(started.view.runId)).toMatchObject({ cancelRequested: true });
  });

  it('PRC-7 cancel on an ended run says so', async () => {
    const t = setup();
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    await t.runs.end(started.view.runId, 'completed', undefined, { id: 'e1', actor: 'alice-id', action: 'process.ended', outcome: 'ok', correlationId: 'c', details: {} });
    expect(await t.service.cancel(started.view.runId, alice)).toBe('not_running');
    expect(t.signalled).toEqual([]);
  });

  it('SEC-1 PRC-7 another caller cannot cancel and learns nothing; neither does an unknown or malformed ID', async () => {
    const t = setup();
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    expect(await t.service.cancel(started.view.runId, bob)).toBe('not_found');
    expect(await t.service.cancel('99999999-9999-4999-8999-999999999999', alice)).toBe('not_found');
    expect(await t.service.cancel('not-a-uuid', alice)).toBe('not_found');
    expect(await t.runs.get(started.view.runId)).toMatchObject({ cancelRequested: false });
  });
});

describe('TRG-2 a run a trigger started', () => {
  const bot: Caller = { subject: 'service:release-bot', groups: [], clientId: 'release-bot' };
  const carol: Caller = { subject: 'carol-id', groups: ['support'] };

  async function triggered() {
    const t = setup({ lists: (caller) => caller.groups.includes('release') });
    const started = await t.service.start({ definition: DEFINITION, caller: bot, correlationId: 'corr-1', input: {}, configHash: 'cfg', trigger: 'nightly' });
    if (!started.ok) throw new Error('not started');
    return { ...t, runId: started.view.runId };
  }

  it('TRG-2 is shown, with its trigger, to a caller whose role lists the process: its starter cannot look', async () => {
    const t = await triggered();
    expect(await t.service.view(t.runId, alice)).toMatchObject({ runId: t.runId, trigger: 'nightly', status: 'running' });
    expect(await t.service.view(t.runId, bot)).toMatchObject({ runId: t.runId });
  });

  it('TRG-2 SEC-1 a caller whose roles do not list the process sees nothing and cannot cancel', async () => {
    const t = await triggered();
    expect(await t.service.view(t.runId, carol)).toBeUndefined();
    expect(await t.service.cancel(t.runId, carol)).toBe('not_found');
    expect((await t.runs.get(t.runId))?.cancelRequested).toBe(false);
  });

  it('TRG-2 may be cancelled by a caller whose role lists the process', async () => {
    const t = await triggered();
    expect(await t.service.cancel(t.runId, alice)).toBe('requested');
    expect(t.signalled).toEqual([t.runId]);
  });

  it('SEC-1 PRC-7 a run a person started stays that person\'s, whoever else may start the process', async () => {
    const t = setup({ lists: () => true });
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    expect(await t.service.view(started.view.runId, bob)).toBeUndefined();
    expect(await t.service.cancel(started.view.runId, bob)).toBe('not_found');
  });
});

describe('PRC-13 the list of runs a caller may see', () => {
  const bot: Caller = { subject: 'service:release-bot', groups: [], clientId: 'release-bot' };
  const carol: Caller = { subject: 'carol-id', groups: ['support'] };

  it('PRC-13 SEC-1 for every caller the list holds exactly the runs get_process_run would show them: their own and, with a listing role, the triggered ones', async () => {
    const t = setup({ lists: (caller) => caller.groups.includes('release') });
    const ids: string[] = [];
    for (const [caller, trigger] of [[alice, undefined], [bob, undefined], [bot, 'nightly'], [carol, undefined]] as const) {
      const started = await t.service.start({ definition: DEFINITION, caller, correlationId: 'corr-1', input: { milestone: MARKER }, configHash: 'cfg', ...(trigger === undefined ? {} : { trigger }) });
      if (!started.ok) throw new Error('not started');
      ids.push(started.view.runId);
    }
    const [alices, bobs, nightly, carols] = ids;
    const listed = async (caller: Caller): Promise<string[]> => (await t.service.list({ limit: 50 }, caller)).runs.map((row) => row.id).sort();
    const shown = async (caller: Caller): Promise<string[]> => {
      const seen: string[] = [];
      for (const id of ids) if ((await t.service.view(id, caller)) !== undefined) seen.push(id);
      return seen.sort();
    };
    expect(await listed(alice)).toEqual([alices, nightly].sort());
    expect(await listed(bob)).toEqual([bobs, nightly].sort());
    // A role that lists no process: her own run, and not the triggered one.
    expect(await listed(carol)).toEqual([carols]);
    for (const caller of [alice, bob, carol, bot]) expect(await listed(caller), caller.subject).toEqual(await shown(caller));
  });

  it('PRC-13 SEC-3 a row names no starter and holds nothing of the input', async () => {
    const t = setup({ lists: () => true });
    await t.start();
    const page = await t.service.list({ limit: 50 }, alice);
    expect(page.runs).toEqual([expect.objectContaining({ processId: 'release.close', title: 'Close', status: 'running', mine: true })]);
    expect(page.runs[0]).not.toHaveProperty('starter');
    expect(JSON.stringify(page)).not.toContain(MARKER);
  });
});

describe('PRC-11 PRC-7 cancelling a run that waits at a wait step', () => {
  const WAITING: ProcessDefinition = { id: 'release.close', title: 'Close', inputSchema: { type: 'object' }, steps: [{ id: 'settle', wait: { seconds: 2_592_000 }, args: {}, require: [], submit: 'manual' }, step('found', 'issues.search')] };

  async function waiting(options: Parameters<typeof setup>[0] = {}) {
    const t = setup(options);
    const started = await t.service.start({ definition: WAITING, caller: alice, correlationId: 'corr-1', input: {}, configHash: 'cfg' });
    if (!started.ok) throw new Error('not started');
    const runId = started.view.runId;
    await t.runs.recordStep(runId, 'settle', ['pending'], { status: 'waiting', result: { kind: 'wait', until: '2027-01-25T10:00:00.000Z' } }, { id: 'e-wait', actor: 'alice-id', action: 'process.step', subject: 'release.close', outcome: 'ok', correlationId: 'corr-1', details: {} });
    return { ...t, runId };
  }

  it('PRC-11 the run ends cancelled at once: its workflow sleeps until the wait ends and would not look before', async () => {
    const t = await waiting();
    expect(await t.service.cancel(t.runId, alice)).toBe('requested');
    expect(await t.runs.get(t.runId)).toMatchObject({ status: 'cancelled' });
    expect(t.rows('process.ended')).toMatchObject([{ actor: 'alice-id', subject: 'release.close', correlationId: 'corr-1', details: { run_id: t.runId, status: 'cancelled' } }]);
    expect(t.signalled).toEqual([t.runId]);
  });

  it('NTF-1 the cancel that ends a waiting run tells the run\'s channels, and the audit row counts them', async () => {
    const asked: string[] = [];
    const t = await waiting({
      notifyTargets: (run) => {
        asked.push(`${run.id} ${run.starter.subject} ${run.processId}`);
        return ['ops-mail'];
      },
    });
    await t.service.cancel(t.runId, alice);
    expect(asked).toEqual([`${t.runId} alice-id release.close`]);
    expect((await t.runs.outbox.listForRun(t.runId)).map((row) => `${row.kind} ${row.target}`)).toEqual(['run_stopped ops-mail']);
    expect(t.rows('process.ended')[0]?.details).toMatchObject({ status: 'cancelled', notified: 1 });
    // A second cancel finds the run ended and tells nobody again.
    expect(await t.service.cancel(t.runId, alice)).toBe('not_running');
    expect(await t.runs.outbox.listForRun(t.runId)).toHaveLength(1);
  });

  it('NTF-1 a start that fails tells nobody: the caller has the answer in hand', async () => {
    const t = setup({ failStart: true, notifyTargets: () => ['ops-mail'] });
    await t.start();
    expect(t.runs.outbox.all()).toEqual([]);
    expect(t.rows('process.ended')[0]?.details).not.toHaveProperty('notified');
  });

  it('PRC-7 a run that waits on a change-set, or has not reached a wait, is told as before and ends at its next look', async () => {
    const t = setup();
    const started = await t.start();
    if (!started.ok) throw new Error('not started');
    expect(await t.service.cancel(started.view.runId, alice)).toBe('requested');
    expect(await t.runs.get(started.view.runId)).toMatchObject({ status: 'running', cancelRequested: true });
  });
});
