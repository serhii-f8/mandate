// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ApprovalPlan, AuditEventInput, Caller, Submission } from '@mandate/core';
import { InMemoryChangeSetRepository } from '@mandate/testing';
import { sendForApproval } from './send-for-approval.js';

const ID = '00000000-0000-4000-8000-0000000000aa';
const NOW = new Date('2026-11-17T10:00:00.000Z');
const HASH = `sha256:${'a'.repeat(64)}`;
const caller: Caller = { subject: 'alice-id', clientId: 'mandate-mcp', groups: ['content'] };
const PLAN: ApprovalPlan = { reason: 'role_always', steps: ['lead', 'owner'], widget: false, included: 1 };
const event = (id: string): AuditEventInput => ({ id, actor: 'alice-id', action: 'changeset.transition', outcome: 'ok', correlationId: 'c0', details: {} });

async function setup() {
  const repository = new InMemoryChangeSetRepository();
  await repository.create({ id: ID, operation: 'catalog.update', connection: 'shop', requester: 'alice-id', args: {}, configHash: 'cfg', correlationId: 'c0', createdAt: NOW, expiresAt: new Date('2099-01-01T00:00:00.000Z') }, event('e0'));
  await repository.appendItems(ID, [{ targetId: 'a', status: 'pending', before: {}, after: {} }]);
  const record = await repository.completePreparation(ID, { status: 'prepared', hashVersion: 1, hash: HASH, stats: await repository.stats(ID), preparedAt: NOW }, event('e1'));
  if (record === undefined) throw new Error('not prepared');
  let n = 0;
  const deps = { repository, newId: () => `id-${String(++n)}` };
  const submission: Submission = { actor: 'alice-id', groups: ['content'], clientId: 'mandate-mcp', correlationId: 'corr-s', at: NOW, role: 'editor', rule: 'role:editor/grant:0' };
  const input = { notify: new Map(), caller, correlationId: 'corr-s', record, hash: HASH, submission, plan: PLAN };
  return { repository, deps, input };
}

describe('sendForApproval: one way to ask for approval (ADR 0079)', () => {
  it('APR-1 moves a prepared change-set to pending_approval for the first step and audits the transition and the request', async () => {
    const { repository, deps, input } = await setup();
    expect(await sendForApproval(deps, input)).toEqual({ ok: true });
    const stored = await repository.get(ID);
    expect(stored).toMatchObject({ status: 'pending_approval', approvalRound: 1, awaitingRole: 'lead', submission: { actor: 'alice-id', role: 'editor' } });
    const rows = repository.audit.events.filter((e) => e.correlationId === 'corr-s');
    expect(rows.map((e) => e.action)).toEqual(['changeset.transition', 'approval.requested']);
    expect(rows.every((e) => e.actor === 'alice-id' && e.clientId === 'mandate-mcp' && e.changesetId === ID)).toBe(true);
    expect(rows[1]?.details).toMatchObject({ round: 1, step: 1, role: 'lead' });
  });

  it('SEC-9 a hash other than the stored one is refused and nothing changes', async () => {
    const { repository, deps, input } = await setup();
    expect(await sendForApproval(deps, { ...input, hash: `sha256:${'b'.repeat(64)}` })).toEqual({ ok: false, reason: 'hash_mismatch' });
    expect((await repository.get(ID))?.status).toBe('prepared');
  });

  it('APR-1 a change-set that is no longer prepared is refused as not_prepared', async () => {
    const { repository, deps, input } = await setup();
    await repository.transition(ID, ['prepared'], 'cancelled', event('e2'));
    expect(await sendForApproval(deps, input)).toEqual({ ok: false, reason: 'not_prepared' });
  });
});
