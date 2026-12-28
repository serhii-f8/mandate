// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** A report over the installation's own record is a page only (RPT-6, RPT-7): never a tool, whoever asks. */
import { ProtocolError } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources } from '@mandate/config';
import type { Caller, RateCounter } from '@mandate/core';
import { FakeInvoker, InMemoryAuditLog } from '@mandate/testing';
import type { RunReportInput } from '@mandate/upstream';
import { pingTool } from './builtin-tools.js';
import { listedReports } from './report-tools.js';
import { callTool, listTools, snapshotOf, type PipelineDeps, type PipelineRequest } from './tool-pipeline.js';
import { WidgetBundles } from './widget-bundles.js';

const SOURCE = `version: 1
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
  - id: activity
    title: Activity
    input_schema: { type: object, additionalProperties: false, required: [from, to], properties: { from: { type: string }, to: { type: string } } }
    sources:
      - { id: changes, records: changesets, window: { from: { input: from }, to: { input: to } } }
    blocks:
      - stat: { title: Changes, source: changes, count: true }
roles:
  - id: auditor
    view_audit: true
    reports: [activity, issues.count]
    grants:
      - { operation: issues.list }
  - id: viewer
    reports: [activity, issues.count]
    grants:
      - { operation: issues.list }
role_mapping:
  - { group: audit, roles: [auditor] }
  - { group: viewers, roles: [viewer] }
`;

const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: SOURCE }]);
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const CONFIGURATION = loaded.configuration;
const auditor: Caller = { subject: 'alice-id', clientId: 'mandate-mcp', groups: ['audit'] };
const viewer: Caller = { subject: 'bob-id', clientId: 'mandate-mcp', groups: ['viewers'] };
const INPUT = { from: '2026-12-01', to: '2026-12-08' };

function setup() {
  const audit = new InMemoryAuditLog();
  const runs: RunReportInput[] = [];
  const rateCounter: RateCounter = { hit: () => Promise.resolve(1) };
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
    widgets: WidgetBundles.empty(),
    publicUrl: new URL('https://mandate.example.test'),
    reports: {
      run: (input) => {
        runs.push(input);
        return Promise.resolve({ ok: true, result: { id: input.definition.id, title: 'T', complete: true, blocks: [] } });
      },
    },
  };
  const req = (caller: Caller): PipelineRequest => ({ caller, correlationId: 'corr-1', snapshot: deps.snapshot(), tasks: false });
  return { deps, req, runs, audit };
}

describe('RPT-7 who is shown a report over the installation\'s own record', () => {
  it('RPT-7 RPT-2 SEC-1 the page lists it for a viewer of the audit log and for nobody else, though both roles list it', () => {
    expect(listedReports(CONFIGURATION, auditor, 'page').map((r) => r.id)).toEqual(['issues.count', 'activity']);
    expect(listedReports(CONFIGURATION, viewer, 'page').map((r) => r.id)).toEqual(['issues.count']);
    expect(listedReports(CONFIGURATION, { subject: 'nobody', groups: [] }, 'page')).toEqual([]);
  });

  it('RPT-6 RPT-7 it is never a tool: tools/list leaves it out even for a viewer of the audit log', async () => {
    const t = setup();
    expect(listedReports(CONFIGURATION, auditor, 'tool').map((r) => r.id)).toEqual(['issues.count']);
    for (const caller of [auditor, viewer]) {
      const names = (await listTools(t.deps, t.req(caller))).map((tool) => tool.name);
      expect(names).toContain('issues.count');
      expect(names).not.toContain('activity');
    }
  });

  it('RPT-6 RPT-7 MCP-2 a call by its name answers as for a name that does not exist, and nothing runs', async () => {
    const t = setup();
    for (const caller of [auditor, viewer]) {
      await expect(callTool(t.deps, t.req(caller), 'activity', INPUT)).rejects.toThrow(new ProtocolError(-32602, 'Tool activity not found', { code: 'unknown_tool' }));
    }
    await expect(callTool(t.deps, t.req(auditor), 'no.such.report', INPUT)).rejects.toThrow(new ProtocolError(-32602, 'Tool no.such.report not found', { code: 'unknown_tool' }));
    expect(t.runs).toEqual([]);
    // The other report of the same roles still runs as a tool.
    await callTool(t.deps, t.req(viewer), 'issues.count', {});
    expect(t.runs.map((r) => r.definition.id)).toEqual(['issues.count']);
  });
});
