// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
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
