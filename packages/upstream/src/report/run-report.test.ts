// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration, type OperationPaging } from '@mandate/config';
import type { RateCounter, ReadPage, ReportDefinition, UpstreamReader } from '@mandate/core';
import { InMemoryAuditLog, InMemoryRateCounter } from '@mandate/testing';
import { MAX_EMPTY_CURSOR_PAGES } from '../repeated-page.js';
import { MAX_REPORT_SOURCE_PAGES, runReport } from './run-report.js';

const yaml = (options: { callsPerMinute?: number; pageSize?: number; maxRecords?: number; onlyOpen?: boolean; pinned?: boolean; denyTitle?: boolean; reportsPerMinute?: number; whereKind?: boolean; whereAbsentKind?: boolean } = {}): string => `version: 1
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
    input_schema: { type: object, additionalProperties: false, required: [state], properties: { state: { type: string }, kind: { type: string } } }
    sources:
      - { id: issues, call: issues.search, args: { state: { input: state }, fields: [id, title] }${options.maxRecords === undefined ? '' : `, max_records: ${String(options.maxRecords)}`} }
      - { id: milestones, call: milestones.list }
      - { id: labels, call: labels.list }
    blocks:
      - stat: { title: Issues, source: issues, count: true }
      - stat: { title: Milestones, source: milestones, count: true }
      - stat: { title: Labels, source: labels, count: true }
      - table: { title: List, source: issues, columns: [id, title] }
${options.whereAbsentKind === true ? '      - stat: { title: Without a kind, source: issues, where: [{ absent: { input: kind } }], count: true }\n' : ''}${options.whereKind === true ? '      - stat: { title: Of a kind, source: issues, where: [{ equals: [{ record: title }, { input: kind }] }], count: true }\n' : ''}roles:
  - id: releaser
    reports: [release.status]
    ${options.callsPerMinute === undefined ? '' : `limits: { calls_per_minute: ${String(options.callsPerMinute)} }`}
    grants:
      - { operation: issues.search${options.onlyOpen === true ? ', scope: { state: [open] }' : ''}${options.denyTitle === true ? ', deny_fields: [title]' : ''} }
      - { operation: milestones.list }
      - { operation: labels.list }
role_mapping:
  - { group: release, roles: [releaser] }
${options.reportsPerMinute === undefined ? '' : `rate_limits: { reports_user_per_minute: ${String(options.reportsPerMinute)} }`}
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

async function setup(options: Parameters<typeof yaml>[0] & { reader?: FakeReader; rateCounter?: RateCounter; groups?: string[]; input?: Record<string, unknown>; paging?: LoadedConfiguration['paging'] } = {}) {
  const loaded = await config(options);
  const configuration = options.paging === undefined ? loaded : { ...loaded, paging: options.paging };
  const audit = new InMemoryAuditLog();
  const reader = options.reader ?? tracker(3);
  // One counter for every run of a setup: a limit counts across views.
  const rateCounter = options.rateCounter ?? new InMemoryRateCounter();
  let id = 0;
  const definition: ReportDefinition | undefined = configuration.reports.get('release.status');
  if (definition === undefined) throw new Error('the report did not load');
  const run = () =>
    runReport(
      {
        audit,
        rateCounter,
        readerFor: () => reader,
        newId: () => `00000000-0000-4000-8000-${String((id += 1)).padStart(12, '0')}`,
        now: () => new Date('2026-12-27T10:00:30.000Z'),
      },
      { definition, caller: { subject: 'alice', groups: options.groups ?? ['release'], clientId: 'chat' }, input: options.input ?? { state: 'open' }, correlationId: 'corr-1', configuration },
    );
  return { run, audit, reader, configuration };
}

describe('RPT-4 PRC-5 a source that pages by cursor', () => {
  const page = (items: readonly Record<string, unknown>[], nextCursor?: string, rest: { truncated?: boolean; total?: number } = {}): ReadPage => ({ ok: true, items, truncated: false, ...rest, ...(nextCursor === undefined ? {} : { nextCursor }) });
  const from = (first: number, n: number): Record<string, unknown>[] => issues(first + n - 1).slice(first - 1);
  const empty = (n: number, prefix = 'e'): ReadPage[] => Array.from({ length: n }, (_, i) => page([], `${prefix}${String(i + 1)}`));
  /** Views the report over a tracker that answers `pages` of issues in order; a call past the last one fails. */
  async function view(pages: readonly ReadPage[] | ((call: number) => ReadPage), options: { maxRecords?: number } = {}) {
    let call = 0;
    const reader = tracker(0, (operationId) => {
      if (operationId !== 'issues.search') return undefined;
      call += 1;
      return typeof pages === 'function' ? pages(call) : (pages[call - 1] ?? { ok: false, code: 'not_scripted' });
    });
    const paging = new Map<string, OperationPaging>([['issues.search', { cursorArg: 'cursor', pageSizeArg: 'limit', pageSize: 2 }], ['milestones.list', 'none']]);
    const t = await setup({ ...options, reader, paging });
    const outcome = await t.run();
    return { stat: outcome.ok ? outcome.result.blocks[0] : outcome, table: outcome.ok ? outcome.result.blocks[3] : undefined, calls: reader.calls.filter((c) => c.operationId === 'issues.search').map((c) => c.args) };
  }
  const whole = (value: number) => ({ kind: 'stat', title: 'Issues', value, complete: true });
  const cut = (value: number) => ({ kind: 'stat', title: 'Issues', value, complete: false, read: value });
  const ignored = { ok: false, code: 'read_failed', source: 'issues', reason: 'paging_ignored' };

  it('RPT-4 asks for the first page without a cursor, then with the cursor of the page before, and is complete at the page without one', async () => {
    const { stat, table, calls } = await view([page(from(1, 2), 'c1'), page(from(3, 2), 'c2'), page(from(5, 2))]);
    expect(stat).toEqual(whole(6));
    expect(table).toMatchObject({ rows: ['1', '2', '3', '4', '5', '6'].map((id) => [id, `Issue ${id}`]) });
    const args = { state: 'open', fields: ['id', 'title'], limit: 2 };
    expect(calls).toEqual([args, { ...args, cursor: 'c1' }, { ...args, cursor: 'c2' }]);
  });

  it('RPT-4 is complete at an empty page without a cursor, and goes on after a short or an empty page with one', async () => {
    expect((await view([page(from(1, 2), 'c1'), page([])])).stat).toEqual(whole(2));
    expect((await view([page(from(1, 1), 'c1'), page([], 'c2'), page(from(2, 1))])).stat).toEqual(whole(2));
  });

  it('RPT-4 a cursor equal to the one sent fails the report', async () => {
    expect((await view([page(from(1, 2), 'c1'), page(from(3, 2), 'c1')])).stat).toEqual(ignored);
  });

  it('RPT-4 five empty pages in a row that each answer a new cursor fail the report; four followed by a full page do not', async () => {
    const five = await view([...empty(MAX_EMPTY_CURSOR_PAGES), page(from(1, 2))]);
    expect(five.stat).toEqual(ignored);
    expect(five.calls).toHaveLength(5);
    expect((await view([...empty(4), page(from(1, 2), 'c1'), ...empty(4, 'f'), page(from(3, 2))])).stat).toEqual(whole(4));
  });

  it('RPT-4 a cursor that was sent earlier in the walk fails the report: no record is counted twice', async () => {
    const { stat, calls } = await view([page(from(1, 2), 'a'), page(from(3, 2), 'b'), page(from(5, 2), 'a'), page(from(3, 2))]);
    expect(stat).toEqual(ignored);
    expect(calls).toHaveLength(3);
  });

  it('RPT-4 pages that look alike under different cursors are all counted', async () => {
    expect((await view([page([{ open: true }], 'c1'), page([{ open: true }], 'c2'), page([])])).stat).toEqual(whole(2));
  });

  it('RPT-4 more than max_records is cut and incomplete; exactly max_records is complete', async () => {
    const over = await view([page(from(1, 2), 'c1'), page(from(3, 2), 'c2'), page(from(5, 2))], { maxRecords: 3 });
    expect(over.stat).toEqual(cut(3));
    expect(over.calls).toHaveLength(2);
    expect((await view([page(from(1, 2), 'c1'), page(from(3, 2))], { maxRecords: 4 })).stat).toEqual(whole(4));
  });

  it('RPT-4 pages shorter than the declared size do not make a list within max_records incomplete', async () => {
    // Four records, one a page: more pages than max_records / page_size allows for.
    const pages = [page(from(1, 1), 'c1'), page(from(2, 1), 'c2'), page(from(3, 1), 'c3'), page(from(4, 1))];
    expect((await view(pages, { maxRecords: 4 })).stat).toEqual(whole(4));
  });

  it('RPT-5 is never read for more than 100 pages, and a list that ends on the hundredth is complete', async () => {
    const endless = await view((call) => page(from(call, 1), `c${String(call)}`));
    expect(endless.stat).toEqual(cut(100));
    expect(endless.calls).toHaveLength(MAX_REPORT_SOURCE_PAGES);
    expect((await view((call) => page(from(call, 1), call === 100 ? undefined : `c${String(call)}`))).stat).toEqual(whole(100));
  });

  it('RPT-4 a total above what was read is incomplete, a total equal to it complete', async () => {
    expect((await view([page(from(1, 2), 'c1', { total: 10 }), page(from(3, 1))])).stat).toEqual(cut(3));
    expect((await view([page(from(1, 2), 'c1', { total: 3 }), page(from(3, 1), undefined, { total: 3 })])).stat).toEqual(whole(3));
  });

  it('RPT-4 a page the upstream cut short ends the source incomplete, also when it answers a cursor: following it would skip the cut records', async () => {
    const { stat, calls } = await view([page(from(1, 2), 'c1', { truncated: true }), page(from(3, 2))]);
    expect(stat).toEqual(cut(2));
    expect(calls).toHaveLength(1);
  });

  it('RPT-4 a cut page that answers a cursor already sent, or is the fifth empty one, ends the source incomplete and does not fail it', async () => {
    expect((await view([page(from(1, 2), 'c1'), page(from(3, 1), 'c1', { truncated: true })])).stat).toEqual(cut(3));
    expect((await view([page(from(1, 2), 'c1'), ...empty(4), page([], 'e5', { truncated: true })])).stat).toEqual(cut(2));
  });

  it('RPT-5 a page that fails fails the report with its code', async () => {
    expect((await view([page(from(1, 2), 'c1'), { ok: false, code: 'timeout' }])).stat).toEqual({ ...ignored, reason: 'timeout' });
  });
});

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
          { kind: 'stat', title: 'Labels', value: 3, complete: false, read: 3 },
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
    expect(outcome.result.blocks[0]).toEqual({ kind: 'stat', title: 'Issues', value: 3, complete: false, read: 3 });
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

  it('RPT-4 two pages that look alike because the records asked for have no field that tells them apart are both counted', async () => {
    const alike = [{ open: true }, { open: true }];
    const reader = tracker(0, (operationId, args) => (operationId === 'issues.search' ? { ok: true, items: Number(args.page) <= 2 ? alike : [], truncated: false } : undefined));
    const t = await setup({ maxRecords: 6, reader });
    const outcome = await t.run();
    if (!outcome.ok) throw new Error(`${outcome.code} ${JSON.stringify(outcome)}`);
    expect(outcome.result.blocks[0]).toMatchObject({ kind: 'stat', value: 4, complete: true });
  });

  it('RPT-4 an upstream that ignores the page argument fails the report: a repeated page is never counted twice', async () => {
    const reader = tracker(0, (operationId) => (operationId === 'issues.search' ? { ok: true, items: issues(1), truncated: false } : undefined));
    const t = await setup({ maxRecords: 6, reader });
    expect(await t.run()).toEqual({ ok: false, code: 'read_failed', source: 'issues', reason: 'paging_ignored' });
    expect(reader.calls.filter((c) => c.operationId === 'issues.search')).toHaveLength(2);
    // AUD-1: the attempt is on record with its code, and nothing of what was asked or answered.
    expect(t.audit.events.filter((r) => r.action === 'report.viewed').map((r) => [r.outcome, r.details])).toEqual([['error', { code: 'read_failed', source: 'issues', reason: 'paging_ignored' }]]);
  });

  const viewed = (t: { audit: InMemoryAuditLog }) => t.audit.events.filter((r) => r.action === 'report.viewed').map((r) => [r.actor, r.subject, r.outcome, r.details]);

  it('RPT-5 AUD-1 a view refused for a source writes one report.viewed row with policy_denied and the source', async () => {
    const t = await setup({ onlyOpen: true, input: { state: 'closed' } });
    expect(await t.run()).toMatchObject({ ok: false, code: 'policy_denied', source: 'issues' });
    expect(viewed(t)).toEqual([['alice', 'release.status', 'error', { code: 'policy_denied', source: 'issues', reason: 'out_of_scope' }]]);
  });

  it('RPT-5 AUD-1 a view with invalid_arguments or over a source limit writes its row, without the input', async () => {
    const invalid = await setup({ input: { state: 'x'.repeat(21) } });
    await invalid.run();
    expect(viewed(invalid)).toEqual([['alice', 'release.status', 'error', { code: 'invalid_arguments', source: 'issues' }]]);
    expect(JSON.stringify(invalid.audit.events.filter((r) => r.action === 'report.viewed'))).not.toContain('xxxx');
    const limited = await setup({ callsPerMinute: 2 });
    await limited.run();
    expect(viewed(limited)).toEqual([['alice', 'release.status', 'error', { code: 'rate_limited', source: 'labels' }]]);
  });

  it('RPT-5 SEC-10 a view over the viewer\'s own report limit writes no report.viewed row: the limit is not an audit flood', async () => {
    const t = await setup({ reportsPerMinute: 1 });
    await t.run();
    expect(await t.run()).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(viewed(t).map((row) => row[2])).toEqual(['ok']);
  });

  it('RPT-5 AUD-1 a reader that throws is answered unavailable, with a row that names the error class only', async () => {
    const reader = tracker(3, () => {
      throw new TypeError(`cannot read ${MARKER}`);
    });
    const t = await setup({ reader });
    expect(await t.run()).toEqual({ ok: false, code: 'unavailable' });
    expect(viewed(t)).toEqual([['alice', 'release.status', 'error', { code: 'unavailable', error: 'TypeError' }]]);
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
  });

  it('RPT-5 AUD-1 an audit log that is down on report.viewed is answered unavailable: what cannot be audited is not shown', async () => {
    const t = await setup();
    const append = t.audit.append.bind(t.audit);
    t.audit.append = (event) => (event.action === 'report.viewed' ? Promise.reject(new Error('audit down')) : append(event));
    expect(await t.run()).toEqual({ ok: false, code: 'unavailable' });
  });

  it('RPT-5 a view without an input that a where names is refused invalid_arguments before anything is read, not answered with zero', async () => {
    const t = await setup({ whereKind: true });
    expect(await t.run()).toEqual({ ok: false, code: 'invalid_arguments' });
    expect(t.reader.calls).toEqual([]);
    const given = await setup({ whereKind: true, input: { state: 'open', kind: 'Issue 2' } });
    const outcome = await given.run();
    expect(outcome.ok ? outcome.result.blocks[4] : outcome).toEqual({ kind: 'stat', title: 'Of a kind', value: 1, complete: true });
  });

  it('RPT-5 a where that asks whether an input was given is answered without it: absent holds for every record', async () => {
    const t = await setup({ whereAbsentKind: true });
    const outcome = await t.run();
    expect(outcome.ok ? outcome.result.blocks[4] : outcome).toEqual({ kind: 'stat', title: 'Without a kind', value: 3, complete: true });
  });

  it('RPT-4 a single answer whose total is more than what it holds is incomplete', async () => {
    const reader = tracker(0, (operationId) => (operationId === 'milestones.list' ? { ok: true, items: [{ id: 'm1' }, { id: 'm2' }], total: 200, truncated: false } : undefined));
    const outcome = await (await setup({ reader })).run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.result.blocks[1]).toEqual({ kind: 'stat', title: 'Milestones', value: 2, complete: false, read: 2 });
    expect(outcome.result.complete).toBe(false);
  });

  it('RPT-4 a walk that ends before the total the upstream named is incomplete', async () => {
    // The upstream says ten, and stops serving pages after three records.
    const reader = tracker(0, (operationId, args) => (operationId === 'issues.search' ? { ok: true, items: issues(3).slice((Number(args.page) - 1) * 2, Number(args.page) * 2), total: 10, truncated: false } : undefined));
    const outcome = await (await setup({ reader })).run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.result.blocks[0]).toEqual({ kind: 'stat', title: 'Issues', value: 3, complete: false, read: 3 });
  });

  it('RPT-4 a total equal to what was read leaves the source complete', async () => {
    const reader = tracker(0, (operationId, args) => (operationId === 'issues.search' ? { ok: true, items: issues(3).slice((Number(args.page) - 1) * 2, Number(args.page) * 2), total: 3, truncated: false } : undefined));
    const outcome = await (await setup({ reader })).run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.result.blocks[0]).toEqual({ kind: 'stat', title: 'Issues', value: 3, complete: true });
  });

  it('RPT-5 a source is never read for more than 100 pages, whatever its page size', async () => {
    const reader = tracker(400);
    const t = await setup({ pageSize: 1, reader });
    const outcome = await t.run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(reader.calls.filter((c) => c.operationId === 'issues.search')).toHaveLength(100);
    expect(outcome.result.blocks[0]).toEqual({ kind: 'stat', title: 'Issues', value: 100, complete: false, read: 100 });
  });

  it('RPT-5 SEC-10 a user may view reports_user_per_minute reports a minute; the next is rate limited before any decision or read', async () => {
    const t = await setup({ reportsPerMinute: 2 });
    expect((await t.run()).ok).toBe(true);
    expect((await t.run()).ok).toBe(true);
    const decisions = t.audit.events.length;
    const reads = t.reader.calls.length;
    expect(await t.run()).toEqual({ ok: false, code: 'rate_limited', retryAfterMs: 30_000 });
    expect(t.audit.events).toHaveLength(decisions);
    expect(t.reader.calls).toHaveLength(reads);
  });

  it('RPT-5 SEC-10 a rate counter that fails refuses the view: the limit fails closed', async () => {
    const t = await setup({ rateCounter: { hit: () => Promise.reject(new Error('down')) } as unknown as RateCounter });
    expect(await t.run()).toEqual({ ok: false, code: 'unavailable' });
    expect(t.reader.calls).toEqual([]);
  });

  it('RPT-5 POL-3 SEC-1 a source that asks for a field the viewer\'s grant denies refuses the whole report, before anything is read', async () => {
    const t = await setup({ denyTitle: true });
    expect(await t.run()).toEqual({ ok: false, code: 'policy_denied', source: 'issues', reason: 'denied_field' });
    expect(t.reader.calls).toEqual([]);
    expect(t.audit.events.filter((r) => r.action === 'report.viewed' && r.outcome === 'ok')).toEqual([]);
  });

  it('RPT-5 a page the upstream cut short makes the source incomplete', async () => {
    const reader = tracker(0, (operationId) => (operationId === 'milestones.list' ? { ok: true, items: [{ id: 'm1' }], truncated: true } : undefined));
    const outcome = await (await setup({ reader })).run();
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.result.blocks[1]).toEqual({ kind: 'stat', title: 'Milestones', value: 1, complete: false, read: 1 });
  });

  it('RPT-5 POL-2 SEC-1 a source the viewer may not read with these arguments denies the whole report, before anything is read', async () => {
    const t = await setup({ onlyOpen: true, input: { state: 'closed' } });
    expect(await t.run()).toEqual({ ok: false, code: 'policy_denied', source: 'issues', reason: 'out_of_scope' });
    expect(t.reader.calls).toEqual([]);
    expect(t.audit.events.filter((r) => r.action === 'report.viewed' && r.outcome === 'ok')).toEqual([]);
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

  it('RPT-5 POL-4 each source counts against calls_per_minute; over the limit the report is rate_limited and nothing is read', async () => {
    const t = await setup({ callsPerMinute: 2 });
    expect(await t.run()).toEqual({ ok: false, code: 'rate_limited', source: 'labels', retryAfterMs: 30_000 });
    expect(t.reader.calls).toEqual([]);
  });

  it('RPT-5 a failed read fails the whole report with its code: nothing partial', async () => {
    const reader = tracker(3, (operationId) => (operationId === 'milestones.list' ? { ok: false, code: 'upstream_error' } : undefined));
    const t = await setup({ reader });
    expect(await t.run()).toEqual({ ok: false, code: 'read_failed', source: 'milestones', reason: 'upstream_error' });
    // AUD-1: the attempt is on record with its code, and nothing of what was asked or answered.
    expect(t.audit.events.filter((r) => r.action === 'report.viewed').map((r) => [r.outcome, r.details])).toEqual([['error', { code: 'read_failed', source: 'milestones', reason: 'upstream_error' }]]);
  });

  it('RPT-5 a rate counter that is down fails the report as unavailable', async () => {
    const down: RateCounter = { hit: () => Promise.reject(new Error('counter down')) };
    const t = await setup({ callsPerMinute: 5, rateCounter: down });
    expect(await t.run()).toMatchObject({ ok: false, code: 'unavailable' });
  });
});

describe('RPT-8 computing a report for a file', () => {
  const exported = (t: Awaited<ReturnType<typeof setup>>) => t.audit.events.filter((r) => r.action === 'report.exported').map((r) => [r.actor, r.subject, r.outcome, r.details]);
  const forFile = async (table: number, options: Parameters<typeof setup>[0] = {}) => {
    const t = await setup(options);
    const definition = t.configuration.reports.get('release.status');
    if (definition === undefined) throw new Error('the report did not load');
    let id = 0;
    const run = () =>
      runReport(
        { audit: t.audit, rateCounter: new InMemoryRateCounter(), readerFor: () => t.reader, newId: () => `00000000-0000-4000-9000-${String((id += 1)).padStart(12, '0')}`, now: () => new Date('2026-12-27T10:00:30.000Z') },
        { definition, caller: { subject: 'alice', groups: options.groups ?? ['release'], clientId: 'page' }, input: options.input ?? { state: 'open' }, correlationId: 'corr-2', configuration: t.configuration, table },
      );
    return { ...t, run };
  };

  it('RPT-8 answers every row of the named table beside the report, by the path of a view', async () => {
    const t = await forFile(3, { reader: tracker(5), pageSize: 2 });
    const outcome = await t.run();
    expect(outcome).toMatchObject({ ok: true, table: { title: 'List', columns: ['id', 'title'], complete: true, rows: [['1', 'Issue 1'], ['2', 'Issue 2'], ['3', 'Issue 3'], ['4', 'Issue 4'], ['5', 'Issue 5']] } });
    expect(t.audit.events.filter((r) => r.action === 'policy.decision')).toHaveLength(3);
  });

  it('RPT-8 AUD-1 SEC-3 is audited as report.exported with the block and the number of rows, and as no view; never the input or a row', async () => {
    const t = await forFile(3, { input: { state: MARKER.slice(0, 15) } });
    await t.run();
    expect(exported(t)).toEqual([['alice', 'release.status', 'ok', { sources: 3, complete: false, block: 3, rows: 3 }]]);
    expect(t.audit.events.filter((r) => r.action === 'report.viewed')).toEqual([]);
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER.slice(0, 15));
    expect(JSON.stringify(t.audit.events)).not.toContain('Issue 1');
  });

  it('RPT-8 a block that is no table is refused invalid_arguments before anything is decided or read', async () => {
    for (const block of [0, 99, -1]) {
      const t = await forFile(block);
      expect(await t.run(), String(block)).toEqual({ ok: false, code: 'invalid_arguments' });
      expect(t.reader.calls).toEqual([]);
      expect(t.audit.events.filter((r) => r.action === 'policy.decision')).toEqual([]);
      expect(exported(t)).toEqual([['alice', 'release.status', 'error', { code: 'invalid_arguments', block }]]);
    }
  });

  it('RPT-8 RPT-5 a refused or failed export answers no table and writes its row with the code', async () => {
    const t = await forFile(3, { onlyOpen: true, input: { state: 'closed' } });
    const outcome = await t.run();
    expect(outcome).toMatchObject({ ok: false, code: 'policy_denied', source: 'issues' });
    expect(outcome).not.toHaveProperty('table');
    expect(exported(t)).toEqual([['alice', 'release.status', 'error', { code: 'policy_denied', source: 'issues', reason: 'out_of_scope', block: 3 }]]);
  });

  it('RPT-8 a view answers no table', async () => {
    const t = await setup();
    expect(await t.run()).not.toHaveProperty('table');
  });
});
