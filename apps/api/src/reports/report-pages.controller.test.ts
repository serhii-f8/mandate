// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { PassThrough } from 'node:stream';
import type { Response } from 'express';
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type ConfigurationHolder } from '@mandate/config';
import type { RunReportOutcome } from '@mandate/upstream';
import { InMemoryAuditLog } from '@mandate/testing';
import type { ReportRunner } from '../app.js';
import type { EndpointRateLimiter } from '../http/rate-limiter.js';
import type { PageRequest } from '../web/access.js';
import { ReportPagesController } from './report-pages.controller.js';

const YAML = `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: issues.list
    connection: tracker
    risk: read
    description: Issues.
    upstream: { method: GET, path: /issues }
    input_schema: { type: object, additionalProperties: false, properties: {} }
    paging: none
reports:
  - id: issues.count
    title: Issues
    input_schema: { type: object, additionalProperties: false, properties: {} }
    sources:
      - { id: issues, call: issues.list }
    blocks:
      - stat: { title: Issues, source: issues, count: true }
roles:
  - id: viewer
    reports: [issues.count]
    grants:
      - { operation: issues.list }
role_mapping:
  - { group: viewers, roles: [viewer] }
`;
const ORIGIN = 'https://mandate.example.test';

type LimitResult = Awaited<ReturnType<EndpointRateLimiter['check']>>;

async function setup(options: { outcome?: RunReportOutcome; limit?: LimitResult; auditDown?: boolean } = {}) {
  const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: YAML }]);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
  const audit = new InMemoryAuditLog();
  if (options.auditDown === true) audit.append = () => Promise.reject(new Error('audit down'));
  let runs = 0;
  const runner: ReportRunner = {
    run: () => {
      runs += 1;
      return Promise.resolve(options.outcome ?? { ok: true, result: { id: 'issues.count', title: 'Issues', complete: true, blocks: [] } });
    },
  };
  const limiter = { check: () => Promise.resolve(options.limit ?? { allowed: true }) } as unknown as EndpointRateLimiter;
  const controller = new ReportPagesController({ current: loaded.configuration } as unknown as ConfigurationHolder, runner, audit, limiter, { publicOrigin: ORIGIN, freshAuthSeconds: 300 });
  const headers = new Map<string, string>();
  const answer: { status?: number; body?: unknown } = {};
  const res = {
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    setHeader: (name: string, value: string) => void headers.set(name.toLowerCase(), value),
    status(code: number) {
      answer.status = code;
      return this;
    },
    json(body: unknown) {
      answer.body = body;
      return this;
    },
  } as unknown as Response;
  const req = {
    headers: { origin: ORIGIN, 'x-csrf-token': 'csrf-test-token' },
    page: { session: { subject: 'alice', groups: ['viewers'], clientId: 'web', csrfToken: 'csrf-test-token', authTime: new Date() }, roles: ['viewer'] },
  } as unknown as PageRequest;
  const view = async () => {
    await controller.result(req, res, 'issues.count', { input: {} });
    return { ...answer, retryAfter: headers.get('retry-after') };
  };
  return { view, audit, runs: () => runs };
}

describe('UI-9 RPT-5 what the report page answers when a report is not computed', () => {
  it('RPT-5 a computed report is 200', async () => {
    const t = await setup();
    expect(await t.view()).toMatchObject({ status: 200, body: { report: { id: 'issues.count' } } });
  });

  it('RPT-5 SEC-1 a view decision that cannot be audited is 503 unavailable with Retry-After, and nothing runs', async () => {
    const t = await setup({ auditDown: true });
    expect(await t.view()).toEqual({ status: 503, body: { error: 'unavailable' }, retryAfter: expect.stringMatching(/^[1-9]\d*$/) as string });
    expect(t.runs()).toBe(0);
  });

  it('RPT-5 a report the runner answers unavailable is 503 with Retry-After', async () => {
    const t = await setup({ outcome: { ok: false, code: 'unavailable' } });
    expect(await t.view()).toEqual({ status: 503, body: { error: 'unavailable' }, retryAfter: expect.stringMatching(/^[1-9]\d*$/) as string });
  });

  it('SEC-10 RPT-5 the endpoint limit of the user is 429 rate_limited with Retry-After, before the view decision and the run', async () => {
    const t = await setup({ limit: { allowed: false, retryAfterSeconds: 17 } as LimitResult });
    expect(await t.view()).toEqual({ status: 429, body: { error: 'rate_limited' }, retryAfter: '17' });
    expect(t.runs()).toBe(0);
    expect(t.audit.events).toEqual([]);
  });

  it('SEC-10 RPT-5 an endpoint limit that cannot be counted is 503 unavailable', async () => {
    const t = await setup({ limit: { allowed: false, unavailable: true } as LimitResult });
    expect(await t.view()).toMatchObject({ status: 503, body: { error: 'unavailable' } });
    expect(t.runs()).toBe(0);
  });

  it('RPT-5 an input that a where compares with and that was not given is 400 invalid_input without a source', async () => {
    const t = await setup({ outcome: { ok: false, code: 'invalid_arguments' } });
    expect(await t.view()).toMatchObject({ status: 400, body: { error: 'invalid_input' } });
  });
});

describe('RPT-7 UI-9 a report over the installation\'s own record on the page', () => {
  const ACTIVITY = YAML.replace(
    'roles:\n',
    `  - id: activity
    title: Activity
    input_schema: { type: object, additionalProperties: false, required: [from, to], properties: { from: { type: string }, to: { type: string } } }
    sources:
      - { id: changes, records: changesets, window: { from: { input: from }, to: { input: to } } }
    blocks:
      - stat: { title: Changes, source: changes, count: true }
roles:
  - id: auditor
    view_audit: true
    reports: [activity]
    grants: []
`,
  )
    .replace('reports: [issues.count]', 'reports: [issues.count, activity]')
    .replace('role_mapping:\n', 'role_mapping:\n  - { group: audit, roles: [auditor] }\n');

  async function page(groups: string[]) {
    const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: ACTIVITY }]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const audit = new InMemoryAuditLog();
    const ran: string[] = [];
    const runner: ReportRunner = {
      run: (input) => {
        ran.push(input.definition.id);
        return Promise.resolve({ ok: true, result: { id: input.definition.id, title: 'Activity', complete: true, blocks: [] } });
      },
    };
    const limiter = { check: () => Promise.resolve({ allowed: true }) } as unknown as EndpointRateLimiter;
    const controller = new ReportPagesController({ current: loaded.configuration } as unknown as ConfigurationHolder, runner, audit, limiter, { publicOrigin: ORIGIN, freshAuthSeconds: 300 });
    const call = async (act: (res: Response) => void | Promise<void>) => {
      const answer: { status?: number; body?: unknown } = {};
      const res = {
        getHeader: () => undefined,
        setHeader: () => undefined,
        status(code: number) {
          answer.status = code;
          return this;
        },
        json(body: unknown) {
          answer.body = body;
          return this;
        },
      } as unknown as Response;
      await act(res);
      return answer;
    };
    const req = {
      headers: { origin: ORIGIN, 'x-csrf-token': 'csrf-test-token' },
      page: { session: { subject: 'alice', groups, clientId: 'web', csrfToken: 'csrf-test-token', authTime: new Date() }, roles: [] },
    } as unknown as PageRequest;
    const input = { input: { from: '2026-12-01', to: '2026-12-08' } };
    return {
      list: () =>
        call((res) => {
          controller.list(req, res);
        }),
      describe: (id: string) =>
        call((res) => {
          controller.describe(req, res, id);
        }),
      result: (id: string) => call((res) => controller.result(req, res, id, input)),
      ran,
      audit,
    };
  }

  it('RPT-7 a viewer of the audit log is listed the report, described it and shown it', async () => {
    const t = await page(['audit']);
    expect(await t.list()).toMatchObject({ status: 200, body: { reports: [{ id: 'activity', title: 'Activity' }] } });
    expect(await t.describe('activity')).toMatchObject({ status: 200, body: { id: 'activity' } });
    expect(await t.result('activity')).toMatchObject({ status: 200, body: { report: { id: 'activity' } } });
    expect(t.ran).toEqual(['activity']);
  });

  it('RPT-7 SEC-1 a viewer whose role lists it but may not view the audit log gets what an unknown report gets: not listed, 404, nothing decided and nothing run', async () => {
    const t = await page(['viewers']);
    expect(await t.list()).toMatchObject({ status: 200, body: { reports: [{ id: 'issues.count' }] } });
    const unknown = await t.result('no.such.report');
    expect(unknown).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(await t.describe('activity')).toEqual(await t.describe('no.such.report'));
    expect(await t.result('activity')).toEqual(unknown);
    expect(t.ran).toEqual([]);
    expect(t.audit.events).toEqual([]);
  });
});

describe('RPT-8 UI-9 downloading a table of a report', () => {
  const TABLES = YAML.replace("      - stat: { title: Issues, source: issues, count: true }", "      - stat: { title: Issues, source: issues, count: true }\n      - table: { title: List, source: issues, columns: [id, title] }");

  async function page(options: { outcome?: RunReportOutcome; groups?: string[] } = {}) {
    const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: TABLES }]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const audit = new InMemoryAuditLog();
    const ran: (number | undefined)[] = [];
    const runner: ReportRunner = {
      run: (input) => {
        ran.push(input.table);
        return Promise.resolve(
          options.outcome ?? {
            ok: true,
            result: { id: 'issues.count', title: 'Issues', complete: true, blocks: [] },
            table: { title: 'List', columns: ['id', 'title'], rows: [['1', '=cmd()'], ['2', 'Typo']], complete: true },
          },
        );
      },
    };
    const limiter = { check: () => Promise.resolve({ allowed: true }) } as unknown as EndpointRateLimiter;
    const controller = new ReportPagesController({ current: loaded.configuration } as unknown as ConfigurationHolder, runner, audit, limiter, { publicOrigin: ORIGIN, freshAuthSeconds: 300 });
    const download = async (body: unknown, headers: Record<string, string> = { origin: ORIGIN, 'x-csrf-token': 'csrf-test-token' }, id = 'issues.count') => {
      const sent = new Map<string, string>();
      const answer: { status?: number; body?: unknown } = {};
      const stream = new PassThrough();
      const pieces: Buffer[] = [];
      stream.on('data', (piece: Buffer) => pieces.push(piece));
      const res = Object.assign(stream, {
        getHeader: (name: string) => sent.get(name.toLowerCase()),
        setHeader: (name: string, value: string) => void sent.set(name.toLowerCase(), value),
        status(code: number) {
          answer.status = code;
          return res;
        },
        json(value: unknown) {
          answer.body = value;
          return res;
        },
      }) as unknown as Response;
      const req = { headers, page: { session: { subject: 'alice', groups: options.groups ?? ['viewers'], clientId: 'web', csrfToken: 'csrf-test-token', authTime: new Date() }, roles: [] } } as unknown as PageRequest;
      await controller.export(req, res, id, body);
      return { ...answer, headers: Object.fromEntries(sent), file: Buffer.concat(pieces).toString('utf8') };
    };
    return { download, ran, audit };
  }

  it('RPT-8 a table is sent as a CSV file with every row the runner answered, and the run is asked for that block', async () => {
    const t = await page();
    const sent = await t.download({ input: {}, block: 1 });
    expect(sent.status).toBe(200);
    expect(sent.body).toBeUndefined();
    expect(sent.headers).toMatchObject({
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="issues.count-2.csv"',
      'x-content-type-options': 'nosniff',
      'mandate-report-complete': 'true',
    });
    expect(sent.file).toBe(`\uFEFF"id","title"\r\n"1","'=cmd()"\r\n"2","Typo"\r\n`);
    expect(t.ran).toEqual([1]);
  });

  it('RPT-8 RPT-4 a table over a cut source says so in a header and in the last line of the file', async () => {
    const t = await page({ outcome: { ok: true, result: { id: 'issues.count', title: 'Issues', complete: false, blocks: [] }, table: { title: 'List', columns: ['id'], rows: [['1']], complete: false, read: 5000 } } });
    const sent = await t.download({ input: {}, block: 1 });
    expect(sent.headers['mandate-report-complete']).toBe('false');
    expect(sent.file.endsWith('"Incomplete: only the first 5000 records of the source were read"\r\n')).toBe(true);
  });

  it('RPT-8 a block that is no table, and a body that names none, are 400 before anything is decided or run', async () => {
    const t = await page();
    expect(await t.download({ input: {}, block: 0 })).toMatchObject({ status: 400, body: { error: 'invalid_block' }, file: '' });
    expect(await t.download({ input: {}, block: 7 })).toMatchObject({ status: 400, body: { error: 'invalid_block' } });
    for (const body of [{ input: {} }, { input: {}, block: '1' }, { input: {}, block: -1 }, { input: {}, block: 1.5 }, { input: {}, block: 12 }, { input: {}, block: 1, extra: true }, null]) {
      expect(await t.download(body), JSON.stringify(body)).toMatchObject({ status: 400, body: { error: 'invalid_body' } });
    }
    expect(t.ran).toEqual([]);
    expect(t.audit.events).toEqual([]);
  });

  it('RPT-8 SEC-8 SEC-1 a download without the CSRF token is 403, and an unlisted report is the 404 of an unknown one', async () => {
    const t = await page();
    expect(await t.download({ input: {}, block: 1 }, { origin: ORIGIN })).toMatchObject({ status: 403, body: { error: 'csrf' }, file: '' });
    expect(await t.download({ input: {}, block: 1 }, undefined, 'no.such.report')).toMatchObject({ status: 404, body: { error: 'not_found' } });
    const stranger = await page({ groups: ['strangers'] });
    expect(await stranger.download({ input: {}, block: 1 })).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(t.ran).toEqual([]);
  });

  it('RPT-8 RPT-5 a refused or failed export is the answer of a refused view: a code, no file and no file headers', async () => {
    const denied = await page({ outcome: { ok: false, code: 'policy_denied', source: 'issues', reason: 'out_of_scope' } });
    const sent = await denied.download({ input: {}, block: 1 });
    expect(sent).toMatchObject({ status: 403, body: { error: 'policy_denied', source: 'issues', detail: 'out_of_scope' }, file: '' });
    expect(sent.headers).not.toHaveProperty('content-disposition');
    const failed = await page({ outcome: { ok: false, code: 'read_failed', source: 'issues', reason: 'upstream_error' } });
    expect(await failed.download({ input: {}, block: 1 })).toMatchObject({ status: 502, body: { error: 'read_failed' }, file: '' });
    // A run that answers no table although one was asked for is not a file.
    const none = await page({ outcome: { ok: true, result: { id: 'issues.count', title: 'Issues', complete: true, blocks: [] } } });
    expect(await none.download({ input: {}, block: 1 })).toMatchObject({ status: 503, body: { error: 'unavailable' }, file: '' });
  });
});
