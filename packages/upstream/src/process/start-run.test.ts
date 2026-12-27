// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { Caller, ProcessDefinition } from '@mandate/core';
import { InMemoryAuditLog, InMemoryProcessRunRepository } from '@mandate/testing';
import { startRun } from './start-run.js';

const NOW = new Date('2026-12-27T02:00:00.000Z');
const MARKER = 'zz-input-value';
const bot: Caller = { subject: 'service:release-bot', groups: [], clientId: 'release-bot' };
const DEFINITION: ProcessDefinition = { id: 'release.close', title: 'Close', inputSchema: { type: 'object' }, steps: [{ id: 'found', call: 'issues.search', args: {}, require: [], submit: 'manual' }] };

function setup(failStart = false) {
  const audit = new InMemoryAuditLog();
  const runs = new InMemoryProcessRunRepository(audit);
  const started: string[] = [];
  const failures: string[] = [];
  let n = 0;
  const deps = {
    runs,
    links: {
      startProcess: (id: string) => {
        started.push(id);
        return failStart ? Promise.reject(new Error('temporal unreachable')) : Promise.resolve();
      },
    },
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => NOW,
    onStartFailure: (runId: string) => failures.push(runId),
  };
  return { audit, runs, started, failures, deps };
}

describe('PRC-7 TRG-2 starting a run', () => {
  it('TRG-2 a triggered run is stored with its trigger and the service account as starter, then its workflow starts', async () => {
    const t = setup();
    const result = await startRun(t.deps, { definition: DEFINITION, caller: bot, correlationId: 'corr-1', input: { milestone: MARKER }, configHash: 'cfg', trigger: 'nightly' });
    expect(result.ok).toBe(true);
    const run = await t.runs.get('00000000-0000-4000-8000-000000000001');
    expect(run).toMatchObject({ processId: 'release.close', trigger: 'nightly', starter: { subject: 'service:release-bot', groups: [], clientId: 'release-bot' }, status: 'running', correlationId: 'corr-1' });
    expect(t.started).toEqual(['00000000-0000-4000-8000-000000000001']);
  });

  it('PRC-9 TRG-2 SEC-3 the start is audited with the trigger, never the input', async () => {
    const t = setup();
    await startRun(t.deps, { definition: DEFINITION, caller: bot, correlationId: 'corr-1', input: { milestone: MARKER }, configHash: 'cfg', trigger: 'nightly' });
    expect(t.audit.events).toHaveLength(1);
    expect(t.audit.events[0]).toMatchObject({ action: 'process.started', actor: 'service:release-bot', details: { steps: 1, trigger: 'nightly' } });
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
  });

  it('PRC-7 a run a caller starts has no trigger', async () => {
    const t = setup();
    await startRun(t.deps, { definition: DEFINITION, caller: bot, correlationId: 'corr-1', input: {}, configHash: 'cfg' });
    expect((await t.runs.get('00000000-0000-4000-8000-000000000001'))?.trigger).toBeUndefined();
    expect(t.audit.events[0]?.details).not.toHaveProperty('trigger');
  });

  it('PRC-7 a workflow that cannot be started leaves no running run: it is stopped preparation_failed', async () => {
    const t = setup(true);
    const result = await startRun(t.deps, { definition: DEFINITION, caller: bot, correlationId: 'corr-1', input: {}, configHash: 'cfg', trigger: 'nightly' });
    expect(result).toEqual({ ok: false, reason: 'executor_unavailable', runId: '00000000-0000-4000-8000-000000000001' });
    expect(await t.runs.get('00000000-0000-4000-8000-000000000001')).toMatchObject({ status: 'stopped', stopCode: 'preparation_failed' });
    expect(t.failures).toEqual(['00000000-0000-4000-8000-000000000001']);
    expect(await t.runs.runningOfTrigger('nightly')).toBeUndefined();
  });
});
