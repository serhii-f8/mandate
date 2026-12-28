// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** Reports in the tool pipeline (RPT-2, RPT-6, ADR 0082): listed and computed as read-only tools. */
import { ProtocolError, type CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import type { AuditEventInput, Caller, RateCounter, ReportResult } from '@mandate/core';
import { FakeInvoker, InMemoryAuditLog } from '@mandate/testing';
import type { RunReportInput, RunReportOutcome } from '@mandate/upstream';
import { pingTool } from './builtin-tools.js';
import { isTaskAnswer, type ToolAnswer } from './tasks/task-result.js';
import { callTool, listTools, snapshotOf, type PipelineDeps, type PipelineRequest } from './tool-pipeline.js';
import { WidgetBundles } from './widget-bundles.js';

const SOURCE = `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: issues.search
    connection: tracker
    risk: read
    description: Search issues.
    upstream: { method: GET, path: /issues, query: { milestone: { arg: milestone } }, response: { items: $, fields_from_arg: fields } }
    input_schema:
      type: object
      properties: { milestone: { type: string }, fields: { type: array, items: { type: string } } }
      required: [milestone, fields]
      additionalProperties: false
    fields_arg: fields
    paging: none
reports:
  - id: release.status
    title: Release status
    description: Open and closed issues of a milestone.
    input_schema: { type: object, additionalProperties: false, required: [milestone], properties: { milestone: { type: string, maxLength: 50 } } }
    sources:
      - { id: issues, call: issues.search, args: { milestone: { input: milestone }, fields: [id, state] } }
    blocks:
      - stat: { title: Issues, source: issues, count: true }
roles:
  - id: release_manager
    grants:
      - { operation: issues.search }
    reports: [release.status]
  - id: onlooker
    grants: []
    reports: [release.status]
  - id: developer
    grants:
      - { operation: issues.search }
role_mapping:
  - { group: release, roles: [release_manager] }
  - { group: onlookers, roles: [onlooker] }
  - { group: dev, roles: [developer] }
`;

const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: SOURCE }]);
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const CONFIGURATION: LoadedConfiguration = loaded.configuration;

const REPORT = 'release.status';
const MARKER = 'zz-milestone-value';
const alice: Caller = { subject: 'alice-id', clientId: 'mandate-mcp', groups: ['release'] };
const bob: Caller = { subject: 'bob-id', groups: ['dev'] };
const carol: Caller = { subject: 'carol-id', groups: ['onlookers'] };

const RESULT: ReportResult = {
  id: REPORT,
  title: 'Release status',
  complete: false,
  blocks: [
    { kind: 'stat', title: 'Issues', value: 12, complete: true },
    { kind: 'stat', title: 'Points', value: 30, complete: false, skipped: 2, read: 5000 },
    { kind: 'bars', title: 'By state', complete: true, bars: [{ label: 'open', value: 8 }, { label: 'closed', value: 4 }], other: 3 },
    { kind: 'table', title: 'Open', complete: false, columns: ['id', 'title'], rows: [['1', 'Crash'], ['2', 'Typo']], total: 700, shown: 2, read: 5000 },
  ],
};

function plain(answer: ToolAnswer): CallToolResult {
  if (isTaskAnswer(answer)) throw new Error('unexpected task answer');
  return answer;
}
const text = (result: CallToolResult): string => result.content.map((c) => (c as { text?: string }).text ?? '').join('');

function setup(options: { service?: boolean; outcome?: RunReportOutcome; widgets?: PipelineDeps['widgets'] } = {}) {
  const audit = new InMemoryAuditLog();
  const runs: RunReportInput[] = [];
  const hits: string[] = [];
  const rateCounter: RateCounter = { hit: (key) => (hits.push(key), Promise.resolve(99)) };
  let n = 0;
  const deps: PipelineDeps = {
    snapshot: () => snapshotOf(CONFIGURATION),
    builtins: [pingTool],
    invokerFor: () => new FakeInvoker(),
    audit,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => 0,
    rateCounter,
    wallClock: () => new Date('2026-12-27T12:00:30.000Z'),
    widgets: options.widgets ?? WidgetBundles.empty(),
    publicUrl: new URL('https://mandate.example.test'),
    ...(options.service === false
      ? {}
      : {
          reports: {
            run: (input) => {
              runs.push(input);
              return Promise.resolve(options.outcome ?? { ok: true, result: RESULT });
            },
          },
        }),
  };
  const req = (caller: Caller): PipelineRequest => ({ caller, correlationId: 'corr-1', snapshot: deps.snapshot(), tasks: false });
  const rows = (action: string): AuditEventInput[] => audit.events.filter((e) => e.action === action);
  return { audit, deps, req, runs, hits, rows };
}

describe('MCP-2 RPT-2 reports in the tool list', () => {
  it('RPT-6 tools/list shows a report as a read-only tool, only to roles that list it', async () => {
    const t = setup();
    expect((await listTools(t.deps, t.req(alice))).find((tool) => tool.name === REPORT)).toEqual({
      name: REPORT,
      title: 'Release status',
      description: 'Release status. Open and closed issues of a milestone.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['milestone'], properties: { milestone: { type: 'string', maxLength: 50 } } },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    });
    expect((await listTools(t.deps, t.req(bob))).map((tool) => tool.name)).not.toContain(REPORT);
  });

  it('RPT-6 MCP-5 MCP-6 the report tool links the report widget when its bundle is present, and nothing when it is not', async () => {
    const uri = 'ui://mandate/report.html';
    const widgets: PipelineDeps['widgets'] = { list: () => [], read: () => undefined, uriFor: (kind) => (kind === 'report' ? uri : undefined) };
    const linked = (await listTools(setup({ widgets }).deps, setup().req(alice))).find((tool) => tool.name === REPORT);
    expect(linked?._meta).toEqual({ ui: { resourceUri: uri }, 'ui/resourceUri': uri });
    expect((await listTools(setup().deps, setup().req(alice))).find((tool) => tool.name === REPORT)?._meta).toBeUndefined();
  });

  it('RPT-6 without the report service no report is listed or callable (fail closed)', async () => {
    const t = setup({ service: false });
    expect((await listTools(t.deps, t.req(alice))).map((tool) => tool.name)).not.toContain(REPORT);
    await expect(callTool(t.deps, t.req(alice), REPORT, { milestone: 'v1' })).rejects.toThrow(`Tool ${REPORT} not found`);
  });
});

describe('RPT-6 calling a report', () => {
  it('RPT-2 SEC-1 a caller whose role does not list the report gets tool not found, as for a name that does not exist', async () => {
    const t = setup();
    await expect(callTool(t.deps, t.req(bob), REPORT, { milestone: 'v1' })).rejects.toThrow(new ProtocolError(-32602, `Tool ${REPORT} not found`, { code: 'unknown_tool' }));
    expect(t.rows('policy.decision')[0]).toMatchObject({ decision: 'deny', subject: REPORT, details: { rule: 'default-deny', reason: 'no_grant' } });
    expect(t.runs).toHaveLength(0);
  });

  it('RPT-6 invalid input is refused before policy', async () => {
    const t = setup();
    const result = plain(await callTool(t.deps, t.req(alice), REPORT, { milestone: 5 }));
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(`Input validation error: Invalid arguments for tool ${REPORT}`);
    expect(t.rows('policy.decision')).toHaveLength(0);
    expect(t.runs).toHaveLength(0);
  });

  it("RPT-2 SEC-1 a role that lists the report without a grant for a source's operation is denied before anything is read", async () => {
    const t = setup();
    const result = plain(await callTool(t.deps, t.req(carol), REPORT, { milestone: 'v1' }));
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Denied by policy: the operation is not granted to you (rule role:onlooker/report:release.status) Ask whoever administers this installation.');
    expect(t.rows('policy.decision')[0]).toMatchObject({ actor: 'carol-id', decision: 'deny', subject: REPORT, details: { rule: 'role:onlooker/report:release.status', reason: 'no_grant' } });
    expect(t.runs).toHaveLength(0);
  });

  it('RPT-6 an allowed call writes one decision row with the report rule, runs the report under the request snapshot and answers its blocks', async () => {
    const t = setup();
    const result = plain(await callTool(t.deps, t.req(alice), REPORT, { milestone: MARKER }));
    expect(result.isError).toBeUndefined();
    expect(t.runs).toEqual([{ definition: CONFIGURATION.reports.get(REPORT), caller: alice, correlationId: 'corr-1', input: { milestone: MARKER }, configuration: CONFIGURATION }]);
    expect(result.structuredContent).toEqual({ report: RESULT, pageUrl: 'https://mandate.example.test/app/reports/release.status' });
    expect(text(result)).toBe(
      [
        'Release status (incomplete: at least one part is over the first records only)',
        'Issues: 12',
        'Points: 30 (first 5000 records only; 2 without a number left out)',
        'By state: open 8, closed 4, others 3',
        'Open (first 5000 records only; 2 of 700 rows):',
        'id | title',
        '1 | Crash',
        '2 | Typo',
        'Open: https://mandate.example.test/app/reports/release.status',
      ].join('\n'),
    );
    expect(t.rows('policy.decision')).toHaveLength(1);
    expect(t.rows('policy.decision')[0]).toMatchObject({ actor: 'alice-id', clientId: 'mandate-mcp', decision: 'allow', subject: REPORT, details: { rule: 'role:release_manager/report:release.status' } });
    // AUD-1, SEC-3: the call row names the report, never its input or what it showed.
    expect(t.rows('tool.call')[0]).toMatchObject({ outcome: 'ok', subject: REPORT, details: { report: REPORT } });
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
    expect(JSON.stringify(t.audit.events)).not.toContain('Crash');
    // The call of the report itself is not counted; each source is, where it is authorized (RPT-5).
    expect(t.hits).toEqual([]);
  });

  it('SEC-1 a report whose decision cannot be audited does not run', async () => {
    const t = setup();
    t.audit.failNext = new Error('database down');
    expect(plain(await callTool(t.deps, t.req(alice), REPORT, { milestone: 'v1' })).isError).toBe(true);
    expect(t.runs).toHaveLength(0);
  });

  it.each<[string, RunReportOutcome, string, Record<string, unknown>]>([
    ['a denied source', { ok: false, code: 'policy_denied', source: 'issues', reason: 'out_of_scope' }, 'The report was not computed: reading source issues is denied by policy (out_of_scope). Nothing is shown. Ask whoever administers this installation.', { reason: 'policy_denied', code: 'policy_denied', source: 'issues', detail: 'out_of_scope' }],
    ['a failed read', { ok: false, code: 'read_failed', source: 'issues', reason: 'upstream_error' }, 'The report was not computed: reading source issues failed (upstream_error). Nothing is shown. Give the correlation ID corr-1 to the operator.', { reason: 'read_failed', code: 'read_failed', source: 'issues', detail: 'upstream_error' }],
    ['arguments a source refuses', { ok: false, code: 'invalid_arguments', source: 'issues' }, 'The report was not computed: the input makes invalid arguments for source issues. Nothing is shown. Call it again with other arguments.', { reason: 'invalid_arguments', code: 'invalid_arguments', source: 'issues' }],
    ['an input a filter compares with that was not given', { ok: false, code: 'invalid_arguments' }, 'The report was not computed: an input that a part of the report filters by was not given. Nothing is shown. Call it again with other arguments.', { reason: 'invalid_arguments', code: 'invalid_arguments' }],
    ['the rate limit', { ok: false, code: 'rate_limited', source: 'issues', retryAfterMs: 30_000 }, 'The report was not computed: the call rate limit was reached. Try again in 30 seconds. Nothing is shown. Wait 30 seconds and call it again.', { reason: 'rate_limited', code: 'rate_limited', retry_after_seconds: 30 }],
    ['an unavailable service', { ok: false, code: 'unavailable' }, 'The report was not computed: the service is unavailable. Try again later. Nothing is shown. Give the correlation ID corr-1 to the operator.', { reason: 'unavailable', code: 'unavailable' }],
  ])('RPT-5 %s answers the whole report as an error with its code and nothing partial', async (_name, outcome, message, structured) => {
    const t = setup({ outcome });
    const result = plain(await callTool(t.deps, t.req(alice), REPORT, { milestone: 'v1' }));
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(message);
    expect(result.structuredContent).toEqual(structured);
    expect(t.rows('tool.call')[0]).toMatchObject({ outcome: 'error', details: { report: REPORT } });
  });
});
