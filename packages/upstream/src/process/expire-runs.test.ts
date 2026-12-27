// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ProcessRun } from '@mandate/core';
import { InMemoryAuditLog, InMemoryProcessRunRepository } from '@mandate/testing';
import { expireIdleRuns } from './expire-runs.js';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const HOUR = 3_600_000;

function run(n: number, idleHours: number): ProcessRun {
  const at = new Date(NOW.getTime() - idleHours * HOUR);
  return {
    id: `11111111-1111-4111-8111-00000000000${String(n)}`,
    processId: 'release.close',
    definition: { id: 'release.close', title: 'Close', inputSchema: { type: 'object' }, steps: [{ id: 'found', call: 'issues.search', args: {}, require: [], submit: 'manual' }] },
    starter: { subject: 'alice-id', groups: ['release'], clientId: 'mandate-mcp' },
    input: { state: 'zz-input-value' },
    configHash: 'h',
    correlationId: `corr-${String(n)}`,
    status: 'running',
    cancelRequested: false,
    createdAt: at,
    progressedAt: at,
  };
}

async function setup(idle: number[]) {
  const audit = new InMemoryAuditLog();
  const runs = new InMemoryProcessRunRepository(audit);
  const all = idle.map((hours, i) => run(i + 1, hours));
  for (const r of all) await runs.create(r, { id: `s-${r.id}`, actor: 'alice-id', action: 'process.started', outcome: 'ok', correlationId: r.correlationId, details: {} });
  let n = 0;
  const signalled: string[] = [];
  const deps = {
    runs,
    expireAfterHours: () => 168,
    signalRun: (id: string) => {
      signalled.push(id);
      return Promise.resolve();
    },
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => NOW,
  };
  return { audit, runs, all, deps, signalled };
}

describe('NTF-1 a run the sweep stops tells its channels', () => {
  it('NTF-1 the channels the sweep is given for the run are told that it stopped, and the audit row counts them', async () => {
    const t = await setup([200, 300]);
    const [first, second] = t.all;
    const asked: string[] = [];
    const deps = {
      ...t.deps,
      notifyTargets: (ended: ProcessRun): readonly string[] => {
        asked.push(ended.id);
        return ended.id === first?.id ? ['ops-mail', 'release-chat'] : [];
      },
    };
    expect(await expireIdleRuns(deps, 100)).toBe(2);
    expect((await t.runs.outbox.listForRun(first?.id ?? '')).map((row) => `${row.kind} ${row.target}`)).toEqual(['run_stopped ops-mail', 'run_stopped release-chat']);
    expect(await t.runs.outbox.listForRun(second?.id ?? '')).toEqual([]);
    expect(asked.sort()).toEqual([first?.id, second?.id].sort());
    const details = t.audit.events.filter((e) => e.action === 'process.ended').map((e) => [e.correlationId, e.details.notified]);
    expect(details.sort()).toEqual([['corr-1', 2], ['corr-2', 0]]);
  });

  it('NTF-1 without the function nobody is told', async () => {
    const t = await setup([200]);
    await expireIdleRuns(t.deps, 100);
    expect(t.runs.outbox.all()).toEqual([]);
    expect(t.audit.events.find((e) => e.action === 'process.ended')?.details).toMatchObject({ notified: 0 });
  });
});

describe('PRC-7 runs without progress are stopped by a sweep, whatever became of their workflow', () => {
  it('PRC-7 a running run idle for longer than process_runs.expire_after_hours stops expired; a fresher one is left', async () => {
    const t = await setup([169, 167]);
    expect(await expireIdleRuns(t.deps, 100)).toBe(1);
    const [old, fresh] = t.all;
    expect(await t.runs.get(old?.id ?? '')).toMatchObject({ status: 'stopped', stopCode: 'expired' });
    expect(await t.runs.get(fresh?.id ?? '')).toMatchObject({ status: 'running' });
  });

  it('PRC-9 SEC-3 the end is audited as the starter with the correlation ID of the run and no input', async () => {
    const t = await setup([200]);
    await expireIdleRuns(t.deps, 100);
    const ended = t.audit.events.filter((e) => e.action === 'process.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ actor: 'alice-id', clientId: 'mandate-mcp', correlationId: 'corr-1', details: { status: 'stopped', stop_code: 'expired' } });
    expect(JSON.stringify(t.audit.events)).not.toContain('zz-input-value');
  });

  it('PRC-7 the workflow of an expired run is told, and one that is gone is not an error', async () => {
    const t = await setup([200, 300]);
    const deps = { ...t.deps, signalRun: () => Promise.reject(new Error('unreachable')) };
    expect(await expireIdleRuns(deps, 100)).toBe(2);
    const again = await setup([200]);
    await expireIdleRuns(again.deps, 100);
    expect(again.signalled).toEqual([again.all[0]?.id]);
  });

  it('PRC-7 at most the limit in one pass, oldest first; a second pass takes the rest and a third finds nothing', async () => {
    const t = await setup([200, 400, 300]);
    expect(await expireIdleRuns(t.deps, 2)).toBe(2);
    expect((await t.runs.get(t.all[0]?.id ?? ''))?.status).toBe('running');
    expect(await expireIdleRuns(t.deps, 2)).toBe(1);
    expect(await expireIdleRuns(t.deps, 2)).toBe(0);
  });
});
