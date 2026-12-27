// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Reports over the installation's own record end to end (RPT-7, RPT-6, UI-9): the page API and
 * the MCP transport against PostgreSQL. Identities: ada (group `auditors`) may view the audit log
 * and is listed the report; alice (`content`) is listed it too and may not view the log.
 */
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pageLogin, startFakeUpstream, startTestIssuer, type FakeUpstream, type StartedPostgres, type TestIssuer, type TestLoginUser } from '@mandate/testing';
import { auditRows, connectClient, startApi, startDatabase, tokenFor, type RunningApi } from './helpers.js';

const CONFIG = fileURLToPath(new URL('./fixtures/report-config', import.meta.url));
const REPORT = 'governance.activity';
const MARKER = 'zz-argument-value';

const ACTIVITY = `
  - id: ${REPORT}
    title: Activity
    input_schema:
      type: object
      additionalProperties: false
      required: [from, to]
      properties: { from: { type: string, maxLength: 40 }, to: { type: string, maxLength: 40 } }
    sources:
      - { id: changes, records: changesets, window: { from: { input: from }, to: { input: to } } }
      - { id: decisions, records: approvals, window: { from: { input: from }, to: { input: to } } }
    blocks:
      - stat: { title: Changes, source: changes, count: true }
      - stat: { title: Time to approval, source: changes, avg: approval_seconds }
      - bars: { title: Changes per week, source: changes, count_by: created_week }
      - bars: { title: Decisions, source: decisions, count_by: decision }
      - table: { title: By requester, source: changes, columns: [requester, operation, status] }
`;

let postgres: StartedPostgres;
let databaseUrl: string;
let issuer: TestIssuer;
let upstream: FakeUpstream;
let api: RunningApi;
let configDir: string;

interface Session {
  cookie: string;
  csrfToken: string;
}
const ADA: TestLoginUser = { sub: 'ada-id', username: 'ada', groups: ['auditors'] };
const ALICE: TestLoginUser = { sub: 'alice-id', username: 'alice', groups: ['content'] };

async function seed(): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const insert = async (at: string, requester: string, submittedAt?: string): Promise<string> => {
      const id = randomUUID();
      await client.query(
        `INSERT INTO change_set (id, operation, connection, requester, client_id, args, hash, action, status, stats, config_hash, correlation_id, created_at, expires_at, approval_round, submission, approval_plan)
         VALUES ($1, 'shop.update_products', 'shop', $2, 'chat', $3::jsonb, 'h', 'update', 'completed', '{"total":2,"included":2,"excluded":{},"written":2,"failed":0,"skipped":0}'::jsonb, 'cfg', 'corr',
           $4::timestamptz, $4::timestamptz + interval '1 day', $5, $6::jsonb, $7::jsonb)`,
        [
          id,
          requester,
          JSON.stringify({ name: MARKER }),
          at,
          submittedAt === undefined ? 0 : 1,
          submittedAt === undefined ? null : JSON.stringify({ actor: requester, groups: [], correlationId: 'corr', at: submittedAt, role: 'content_manager', rule: 'r' }),
          submittedAt === undefined ? null : JSON.stringify({ reason: 'default', steps: ['lead'], widget: false, included: 2 }),
        ],
      );
      return id;
    };
    const decide = (changesetId: string, decision: string, ts: string) =>
      client.query(
        `INSERT INTO approval (id, changeset_id, round, step, role, approver, decision, comment, hash, item_count, channel, correlation_id, ts)
         VALUES ($1, $2, 1, 0, 'lead', 'lena-id', $3, $4, 'h', 2, 'page', 'corr', $5::timestamptz)`,
        [randomUUID(), changesetId, decision, `comment ${MARKER}`, ts],
      );
    const first = await insert('2026-11-02T09:00:00Z', 'alice-id', '2026-11-02T09:10:00.000Z');
    await decide(first, 'approved', '2026-11-02T09:10:40Z');
    const second = await insert('2026-11-10T09:00:00Z', 'bob-id', '2026-11-10T09:10:00.000Z');
    await decide(second, 'rejected', '2026-11-10T09:11:20Z');
    await insert('2026-11-11T09:00:00Z', 'alice-id');
    // Outside the window that is asked for.
    await insert('2026-12-01T00:00:00Z', 'alice-id');
    // January: more change-sets than a view shows rows, one of them by a requester whose name starts like a formula.
    await client.query(
      `INSERT INTO change_set (id, operation, connection, requester, args, hash, action, status, stats, config_hash, correlation_id, created_at, expires_at)
       SELECT gen_random_uuid(), 'shop.update_products', 'shop', CASE g WHEN 1 THEN '=cmd()' ELSE 'user-' || g END, $1::jsonb, 'h', 'update', 'completed', '{}'::jsonb, 'cfg', 'corr',
         timestamptz '2026-01-05' + (g * interval '1 minute'), timestamptz '2026-02-01'
       FROM generate_series(1, 600) g`,
      [JSON.stringify({ name: MARKER })],
    );
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  ({ postgres, databaseUrl } = await startDatabase());
  issuer = await startTestIssuer();
  upstream = await startFakeUpstream();
  configDir = await mkdtemp(join(tmpdir(), 'mandate-activity-e2e-'));
  await cp(CONFIG, configDir, { recursive: true });
  const connections = join(configDir, 'connections.yaml');
  await writeFile(connections, (await readFile(connections, 'utf8')).replaceAll('__UPSTREAM_URL__', upstream.url));
  const reports = join(configDir, 'reports.yaml');
  await writeFile(reports, (await readFile(reports, 'utf8')).trimEnd() + ACTIVITY);
  const roles = join(configDir, 'roles.yaml');
  await writeFile(
    roles,
    (await readFile(roles, 'utf8'))
      .replace('    reports: [catalog.brand_overview]', `    reports: [catalog.brand_overview, ${REPORT}]`)
      .replace('    view_audit: true', `    view_audit: true\n    reports: [${REPORT}]`),
  );
  api = await startApi(databaseUrl, { issuer, configDir });
  await seed();
});

afterAll(async () => {
  await api.close();
  await upstream.close();
  await issuer.close();
  await postgres.stop();
  await rm(configDir, { recursive: true });
});

async function login(user: TestLoginUser): Promise<Session> {
  issuer.setLoginUser(user);
  const { cookie, csrfToken } = await pageLogin(api.url, user.username ?? user.sub, 'unused');
  return { cookie, csrfToken };
}
async function get(path: string, session: Session): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${api.url}${path}`, { headers: { cookie: session.cookie } });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : (JSON.parse(text) as unknown) };
}
async function compute(session: Session, id: string, input: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown>; correlationId: string }> {
  const response = await fetch(`${api.url}/api/v1/reports/${id}/result`, {
    method: 'POST',
    headers: { cookie: session.cookie, origin: api.url, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' },
    body: JSON.stringify({ input }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, correlationId: response.headers.get('x-correlation-id') ?? '' };
}
const NOVEMBER = { from: '2026-11-01', to: '2026-12-01' };
const JANUARY = { from: '2026-01-01', to: '2026-02-01' };
/** The position of the table `By requester` among the blocks. */
const TABLE = 4;
async function download(session: Session, id: string, body: unknown, headers: Record<string, string | undefined> = {}): Promise<{ status: number; text: string; type: string | null; complete: string | null; disposition: string | null; correlationId: string }> {
  const all: Record<string, string | undefined> = { cookie: session.cookie, origin: api.url, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json', ...headers };
  const response = await fetch(`${api.url}/api/v1/reports/${id}/export`, {
    method: 'POST',
    headers: Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    // The bytes, not `text()`: that drops the byte order mark the file starts with.
    text: Buffer.from(await response.arrayBuffer()).toString('utf8'),
    type: response.headers.get('content-type'),
    complete: response.headers.get('mandate-report-complete'),
    disposition: response.headers.get('content-disposition'),
    correlationId: response.headers.get('x-correlation-id') ?? '',
  };
}

describe('RPT-7 a report over the installation\'s own record', () => {
  it('RPT-7 UI-9 a viewer of the audit log is listed the report and shown the numbers of the window, in the order of time', async () => {
    const ada = await login(ADA);
    expect(((await get('/api/v1/reports', ada)).body as { reports: { id: string }[] }).reports.map((r) => r.id)).toEqual([REPORT]);
    const view = await compute(ada, REPORT, NOVEMBER);
    expect(view.status).toBe(200);
    expect(view.body.report).toEqual({
      id: REPORT,
      title: 'Activity',
      complete: true,
      blocks: [
        { kind: 'stat', title: 'Changes', value: 3, complete: true },
        { kind: 'stat', title: 'Time to approval', value: 60, counted: 2, skipped: 1, complete: true },
        { kind: 'bars', title: 'Changes per week', complete: true, bars: [{ label: '2026-W45', value: 1 }, { label: '2026-W46', value: 2 }] },
        { kind: 'bars', title: 'Decisions', complete: true, bars: [{ label: 'approved', value: 1 }, { label: 'rejected', value: 1 }] },
        {
          kind: 'table',
          title: 'By requester',
          complete: true,
          columns: ['requester', 'operation', 'status'],
          rows: [
            ['alice-id', 'shop.update_products', 'completed'],
            ['bob-id', 'shop.update_products', 'completed'],
            ['alice-id', 'shop.update_products', 'completed'],
          ],
          total: 3,
          shown: 3,
        },
      ],
    });
    expect(JSON.stringify(view.body)).not.toContain(MARKER);
  });

  it('RPT-7 AUD-1 SEC-3 the view is audited as one decision and one report.viewed row, without the window or anything read', async () => {
    const ada = await login(ADA);
    const view = await compute(ada, REPORT, NOVEMBER);
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [view.correlationId]);
    expect(rows.map((r) => [r.action, r.subject, r.outcome])).toEqual([
      ['policy.decision', REPORT, 'ok'],
      ['report.viewed', REPORT, 'ok'],
    ]);
    expect(rows[1]?.details).toEqual({ sources: 2, complete: true });
    expect(JSON.stringify(rows)).not.toContain('2026-11-01');
    expect(JSON.stringify(rows)).not.toContain('bob-id');
  });

  it('RPT-7 a window that is no window is 400 invalid_input for its source, and nothing is shown', async () => {
    const ada = await login(ADA);
    for (const input of [{ from: '2026-12-01', to: '2026-11-01' }, { from: 'november', to: '2026-12-01' }, { from: '2025-11-01', to: '2026-12-01' }]) {
      expect(await compute(ada, REPORT, input), JSON.stringify(input)).toMatchObject({ status: 400, body: { error: 'invalid_input', source: 'changes' } });
    }
  });

  it('RPT-7 SEC-1 a viewer whose role lists the report but may not view the audit log gets what an unknown report gets, on every route', async () => {
    const alice = await login(ALICE);
    expect(((await get('/api/v1/reports', alice)).body as { reports: { id: string }[] }).reports.map((r) => r.id)).toEqual(['catalog.brand_overview']);
    const unknown = await get('/api/v1/reports/no.such.report', alice);
    expect(unknown).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(await get(`/api/v1/reports/${REPORT}`, alice)).toEqual(unknown);
    const refused = await compute(alice, REPORT, NOVEMBER);
    const unknownView = await compute(alice, 'no.such.report', NOVEMBER);
    expect([refused.status, refused.body]).toEqual([unknownView.status, unknownView.body]);
    expect(refused.status).toBe(404);
    // Nothing was decided, viewed or read for it.
    expect(await auditRows(databaseUrl, 'correlation_id = $1', [refused.correlationId])).toEqual([]);
  });

  it('RPT-6 RPT-7 MCP-2 the report is no tool: not listed and not callable, for the viewer of the audit log too', async () => {
    for (const [sub, groups] of [['ada-id', ['auditors']], ['alice-id', ['content']]] as const) {
      const client = await connectClient({ era: 'modern', baseUrls: [api.url], token: await tokenFor(issuer, api, sub, [...groups]) });
      try {
        expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(REPORT);
        await expect(client.callTool({ name: REPORT, arguments: NOVEMBER })).rejects.toThrow(`Tool ${REPORT} not found`);
      } finally {
        await client.close();
      }
    }
  });
});

describe('RPT-8 downloading a table of a report', () => {
  it('RPT-8 UI-9 the file has one line per change-set of the window, more than a view shows, and a cell that starts like a formula is guarded', async () => {
    const ada = await login(ADA);
    const view = await compute(ada, REPORT, JANUARY);
    expect((view.body.report as { blocks: { total?: number; shown?: number }[] }).blocks[TABLE]).toMatchObject({ total: 600, shown: 500 });
    const file = await download(ada, REPORT, { input: JANUARY, block: TABLE });
    expect([file.status, file.type, file.complete, file.disposition]).toEqual([200, 'text/csv; charset=utf-8', 'true', `attachment; filename="${REPORT}-5.csv"`]);
    const lines = file.text.split('\r\n').filter((line) => line !== '');
    expect(lines).toHaveLength(601);
    expect(lines.slice(0, 3)).toEqual(['\uFEFF"requester","operation","status"', `"'=cmd()","shop.update_products","completed"`, '"user-2","shop.update_products","completed"']);
    expect(file.text).not.toContain(MARKER);
  });

  it('RPT-8 AUD-1 SEC-3 a download is audited as one decision and one report.exported row with the block and the rows, without the window', async () => {
    const ada = await login(ADA);
    const file = await download(ada, REPORT, { input: JANUARY, block: TABLE });
    const rows = await auditRows(databaseUrl, 'correlation_id = $1', [file.correlationId]);
    expect(rows.map((r) => [r.action, r.subject, r.outcome, r.actor])).toEqual([
      ['policy.decision', REPORT, 'ok', 'ada-id'],
      ['report.exported', REPORT, 'ok', 'ada-id'],
    ]);
    expect(rows[1]?.details).toEqual({ sources: 2, complete: true, block: TABLE, rows: 600 });
    expect(JSON.stringify(rows)).not.toContain('2026-01-01');
  });

  it('RPT-8 SEC-1 SEC-8 a download is refused where a view is: no file for a block that is no table, without the CSRF token, for a bad window, or for a viewer who may not view the audit log', async () => {
    const ada = await login(ADA);
    const json = (file: { text: string }) => JSON.parse(file.text) as unknown;
    const stat = await download(ada, REPORT, { input: JANUARY, block: 0 });
    expect([stat.status, json(stat), stat.disposition]).toEqual([400, { error: 'invalid_block' }, null]);
    const forged = await download(ada, REPORT, { input: JANUARY, block: TABLE }, { 'x-csrf-token': undefined });
    expect([forged.status, json(forged)]).toEqual([403, { error: 'csrf' }]);
    const inverted = await download(ada, REPORT, { input: { from: '2026-02-01', to: '2026-01-01' }, block: TABLE });
    expect([inverted.status, json(inverted), inverted.disposition]).toEqual([400, { error: 'invalid_input', source: 'changes' }, null]);
    const alice = await login(ALICE);
    const hidden = await download(alice, REPORT, { input: JANUARY, block: TABLE });
    expect([hidden.status, json(hidden)]).toEqual([404, { error: 'not_found' }]);
    expect(await auditRows(databaseUrl, 'correlation_id = $1', [hidden.correlationId])).toEqual([]);
  });
});
