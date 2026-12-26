// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { AuditEventInput, AuditLog, PolicyDecision } from '@mandate/core';
import { loadConfigurationSources } from '@mandate/config';
import { minuteWindow, pinRefusal, recordDecision, snapshotOf, usablePin } from './index.js';

const ALLOW: PolicyDecision = { effect: 'allow', rule: 'role:r/grant:0', roles: ['r'] };
const CALLER = { subject: 'u1', groups: [] };

describe('the transport-neutral call helpers', () => {
  it('POL-4 minuteWindow is the start of the UTC minute', () => {
    expect(minuteWindow(new Date('2026-12-26T10:15:42.900Z')).toISOString()).toBe('2026-12-26T10:15:00.000Z');
  });

  it('NFR-6 snapshotOf builds one engine per configuration', async () => {
    const loaded = await loadConfigurationSources([{ file: 'a.yaml', text: 'version: 1\n' }]);
    if (!loaded.ok) throw new Error('configuration did not load');
    expect(snapshotOf(loaded.configuration).engine).toBe(snapshotOf(loaded.configuration).engine);
    expect(snapshotOf(loaded.configuration).configuration).toBe(loaded.configuration);
  });

  it('CONN-4 a missing view is unverified, and an ok view without a derived validator is schema_invalid', () => {
    expect(usablePin({ schemaFromTool: true }, undefined)).toEqual({ state: 'unverified', liveHash: null });
    expect(usablePin({ schemaFromTool: true }, { state: 'ok', liveHash: 'h' }).state).toBe('schema_invalid');
    expect(usablePin({ schemaFromTool: false }, { state: 'ok', liveHash: 'h' }).state).toBe('ok');
  });

  it('CONN-4 pinRefusal refuses every state but ok, with identifiers and the state only', () => {
    const op = { id: 'x.read', connection: 'c' };
    expect(pinRefusal(op, { state: 'ok', liveHash: 'h' })).toBeUndefined();
    expect(pinRefusal(op, { state: 'changed', liveHash: 'h' })?.auditDetails).toEqual({ operation: 'x.read', connection: 'c', errorCode: 'upstream_changed', pinState: 'changed' });
    expect(pinRefusal(op, { state: 'unverified', liveHash: null })?.auditDetails?.errorCode).toBe('upstream_unavailable');
  });

  it('POL-8 recordDecision appends one policy.decision row with the operation and change-set IDs, and reports a failed write as false', async () => {
    const rows: AuditEventInput[] = [];
    const audit: AuditLog = {
      append: (e) => {
        rows.push(e);
        return Promise.resolve();
      },
    };
    const ok = await recordDecision({ audit, newId: () => 'id-1' }, { caller: CALLER, correlationId: 'c-1' }, 'x_read', ALLOW, { operation: 'x.read', changesetId: 'cs-1' });
    expect(ok).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.action).toBe('policy.decision');
    expect(rows[0]?.changesetId).toBe('cs-1');
    expect(JSON.stringify(rows[0])).toContain('x.read');
    const failing: AuditLog = { append: () => Promise.reject(new Error('down')) };
    expect(await recordDecision({ audit: failing, newId: () => 'id-2' }, { caller: CALLER, correlationId: 'c-1' }, 'x_read', ALLOW)).toBe(false);
  });
});
