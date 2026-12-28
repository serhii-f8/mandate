// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** Processes in the tool pipeline (PRC-3, PRC-4, ADR 0080): listed and started as tools, authorized before a run exists. */
import { ProtocolError, type CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import type { AuditEventInput, Caller, RateCounter } from '@mandate/core';
import { FakeInvoker, InMemoryAuditLog } from '@mandate/testing';
import type { StartRunInput, StartRunResult } from '../processes/process-runs.js';
import { pingTool } from './builtin-tools.js';
import { isTaskAnswer, type ToolAnswer } from './tasks/task-result.js';
import { callTool, listTools, snapshotOf, type PipelineDeps, type PipelineRequest } from './tool-pipeline.js';
import { WidgetBundles } from './widget-bundles.js';

const SOURCE = `version: 1
connections:
  - { id: magento, adapter: openapi, base_url: https://shop.example.test/rest, credential_ref: magento-integration, auth: { scheme: bearer } }
operations:
  - id: catalog.search_products
    connection: magento
    risk: read
    description: Search the catalog by brand.
    upstream: { method: GET, path: /V1/products, query: { brand: { arg: brand } }, response: { items: items, fields_from_arg: fields } }
    input_schema:
      type: object
      properties: { brand: { type: string }, fields: { type: array, items: { type: string } } }
      required: [brand, fields]
      additionalProperties: false
    fields_arg: fields
processes:
  - id: catalog.audit_brand
    title: Audit a brand
    description: Reads the products of a brand.
    input_schema:
      type: object
      additionalProperties: false
      required: [brand]
      properties: { brand: { type: string, maxLength: 50 } }
    steps:
      - id: products
        call: catalog.search_products
        args: { brand: { input: brand }, fields: [sku] }
roles:
  - id: content_manager
    limits: { calls_per_minute: 1 }
    grants:
      - { operation: catalog.search_products, scope: { brand: [acme] } }
    processes: [catalog.audit_brand]
  - id: lister
    grants: []
    processes: [catalog.audit_brand]
  - id: support_agent
    grants:
      - { operation: catalog.search_products }
role_mapping:
  - { group: content, roles: [content_manager] }
  - { group: listers, roles: [lister] }
  - { group: support, roles: [support_agent] }
`;

const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: SOURCE }]);
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const CONFIGURATION: LoadedConfiguration = loaded.configuration;

const PROCESS = 'catalog.audit_brand';
const RUN = '11111111-1111-4111-8111-111111111111';
const MARKER = 'zz-brand-value';
const alice: Caller = { subject: 'alice-id', clientId: 'mandate-mcp', groups: ['content'] };
const bob: Caller = { subject: 'bob-id', groups: ['support'] };
const carol: Caller = { subject: 'carol-id', groups: ['listers'] };

function plain(answer: ToolAnswer): CallToolResult {
  if (isTaskAnswer(answer)) throw new Error('unexpected task answer');
  return answer;
}

const text = (result: CallToolResult): string => result.content.map((c) => (c as { text?: string }).text ?? '').join('');

function setup(options: { gateway?: boolean; result?: StartRunResult } = {}) {
  const audit = new InMemoryAuditLog();
  const starts: StartRunInput[] = [];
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
    wallClock: () => new Date('2026-12-26T12:00:30.000Z'),
    widgets: WidgetBundles.empty(),
    publicUrl: new URL('https://mandate.example.test'),
    ...(options.gateway === false
      ? {}
      : {
          processes: {
            start: (input) => {
              starts.push(input);
              return Promise.resolve(options.result ?? { ok: true, view: { runId: RUN, processId: PROCESS, status: 'running', steps: [{ id: 'products', status: 'pending' }] } });
            },
          },
        }),
  };
  const req = (caller: Caller): PipelineRequest => ({ caller, correlationId: 'corr-1', snapshot: deps.snapshot(), tasks: false });
  const rows = (action: string): AuditEventInput[] => audit.events.filter((e) => e.action === action);
  return { audit, deps, req, starts, hits, rows };
}

describe('MCP-2 PRC-3 processes in the tool list', () => {
  it('MCP-2 tools/list shows a process only to roles that grant it', async () => {
    const t = setup();
    const mine = await listTools(t.deps, t.req(alice));
    expect(mine.find((tool) => tool.name === PROCESS)).toEqual({
      name: PROCESS,
      title: 'Audit a brand',
      description: 'Audit a brand. Reads the products of a brand.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['brand'], properties: { brand: { type: 'string', maxLength: 50 } } },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    });
    expect((await listTools(t.deps, t.req(bob))).map((tool) => tool.name)).not.toContain(PROCESS);
  });

  it('PRC-7 without the run service no process is listed or callable (fail closed)', async () => {
    const t = setup({ gateway: false });
    expect((await listTools(t.deps, t.req(alice))).map((tool) => tool.name)).not.toContain(PROCESS);
    await expect(callTool(t.deps, t.req(alice), PROCESS, { brand: 'acme' })).rejects.toThrow(`Tool ${PROCESS} not found`);
  });
});

describe('PRC-4 starting a process', () => {
  it('PRC-4 a caller without the grant gets tool not found, as for a name that does not exist', async () => {
    const t = setup();
    await expect(callTool(t.deps, t.req(bob), PROCESS, { brand: 'acme' })).rejects.toThrow(new ProtocolError(-32602, `Tool ${PROCESS} not found`, { code: 'unknown_tool' }));
    expect(t.rows('policy.decision')[0]).toMatchObject({ decision: 'deny', subject: PROCESS, details: { rule: 'default-deny', reason: 'no_grant' } });
    expect(t.starts).toHaveLength(0);
  });

  it('PRC-4 invalid input is refused before policy', async () => {
    const t = setup();
    const result = plain(await callTool(t.deps, t.req(alice), PROCESS, { brand: 5 }));
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(`Input validation error: Invalid arguments for tool ${PROCESS}`);
    expect(t.rows('policy.decision')).toHaveLength(0);
    expect(t.rows('tool.call')[0]).toMatchObject({ outcome: 'error', details: { errorCode: 'invalid_arguments' } });
    expect(t.starts).toHaveLength(0);
    const missing = plain(await callTool(t.deps, t.req(alice), PROCESS, undefined));
    expect(missing.isError).toBe(true);
    expect(t.starts).toHaveLength(0);
  });

  it("PRC-4 a role lacking one step's operation is denied before a run exists", async () => {
    const t = setup();
    const result = plain(await callTool(t.deps, t.req(carol), PROCESS, { brand: 'acme' }));
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Denied by policy: the operation is not granted to you (rule role:lister/process:catalog.audit_brand) Ask whoever administers this installation.');
    expect(t.rows('policy.decision')).toHaveLength(1);
    expect(t.rows('policy.decision')[0]).toMatchObject({ actor: 'carol-id', decision: 'deny', subject: PROCESS, details: { rule: 'role:lister/process:catalog.audit_brand', reason: 'no_grant' } });
    expect(t.starts).toHaveLength(0);
  });

  it('PRC-3 PRC-4 an allowed start writes one decision row with the process rule, then starts the run under the request snapshot', async () => {
    const t = setup();
    const result = plain(await callTool(t.deps, t.req(alice), PROCESS, { brand: MARKER }));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ run_id: RUN, process: PROCESS, status: 'running', steps: [{ id: 'products', status: 'pending' }], pageUrl: `https://mandate.example.test/app/processes/${RUN}` });
    expect(t.rows('policy.decision')).toHaveLength(1);
    expect(t.rows('policy.decision')[0]).toMatchObject({ actor: 'alice-id', clientId: 'mandate-mcp', decision: 'allow', subject: PROCESS, correlationId: 'corr-1', details: { rule: 'role:content_manager/process:catalog.audit_brand' } });
    expect(t.starts).toEqual([{ definition: CONFIGURATION.processes.get(PROCESS), caller: alice, correlationId: 'corr-1', input: { brand: MARKER }, configHash: CONFIGURATION.hash }]);
    // AUD-1, SEC-3: the call row names the process and the run, never the input.
    expect(t.rows('tool.call')[0]).toMatchObject({ outcome: 'ok', subject: PROCESS, details: { process: PROCESS, runId: RUN } });
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
    expect(t.audit.events.map((e) => e.action)).toEqual(['policy.decision', 'tool.call']);
  });

  it('POL-4 PRC-4 starting a process is not charged against calls_per_minute', async () => {
    const t = setup();
    plain(await callTool(t.deps, t.req(alice), PROCESS, { brand: 'acme' }));
    const second = plain(await callTool(t.deps, t.req(alice), PROCESS, { brand: 'acme' }));
    expect(second.isError).toBeUndefined();
    expect(t.hits).toEqual([]);
  });

  it('SEC-1 a start whose decision cannot be audited does not run', async () => {
    const t = setup();
    t.audit.failNext = new Error('database down');
    const result = plain(await callTool(t.deps, t.req(alice), PROCESS, { brand: 'acme' }));
    expect(result.isError).toBe(true);
    expect(t.starts).toHaveLength(0);
  });

  it('PRC-7 a run whose workflow could not be started is answered as an error and audited with the run', async () => {
    const t = setup({ result: { ok: false, reason: 'executor_unavailable', runId: RUN } });
    const result = plain(await callTool(t.deps, t.req(alice), PROCESS, { brand: 'acme' }));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ reason: 'executor_unavailable', run_id: RUN, pageUrl: `https://mandate.example.test/app/processes/${RUN}`, code: 'executor_unavailable' });
    expect(t.rows('tool.call')[0]).toMatchObject({ outcome: 'error', details: { process: PROCESS, runId: RUN } });
  });
});
