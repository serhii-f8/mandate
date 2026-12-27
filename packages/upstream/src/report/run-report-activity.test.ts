// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources } from '@mandate/config';
import type { ActivityKind, ActivityRecords, ReadPage, UpstreamReader } from '@mandate/core';
import { InMemoryAuditLog, InMemoryRateCounter } from '@mandate/testing';
import { runReport } from './run-report.js';

const yaml = (options: { callsPerMinute?: number; maxRecords?: number } = {}): string => `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: milestones.list
    connection: tracker
    risk: read
    description: Milestones of a state.
    upstream: { method: GET, path: /milestones, query: { state: { arg: state } } }
    input_schema: { type: object, additionalProperties: false, required: [state], properties: { state: { type: string } } }
    paging: none
reports:
  - id: activity
    title: Activity
    input_schema: { type: object, additionalProperties: false, required: [from, to, state], properties: { from: { type: string }, to: { type: string }, state: { type: string } } }
    sources:
      - { id: milestones, call: milestones.list, args: { state: { input: state } } }
      - { id: changes, records: changesets, window: { from: { input: from }, to: { input: to } }${options.maxRecords === undefined ? '' : `, max_records: ${String(options.maxRecords)}`} }
      - { id: decisions, records: approvals, window: { from: 2026-12-01, to: 2027-01-01 } }
    blocks:
      - stat: { title: Milestones, source: milestones, count: true }
      - stat: { title: Changes, source: changes, count: true }
      - stat: { title: Time to approval, source: changes, avg: approval_seconds }
      - bars: { title: Decisions, source: decisions, count_by: decision }
roles:
  - id: auditor
    view_audit: true
    reports: [activity]
    ${options.callsPerMinute === undefined ? '' : `limits: { calls_per_minute: ${String(options.callsPerMinute)} }`}
    grants:
      - { operation: milestones.list, scope: { state: [open] } }
  - id: releaser
    reports: [activity]
    grants:
      - { operation: milestones.list }
role_mapping:
  - { group: audit, roles: [auditor] }
  - { group: release, roles: [releaser] }
`;

const MARKER = 'zz-requester-marker';
const CHANGES = [
  { id: 'c1', requester: MARKER, approval_seconds: 30 },
  { id: 'c2', requester: 'bob', approval_seconds: 90 },
  { id: 'c3', requester: 'bob' },
];
const DECISIONS = [{ decision: 'approve' }, { decision: 'approve' }, { decision: 'reject' }];

class FakeActivity implements ActivityRecords {
  readonly reads: { kind: ActivityKind; from: string; to: string; limit: number }[] = [];
  constructor(private readonly answer: (kind: ActivityKind) => { items: Record<string, unknown>[]; complete: boolean } = (kind) => ({ items: kind === 'changesets' ? CHANGES : DECISIONS, complete: true })) {}
  read(kind: ActivityKind, window: { from: Date; to: Date }, limit: number) {
    this.reads.push({ kind, from: window.from.toISOString(), to: window.to.toISOString(), limit });
    return Promise.resolve(this.answer(kind));
  }
}

async function setup(options: Parameters<typeof yaml>[0] & { groups?: string[]; input?: Record<string, unknown>; activity?: ActivityRecords | null } = {}) {
  const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: yaml(options) }]);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
  const configuration = loaded.configuration;
  const definition = configuration.reports.get('activity');
  if (definition === undefined) throw new Error('the report did not load');
  const audit = new InMemoryAuditLog();
  const upstream: string[] = [];
  const reader: UpstreamReader = {
    read: (operationId): Promise<ReadPage> => {
      upstream.push(operationId);
      return Promise.resolve({ ok: true, items: [{ id: 'm1' }], truncated: false });
    },
  };
  const activity = options.activity === undefined ? new FakeActivity() : options.activity;
  const rateCounter = new InMemoryRateCounter();
  let id = 0;
  const run = () =>
    runReport(
      {
        audit,
        rateCounter,
        readerFor: () => reader,
        ...(activity === null ? {} : { activity }),
        newId: () => `00000000-0000-4000-8000-${String((id += 1)).padStart(12, '0')}`,
        now: () => new Date('2026-12-27T10:00:30.000Z'),
      },
      {
        definition,
        caller: { subject: 'alice', groups: options.groups ?? ['audit'], clientId: 'page' },
        input: options.input ?? { from: '2026-12-01', to: '2026-12-08', state: 'open' },
        correlationId: 'corr-1',
        configuration,
      },
    );
  const viewed = () => audit.events.filter((r) => r.action === 'report.viewed').map((r) => [r.outcome, r.details]);
  return { run, audit, upstream, activity, viewed };
}
const reads = (t: { activity: ActivityRecords | null }) => (t.activity instanceof FakeActivity ? t.activity.reads : []);

describe('RPT-7 a report over the installation\'s own record', () => {
  it('RPT-7 reads each records source through the port with its window and its cap, and computes it like any source', async () => {
    const t = await setup();
    const outcome = await t.run();
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        complete: true,
        blocks: [
          { title: 'Milestones', value: 1 },
          { title: 'Changes', value: 3 },
          { title: 'Time to approval', value: 60, counted: 2, skipped: 1 },
          { title: 'Decisions', bars: [{ label: 'approve', value: 2 }, { label: 'reject', value: 1 }] },
        ],
      },
    });
    expect(reads(t)).toEqual([
      { kind: 'changesets', from: '2026-12-01T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z', limit: 50_000 },
      { kind: 'approvals', from: '2026-12-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z', limit: 50_000 },
    ]);
  });

  it('RPT-7 AUD-1 SEC-3 a view leaves report.viewed and one decision per upstream source: the record read is not an operation call, and nothing read is in the row', async () => {
    const t = await setup();
    await t.run();
    expect(t.audit.events.filter((r) => r.action === 'policy.decision').map((r) => r.subject)).toEqual(['milestones.list']);
    expect(t.viewed()).toEqual([['ok', { sources: 3, complete: true }]]);
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
    expect(JSON.stringify(t.audit.events)).not.toContain('2026-12-01');
  });

  it('RPT-7 SEC-1 a viewer whose role lists the report but may not view the audit log is refused before anything is read or decided', async () => {
    const t = await setup({ groups: ['release'] });
    expect(await t.run()).toEqual({ ok: false, code: 'policy_denied', source: 'changes', reason: 'audit_view_required' });
    expect([reads(t), t.upstream]).toEqual([[], []]);
    expect(t.audit.events.filter((r) => r.action === 'policy.decision')).toEqual([]);
    expect(t.viewed()).toEqual([['error', { code: 'policy_denied', source: 'changes', reason: 'audit_view_required' }]]);
  });

  it('RPT-7 a window that is no window is invalid_arguments before any read: no date, inverted, empty, 367 days', async () => {
    for (const window of [
      { from: 'last week', to: '2026-12-08' },
      { from: '2026-12-08', to: '2026-12-01' },
      { from: '2026-12-01', to: '2026-12-01' },
      { from: '2025-12-01', to: '2026-12-03' },
      { from: '2026-12-01T00:00:00', to: '2026-12-08' },
    ]) {
      const t = await setup({ input: { ...window, state: 'open' } });
      expect(await t.run(), JSON.stringify(window)).toEqual({ ok: false, code: 'invalid_arguments', source: 'changes' });
      expect([reads(t), t.upstream], JSON.stringify(window)).toEqual([[], []]);
      // Before any decision too: the upstream source that comes first is not authorized, and no call is spent.
      expect(t.audit.events.filter((r) => r.action === 'policy.decision'), JSON.stringify(window)).toEqual([]);
    }
  });

  it('RPT-7 RPT-5 every authorization holds before any read: an upstream source the viewer may not read refuses the report and the record is not read', async () => {
    const t = await setup({ input: { from: '2026-12-01', to: '2026-12-08', state: 'closed' } });
    expect(await t.run()).toMatchObject({ ok: false, code: 'policy_denied', source: 'milestones', reason: 'out_of_scope' });
    expect([reads(t), t.upstream]).toEqual([[], []]);
  });

  it('RPT-7 POL-4 a records source spends no calls_per_minute: a role with one call a minute still sees a report with one upstream source', async () => {
    const t = await setup({ callsPerMinute: 1 });
    expect((await t.run()).ok).toBe(true);
  });

  it('RPT-7 RPT-4 a records source cut at its cap makes its blocks incomplete and says how many were read', async () => {
    const t = await setup({ maxRecords: 2, activity: new FakeActivity((kind) => (kind === 'changesets' ? { items: CHANGES.slice(0, 2), complete: false } : { items: DECISIONS, complete: true })) });
    const outcome = await t.run();
    expect(outcome).toMatchObject({ ok: true, result: { complete: false, blocks: [{ complete: true }, { title: 'Changes', value: 2, complete: false, read: 2 }, { complete: false }, { complete: true }] } });
    expect(reads(t)[0]).toMatchObject({ limit: 2 });
  });

  it('RPT-7 AUD-1 a record that cannot be read answers unavailable, never numbers: no reader given, or one that throws', async () => {
    const without = await setup({ activity: null });
    expect(await without.run()).toEqual({ ok: false, code: 'unavailable' });
    expect(without.upstream).toEqual([]);
    const failing = await setup({ activity: { read: () => Promise.reject(new TypeError(`connection lost ${MARKER}`)) } });
    expect(await failing.run()).toEqual({ ok: false, code: 'unavailable' });
    expect(failing.viewed()).toEqual([['error', { code: 'unavailable', error: 'TypeError' }]]);
    expect(JSON.stringify(failing.audit.events)).not.toContain(MARKER);
  });
});
