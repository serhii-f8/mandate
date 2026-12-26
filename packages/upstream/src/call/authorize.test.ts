// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import type { Caller, RateCounter } from '@mandate/core';
import { InMemoryAuditLog, InMemoryRateCounter } from '@mandate/testing';
import { authorizeOperationCall, type CallAuthorizationDeps, type OperationCall } from './authorize.js';
import { snapshotOf } from './snapshot.js';

const SOURCES = {
  'connections.yaml': `version: 1
connections:
  - { id: magento, adapter: openapi, base_url: https://shop.example.test/rest, credential_ref: magento-integration, auth: { scheme: bearer } }
`,
  'operations.yaml': `version: 1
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
`,
  'roles.yaml': `version: 1
roles:
  - id: content_manager
    limits: { calls_per_minute: 2 }
    grants:
      - { operation: catalog.search_products, id: own-brands, scope: { brand: [acme, globex] }, deny_fields: [cost] }
role_mapping:
  - { group: content, roles: [content_manager] }
`,
};
const loaded = await loadConfigurationSources(Object.entries(SOURCES).map(([file, text]) => ({ file, text })));
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const CONFIG: LoadedConfiguration = loaded.configuration;
const alice: Caller = { subject: 'alice-id', clientId: 'mandate-mcp', groups: ['content'] };
const MARKER = 'zz-marker-brand';

function setup(rateCounter: RateCounter = new InMemoryRateCounter()) {
  const audit = new InMemoryAuditLog();
  let n = 0;
  const deps: CallAuthorizationDeps = { audit, rateCounter, newId: () => `id-${String(++n)}`, wallClock: () => new Date('2026-12-26T10:00:30Z') };
  const snapshot = snapshotOf(CONFIG);
  const operation = CONFIG.policy.operations.find((op) => op.id === 'catalog.search_products');
  if (operation === undefined) throw new Error('operation missing');
  const call = (rawArgs: unknown): OperationCall => ({ caller: alice, correlationId: 'corr-1', snapshot, operation, tool: operation.toolName, rawArgs });
  const rows = (action: string) => audit.events.filter((e) => e.action === action);
  return { deps, call, audit, rows };
}

describe('authorizeOperationCall: one authorization for a tool call and a process step (ADR 0079)', () => {
  it('MCP-3 invalid arguments: kind invalid_arguments, one tool.call row with errorCode invalid_arguments and the operation ID, no policy.decision row', async () => {
    const { deps, call, rows } = setup();
    const result = await authorizeOperationCall(deps, call({ brand: 7 }));
    expect(result.kind).toBe('invalid_arguments');
    expect(rows('policy.decision')).toHaveLength(0);
    expect(rows('tool.call')).toHaveLength(1);
    expect(rows('tool.call')[0]?.details).toMatchObject({ errorCode: 'invalid_arguments', operation: 'catalog.search_products' });
  });

  it('MCP-3 missing arguments are validated as an empty object', async () => {
    const { deps, call } = setup();
    expect((await authorizeOperationCall(deps, call(undefined))).kind).toBe('invalid_arguments');
  });

  it('POL-1 an allowed call returns the validated arguments and writes one policy.decision allow row carrying the operation ID', async () => {
    const { deps, call, rows, audit } = setup();
    const result = await authorizeOperationCall(deps, call({ brand: 'acme', fields: ['sku'] }));
    expect(result).toMatchObject({ kind: 'allowed', args: { brand: 'acme', fields: ['sku'] }, decision: { effect: 'allow', rule: 'role:content_manager/grant:own-brands' } });
    expect(audit.events).toHaveLength(1);
    expect(rows('policy.decision')[0]?.details).toMatchObject({ operation: 'catalog.search_products' });
  });

  it("POL-2 a call out of scope is denied with the engine's rule and reason, in one deny row", async () => {
    const { deps, call, rows } = setup();
    const result = await authorizeOperationCall(deps, call({ brand: 'initech', fields: ['sku'] }));
    expect(result).toMatchObject({ kind: 'denied', decision: { effect: 'deny', reason: 'out_of_scope', detail: 'brand' } });
    expect(rows('policy.decision')).toHaveLength(1);
  });

  it('POL-3 a denied field is denied', async () => {
    const { deps, call } = setup();
    expect(await authorizeOperationCall(deps, call({ brand: 'acme', fields: ['cost'] }))).toMatchObject({ kind: 'denied', decision: { reason: 'denied_field' } });
  });

  it('POL-4 over calls_per_minute: denied, rule role:<role>/limit:calls_per_minute, reason limit_exceeded, exactly one policy.decision row for that call', async () => {
    const { deps, call, rows } = setup();
    const args = { brand: 'acme', fields: ['sku'] };
    await authorizeOperationCall(deps, call(args));
    await authorizeOperationCall(deps, call(args));
    const third = await authorizeOperationCall(deps, call(args));
    expect(third).toMatchObject({ kind: 'denied', decision: { rule: 'role:content_manager/limit:calls_per_minute', reason: 'limit_exceeded', detail: 'calls_per_minute' } });
    expect(rows('policy.decision')).toHaveLength(3);
  });

  it('POL-4 a failing counter: rate_limit_unavailable, one deny row with detail calls_per_minute_unavailable and nothing of the error', async () => {
    const failing: RateCounter = { hit: () => Promise.reject(new Error(`boom ${MARKER}`)) };
    const { deps, call, rows, audit } = setup(failing);
    const result = await authorizeOperationCall(deps, call({ brand: 'acme', fields: ['sku'] }));
    expect(result.kind).toBe('rate_limit_unavailable');
    expect(rows('policy.decision')).toHaveLength(1);
    expect(JSON.stringify(rows('policy.decision')[0])).toContain('calls_per_minute_unavailable');
    expect(JSON.stringify(audit.events)).not.toContain(MARKER);
  });

  it('POL-8 an allow whose audit row cannot be written: audit_unavailable', async () => {
    const { deps, call, audit } = setup();
    audit.failNext = new Error('audit down');
    expect((await authorizeOperationCall(deps, call({ brand: 'acme', fields: ['sku'] }))).kind).toBe('audit_unavailable');
  });

  it('POL-8 a deny whose audit row cannot be written is still a deny', async () => {
    const { deps, call, audit } = setup();
    audit.failNext = new Error('audit down');
    expect((await authorizeOperationCall(deps, call({ brand: 'initech', fields: ['sku'] }))).kind).toBe('denied');
  });

  it('SEC-3 no argument value appears in any row written, allowed, denied or invalid', async () => {
    const { deps, call, audit } = setup();
    await authorizeOperationCall(deps, call({ brand: 'acme', fields: [MARKER] }));
    await authorizeOperationCall(deps, call({ brand: MARKER, fields: ['sku'] }));
    await authorizeOperationCall(deps, call({ brand: 'acme', fields: ['sku'], [MARKER]: MARKER }));
    expect(audit.events.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audit.events)).not.toContain(MARKER);
  });
});
