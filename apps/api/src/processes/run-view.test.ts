// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { AuditEventInput, ProcessDefinition, ProcessRun, ProcessStep } from '@mandate/core';
import { InMemoryAuditLog, InMemoryChangeSetRepository, InMemoryProcessRunRepository } from '@mandate/testing';
import { runBlock, runPage } from './run-view.js';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const RUN = '11111111-1111-4111-8111-111111111111';
const CS = '22222222-2222-4222-8222-222222222222';
const MARKER = 'zz-input-value';
const READ = 'zz-read-value';

const step = (id: string, call: string): ProcessStep => ({ id, call, args: { name: MARKER }, require: [], submit: 'manual' });
const DEFINITION: ProcessDefinition = { id: 'release.close', title: 'Close a release', inputSchema: { type: 'object' }, steps: [step('found', 'issues.search'), step('rename', 'catalog.update')] };
const event = (id: string): AuditEventInput => ({ id, actor: 'alice-id', action: 'process.step', outcome: 'ok', correlationId: 'c', details: {} });

async function setup() {
  const audit = new InMemoryAuditLog();
  const runs = new InMemoryProcessRunRepository(audit);
  const repository = new InMemoryChangeSetRepository(audit, undefined, { runs, now: () => NOW });
  const run: ProcessRun = {
    id: RUN,
    processId: 'release.close',
    definition: DEFINITION,
    starter: { subject: 'alice-id', groups: ['release'] },
    input: { milestone: MARKER },
    configHash: 'cfg',
    correlationId: 'corr-1',
    status: 'running',
    cancelRequested: false,
    createdAt: NOW,
    progressedAt: NOW,
  };
  await runs.create(run, event('e-1'));
  await runs.recordStep(RUN, 'found', ['pending'], { status: 'read_done', result: { kind: 'list', items: [{ id: READ }] } }, event('e-2'));
  await repository.create(
    {
      id: CS,
      operation: 'catalog.update',
      connection: 'shop',
      requester: 'alice-id',
      args: { name: MARKER },
      configHash: 'cfg',
      correlationId: 'corr-1',
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + 3_600_000),
      processRun: { id: RUN, position: 1 },
    },
    { id: 'e-3', actor: 'alice-id', action: 'changeset.transition', outcome: 'ok', correlationId: 'corr-1', changesetId: CS, details: {} },
  );
  await runs.recordStep(RUN, 'rename', ['pending'], { status: 'waiting', code: `auto:${CS}` }, event('e-4'));
  return { runs, repository };
}

const starter = { subject: 'alice-id', roles: ['releaser'] };
const auditor = { subject: 'eve-id', roles: ['auditor'] };
const other = { subject: 'bob-id', roles: ['releaser'] };
const access = { runs: undefined, mayViewAudit: (roles: readonly string[]) => roles.includes('auditor') };

describe('UI-8 the page view of a process run', () => {
  it('UI-8 names the process, the status and each step with its operation, status and change-set', async () => {
    const t = await setup();
    expect(await runPage({ ...access, runs: t.runs, repository: t.repository }, RUN, starter)).toEqual({
      id: RUN,
      processId: 'release.close',
      title: 'Close a release',
      status: 'running',
      startedAt: NOW.toISOString(),
      progressedAt: expect.any(String) as string,
      steps: [
        { id: 'found', operation: 'issues.search', status: 'read_done' },
        { id: 'rename', operation: 'catalog.update', status: 'waiting', changeset: { id: CS, status: 'preparing', visible: true } },
      ],
    });
  });

  it('UI-8 SEC-3 the view holds no input, no argument and no read result', async () => {
    const t = await setup();
    const view = JSON.stringify(await runPage({ ...access, runs: t.runs, repository: t.repository }, RUN, starter));
    expect(view).not.toContain(MARKER);
    expect(view).not.toContain(READ);
    expect(view).not.toContain('auto:');
  });

  it('UI-8 a stopped run shows its stop code and the code of the step that stopped it', async () => {
    const t = await setup();
    await t.runs.end(RUN, 'stopped', 'step_not_completed', event('e-5'), { stepId: 'rename', from: ['waiting'], change: { status: 'stopped', code: 'rejected' } });
    expect(await runPage({ ...access, runs: t.runs, repository: t.repository }, RUN, starter)).toMatchObject({
      status: 'stopped',
      stopCode: 'step_not_completed',
      steps: [{ id: 'found' }, { id: 'rename', status: 'stopped', code: 'rejected', changeset: { id: CS } }],
    });
  });

  it('UI-8 SEC-1 an audit viewer may see a run; a change-set they may not open is not marked visible', async () => {
    const t = await setup();
    expect(await runPage({ ...access, runs: t.runs, repository: t.repository }, RUN, auditor)).toMatchObject({ id: RUN, steps: [{ id: 'found' }, { changeset: { id: CS, visible: false } }] });
  });

  it('UI-8 SEC-1 another user, an unknown ID and a malformed ID all get nothing', async () => {
    const t = await setup();
    const deps = { ...access, runs: t.runs, repository: t.repository };
    expect(await runPage(deps, RUN, other)).toBeUndefined();
    expect(await runPage(deps, '99999999-9999-4999-8999-999999999999', starter)).toBeUndefined();
    expect(await runPage(deps, "x' OR 1=1 --", starter)).toBeUndefined();
  });
});

describe('APR-5 UI-8 the run block of a change-set', () => {
  it('APR-5 names the run, the process title, the step and its place; the link is for the starter and audit viewers', async () => {
    const t = await setup();
    const record = await t.repository.get(CS);
    if (record === undefined) throw new Error('no change-set');
    const deps = { ...access, runs: t.runs };
    const block = { id: RUN, processId: 'release.close', title: 'Close a release', step: 'rename', position: 2, of: 2 };
    expect(await runBlock(deps, record)).toEqual(block);
    expect(await runBlock(deps, record, starter)).toEqual({ ...block, visible: true });
    expect(await runBlock(deps, record, auditor)).toEqual({ ...block, visible: true });
    // An approver sees which run the step belongs to, without a link to it.
    expect(await runBlock(deps, record, other)).toEqual({ ...block, visible: false });
  });

  it('PRC-7 the block says when the run has ended, or was asked to cancel, while its change-set could still be started; never afterwards', async () => {
    const t = await setup();
    const deps = { ...access, runs: t.runs };
    const processRun = { id: RUN, position: 1 };
    expect(await runBlock(deps, { processRun, status: 'approved' })).not.toHaveProperty('ended');
    await t.runs.requestCancel(RUN);
    expect(await runBlock(deps, { processRun, status: 'approved' })).toMatchObject({ ended: true });
    await t.runs.end(RUN, 'cancelled', undefined, event('e-5'));
    for (const status of ['preparing', 'prepared', 'pending_approval', 'approved'] as const) {
      expect(await runBlock(deps, { processRun, status }), status).toMatchObject({ ended: true });
    }
    for (const status of ['executing', 'completed', 'completed_with_errors', 'failed', 'rejected', 'expired', 'cancelled', 'rolling_back', 'rolled_back'] as const) {
      expect(await runBlock(deps, { processRun, status }), status).not.toHaveProperty('ended');
    }
  });

  it('APR-5 a change-set outside a run, and one whose run cannot be read, have no block', async () => {
    const t = await setup();
    const record = await t.repository.get(CS);
    if (record === undefined) throw new Error('no change-set');
    expect(await runBlock({ ...access, runs: t.runs }, { status: 'prepared' })).toBeUndefined();
    expect(await runBlock({ ...access, runs: t.runs }, { ...record, processRun: { id: '99999999-9999-4999-8999-999999999999', position: 1 } })).toBeUndefined();
    expect(await runBlock({ ...access, runs: t.runs }, { ...record, processRun: { id: RUN, position: 7 } })).toBeUndefined();
  });
});

describe('UI-8 PRC-11 PRC-12 wait steps on the page view', () => {
  it('UI-8 PRC-14 a wait step names what it waits for and, while it waits, until when; a step that does not wait yet has no deadline', async () => {
    const audit = new InMemoryAuditLog();
    const MOVED = new Date('2026-12-26T10:00:30.000Z');
    const runs = new InMemoryProcessRunRepository(audit, { now: () => MOVED });
    const repository = new InMemoryChangeSetRepository(audit, undefined, { runs, now: () => NOW });
    const definition: ProcessDefinition = {
      ...DEFINITION,
      steps: [
        { id: 'settle', wait: { seconds: 600 }, args: {}, require: [], submit: 'manual' },
        { ...step('green', 'ci.builds.get'), poll: { everySeconds: 120, timeoutSeconds: 600 } },
      ],
    };
    const run: ProcessRun = { id: RUN, processId: 'release.close', definition, starter: { subject: 'alice-id', groups: ['release'] }, input: {}, configHash: 'cfg', correlationId: 'corr-1', status: 'running', cancelRequested: false, createdAt: NOW, progressedAt: NOW };
    await runs.create(run, event('e-1'));
    await runs.recordStep(RUN, 'settle', ['pending'], { status: 'waiting', result: { kind: 'wait', until: '2026-12-26T10:10:00.000Z' } }, event('e-2'));
    const page = await runPage({ runs, repository, mayViewAudit: () => false }, RUN, starter);
    expect(page?.steps).toEqual([
      { id: 'settle', operation: '', status: 'waiting', wait: 'time', until: '2026-12-26T10:10:00.000Z' },
      { id: 'green', operation: 'ci.builds.get', status: 'pending', wait: 'condition' },
    ]);
    // The last move: when the step began to wait.
    expect(page?.progressedAt).toBe(MOVED.toISOString());

    // PRC-14: a condition wait also says how often it looks.
    await runs.recordStep(RUN, 'settle', ['waiting'], { status: 'completed' }, event('e-3'));
    await runs.recordStep(RUN, 'green', ['pending'], { status: 'waiting', result: { kind: 'wait', until: '2026-12-26T10:20:00.000Z' } }, event('e-4'));
    expect((await runPage({ runs, repository, mayViewAudit: () => false }, RUN, starter))?.steps).toEqual([
      { id: 'settle', operation: '', status: 'completed', wait: 'time' },
      { id: 'green', operation: 'ci.builds.get', status: 'waiting', wait: 'condition', until: '2026-12-26T10:20:00.000Z', every: 120 },
    ]);

    // PRC-10: the result is cleared when the run ends, and the deadline with it.
    await runs.end(RUN, 'cancelled', undefined, event('e-5'), { stepId: 'green', from: ['waiting'], change: { status: 'stopped', code: 'cancelled' } });
    expect((await runPage({ runs, repository, mayViewAudit: () => false }, RUN, starter))?.steps[1]).toEqual({ id: 'green', operation: 'ci.builds.get', status: 'stopped', wait: 'condition', code: 'cancelled' });
  });
});

describe('UI-8 TRG-2 the page of a run a trigger started', () => {
  async function triggered() {
    const audit = new InMemoryAuditLog();
    const runs = new InMemoryProcessRunRepository(audit);
    const repository = new InMemoryChangeSetRepository(audit, undefined, { runs, now: () => NOW });
    const run: ProcessRun = { id: RUN, processId: 'release.close', definition: DEFINITION, starter: { subject: 'service:release-bot', groups: [] }, input: {}, configHash: 'cfg', correlationId: 'corr-1', status: 'running', cancelRequested: false, trigger: 'nightly', createdAt: NOW, progressedAt: NOW };
    await runs.create(run, event('e-1'));
    return { runs, repository, mayViewAudit: () => false, listsProcess: (roles: readonly string[], processId: string) => processId === 'release.close' && roles.includes('releaser') };
  }

  it('TRG-2 is served, with its trigger, to a viewer whose role lists the process', async () => {
    const page = await runPage(await triggered(), RUN, other);
    expect(page).toMatchObject({ id: RUN, trigger: 'nightly' });
  });

  it('TRG-2 SEC-1 is not served to a viewer whose roles do not list the process', async () => {
    expect(await runPage(await triggered(), RUN, { subject: 'carol-id', roles: ['support'] })).toBeUndefined();
  });

  it('SEC-1 a run a person started is not served to another person whose role lists the process', async () => {
    const t = await setup();
    expect(await runPage({ ...t, mayViewAudit: () => false, listsProcess: () => true }, RUN, other)).toBeUndefined();
  });
});
