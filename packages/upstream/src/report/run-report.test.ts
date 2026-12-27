// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import type { RateCounter, ReadPage, ReportDefinition, UpstreamReader } from '@mandate/core';
import { InMemoryAuditLog, InMemoryRateCounter } from '@mandate/testing';
import { runReport } from './run-report.js';

const yaml = (options: { callsPerMinute?: number; pageSize?: number; maxRecords?: number; onlyOpen?: boolean; pinned?: boolean } = {}): string => `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: issues.search
    connection: tracker
    risk: read
    description: Search issues.
    upstream: { method: GET, path: /issues, query: { state: { arg: state }, page: { arg: page }, limit: { arg: limit } }, response: { items: $, fields_from_arg: fields } }
    input_schema:
      type: object
      additionalProperties: false
      required: [state, fields]
      properties: { state: { type: string, maxLength: 20 }, fields: { type: array, items: { type: string } }, page: { type: integer }, limit: { type: integer } }
    fields_arg: fields
    paging: { page_arg: page, page_size_arg: limit, page_size: ${String(options.pageSize ?? 2)} }
  - id: milestones.list
    connection: tracker
    risk: read
    description: All milestones.
    upstream: { method: GET, path: /milestones }
    input_schema: { type: object, additionalProperties: false, properties: {} }
    paging: none
  - id: labels.list
    connection: tracker
    risk: read
    description: Labels, paging not declared.
    upstream: { method: GET, path: /labels }
    input_schema: { type: object, additionalProperties: false, properties: {} }
reports:
  - id: release.status
    title: Release status
    input_schema: { type: object, additionalProperties: false, required: [state], properties: { state: { type: string } } }
    sources:
      - { id: issues, call: issues.search, args: { state: { input: state }, fields: [id, title] }${options.maxRecords === undefined ? '' : `, max_records: ${String(options.maxRecords)}`} }
      - { id: milestones, call: milestones.list }
      - { id: labels, call: labels.list }
    blocks:
      - stat: { title: Issues, source: issues, count: true }
      - stat: { title: Milestones, source: milestones, count: true }
      - stat: { title: Labels, source: labels, count: true }
      - table: { title: List, source: issues, columns: [id, title] }
roles:
  - id: releaser
    reports: [release.status]
    ${options.callsPerMinute === undefined ? '' : `limits: { calls_per_minute: ${String(options.callsPerMinute)} }`}
    grants:
      - { operation: issues.search${options.onlyOpen === true ? ', scope: { state: [open] }' : ''} }
      - { operation: milestones.list }
      - { operation: labels.list }
role_mapping:
  - { group: release, roles: [releaser] }
`;

async function config(options: Parameters<typeof yaml>[0] = {}): Promise<LoadedConfiguration> {
  const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: yaml(options) }]);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
  return loaded.configuration;
}

const MARKER = 'zz-marker-value';
const issues = (n: number): Record<string, unknown>[] => Array.from({ length: n }, (_, i) => ({ id: String(i + 1), title: `Issue ${String(i + 1)}`, secret: MARKER }));

class FakeReader implements UpstreamReader {
  readonly calls: { operationId: string; args: Readonly<Record<string, unknown>> }[] = [];
  constructor(private readonly answer: (operationId: string, args: Readonly<Record<string, unknown>>) => ReadPage) {}
  read(operationId: string, args: Readonly<Record<string, unknown>>): Promise<ReadPage> {
    this.calls.push({ operationId, args });
    return Promise.resolve(this.answer(operationId, args));
  }
}
/** A tracker with `n` issues, two milestones and three labels. */
const tracker = (n: number, override: (operationId: string, args: Readonly<Record<string, unknown>>) => ReadPage | undefined = () => undefined) =>
  new FakeReader((operationId, args) => {
    const special = override(operationId, args);
    if (special !== undefined) return special;
    if (operationId === 'milestones.list') return { ok: true, items: [{ id: 'm1' }, { id: 'm2' }], truncated: false };
    if (operationId === 'labels.list') return { ok: true, items: [{ id: 'l1' }, { id: 'l2' }, { id: 'l3' }], truncated: false };
    const page = Number(args.page);
    const limit = Number(args.limit);
    return { ok: true, items: issues(n).slice((page - 1) * limit, page * limit), truncated: false };
  });

async function setup(options: Parameters<typeof yaml>[0] & { reader?: FakeReader; rateCounter?: RateCounter; groups?: string[]; input?: Record<string, unknown> } = {}) {
  const configuration = await config(options);
  const audit = new InMemoryAuditLog();
  const reader = options.reader ?? tracker(3);
  let id = 0;
  const definition: ReportDefinition | undefined = configuration.reports.get('release.status');
  if (definition === undefined) throw new Error('the report did not load');
  const run = () =>
    runReport(
      {
        audit,
        rateCounter: options.rateCounter ?? new InMemoryRateCounter(),
        readerFor: () => reader,
        newId: () => `00000000-0000-4000-8000-${String((id += 1)).padStart(12, '0')}`,
        now: () => new Date('2026-12-27T10:00:30.000Z'),
      },
      { definition, caller: { subject: 'alice', groups: options.groups ?? ['release'], clientId: 'chat' }, input: options.input ?? { state: 'open' }, correlationId: 'corr-1', configuration },
    );
  return { run, audit, reader, configuration };
}

describe('RPT-5 running a report as its viewer', () => {
  it('RPT-5 reads every source as the viewer, walks the pages, and answers the computed report', async () => {
    const t = await setup();
    const outcome = await t.run();
    expect(outcome).toEqual({
      ok: true,
      result: {
        id: 'release.status',
        title: 'Release status',
        // A source without a paging declaration may be one page of more.
        complete: false,
        blocks: [
          { kind: 'stat', title: 'Issues', value: 3, complete: true },
          { kind: 'stat', title: 'Milestones', value: 2, complete: true },
          { kind: 'stat', title: 'Labels', value: 3, complete: false },
          { kind: 'table', title: 'List', complete: true, columns: ['id', 'title'], rows: [['1', 'Issue 1'], ['2', 'Issue 2'], ['3', 'Issue 3']], total: 3, shown: 3 },
        ],
      },
    });
    // Pages of two until an empty one; the input reached the upstream as the argument.
    expect(t.reader.calls.filter((c) => c.operationId === 'issues.search').map((c) => c.args)).toEqual([
      { state: 'open', fields: ['id', 'title'], page: 1, limit: 2 },
      { state: 'open', fields: ['id', 'title'], page: 2, limit: 2 },
      { state: 'open', fields: ['id', 'title'], page: 3, limit: 2 },
    ]);
    expect(t.reader.calls.filter((c) => c.operationId !== 'issues.search').map((c) => c.args)).toEqual([{}, {}]);
  });

  it('RPT-5 AUD-1 audits one decision per source and one report.viewed row, without input values or records (SEC-3)', async () => {
    const t = await setup({ input: { state: MARKER.slice(0, 15) } });
    expect((await t.run()).ok).toBe(true);
    const rows = t.audit.events;
    expect(rows.filter((r) => r.action === 'policy.decision').map((r) => [r.actor, r.subject, r.outcome])).toEqual([
      ['alice', 'issues.search', 'ok'],
      ['alice', 'milestones.list', 'ok'],
      ['alice', 'labels.list', 'ok'],
    ]);
    const viewed = rows.filter((r) => r.action === 'report.viewed');
    expect(viewed).toHaveLength(1);
    expect(viewed[0]).toMatchObject({ actor: 'alice', clientId: 'chat', subject: 'release.status', outcome: 'ok', correlationId: 'corr-1', details: { sources: 3, complete: false } });
    expect(JSON.stringify(rows)).not.toContain(MARKER.slice(0, 15));
    expect(JSON.stringify(rows)).not.toContain('Issue 1');
  });

  it('RPT-5 RPT-4 a source that has more than max_records is cut and the report says it is incomplete', async () => {
    const t = await setup({ maxRecords: 3, reader: tracker(10) });
    const outcome = await t.run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.result.blocks[0]).toEqual({ kind: 'stat', title: 'Issues', value: 3, complete: false });
    expect(outcome.result.blocks[3]).toMatchObject({ total: 3, complete: false });
    // It stopped reading once it had more than it keeps.
    expect(t.reader.calls.filter((c) => c.operationId === 'issues.search')).toHaveLength(2);
  });

  it('RPT-5 a source with exactly max_records is complete', async () => {
    const t = await setup({ maxRecords: 4, reader: tracker(4) });
    const outcome = await t.run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.result.blocks[0]).toEqual({ kind: 'stat', title: 'Issues', value: 4, complete: true });
  });

  it('RPT-5 an upstream that ignores the page argument does not keep the report reading: it ends incomplete', async () => {
    const reader = tracker(0, (operationId) => (operationId === 'issues.search' ? { ok: true, items: issues(1), truncated: false } : undefined));
    const t = await setup({ maxRecords: 6, reader });
    const outcome = await t.run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.result.blocks[0]).toMatchObject({ complete: false });
    // Pages of two for six records: three pages and one more to see the end.
    expect(reader.calls.filter((c) => c.operationId === 'issues.search')).toHaveLength(4);
  });

  it('RPT-5 a page the upstream cut short makes the source incomplete', async () => {
    const reader = tracker(0, (operationId) => (operationId === 'milestones.list' ? { ok: true, items: [{ id: 'm1' }], truncated: true } : undefined));
    const outcome = await (await setup({ reader })).run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.result.blocks[1]).toEqual({ kind: 'stat', title: 'Milestones', value: 1, complete: false });
  });

  it('RPT-5 POL-2 SEC-1 a source the viewer may not read with these arguments denies the whole report, before anything is read', async () => {
    const t = await setup({ onlyOpen: true, input: { state: 'closed' } });
    expect(await t.run()).toEqual({ ok: false, code: 'policy_denied', source: 'issues', reason: 'out_of_scope' });
    expect(t.reader.calls).toEqual([]);
    expect(t.audit.events.filter((r) => r.action === 'report.viewed')).toEqual([]);
    expect(t.audit.events.filter((r) => r.action === 'policy.decision').map((r) => r.outcome)).toEqual(['denied']);
  });

  it('RPT-5 SEC-1 a viewer without a role is denied', async () => {
    const t = await setup({ groups: [] });
    expect(await t.run()).toMatchObject({ ok: false, code: 'policy_denied', source: 'issues' });
    expect(t.reader.calls).toEqual([]);
  });

  it('RPT-5 input that makes invalid arguments for a source is refused', async () => {
    const t = await setup({ input: { state: 'x'.repeat(21) } });
    expect(await t.run()).toEqual({ ok: false, code: 'invalid_arguments', source: 'issues' });
    expect(t.reader.calls).toEqual([]);
  });

  it('RPT-5 POL-4 each source counts against calls_per_minute; over the limit the report is rate limited and nothing is read', async () => {
    const t = await setup({ callsPerMinute: 2 });
    expect(await t.run()).toEqual({ ok: false, code: 'rate_limited', source: 'labels', retryAfterMs: 30_000 });
    expect(t.reader.calls).toEqual([]);
  });

  it('RPT-5 a failed read fails the whole report with its code: nothing partial', async () => {
    const reader = tracker(3, (operationId) => (operationId === 'milestones.list' ? { ok: false, code: 'upstream_error' } : undefined));
    const t = await setup({ reader });
    expect(await t.run()).toEqual({ ok: false, code: 'read_failed', source: 'milestones', reason: 'upstream_error' });
    expect(t.audit.events.filter((r) => r.action === 'report.viewed')).toEqual([]);
  });

  it('RPT-5 a rate counter that is down fails the report as unavailable', async () => {
    const down: RateCounter = { hit: () => Promise.reject(new Error('counter down')) };
    const t = await setup({ callsPerMinute: 5, rateCounter: down });
    expect(await t.run()).toMatchObject({ ok: false, code: 'unavailable' });
  });
});
