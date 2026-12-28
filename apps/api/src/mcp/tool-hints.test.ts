// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ManifestAction, ManifestDefinition, OperationDefinition, ProcessDefinition, ProcessStep, ReportDefinition, ReportSource, RiskClass } from '@mandate/core';
import { createBuiltinTools, type BuiltinToolDeps, type ExclusionWiring } from './builtin-tools.js';
import { operationHints, processHints, reportHints, type ToolHints } from './tool-hints.js';

// Nothing of the dependencies is used before a call but the public URL.
const BUILTINS = createBuiltinTools({ publicUrl: new URL('https://mandate.example.test'), processRuns: {} } as unknown as BuiltinToolDeps, {} as ExclusionWiring);

const builtin = (name: string): ToolHints | undefined => BUILTINS.find((tool) => tool.name === name)?.hints;

/** Only the action of a manifest matters here; `manifest` without one is an update. */
const operation = (risk: RiskClass, manifest?: { readonly action?: ManifestAction }): Pick<OperationDefinition, 'risk' | 'manifest'> => ({
  risk,
  ...(manifest === undefined ? {} : { manifest: manifest as ManifestDefinition }),
});

const OPERATIONS = new Map<string, Pick<OperationDefinition, 'risk'>>([
  ['shop.get', { risk: 'read' }],
  ['shop.update', { risk: 'write' }],
  ['shop.post', { risk: 'write_opaque' }],
  ['shop.purge', { risk: 'destructive' }],
]);

/** A process of one step per name; `undefined` is a wait step, which calls nothing. */
const process = (...calls: (string | undefined)[]): ProcessDefinition => ({
  id: 'p',
  title: 'P',
  inputSchema: { type: 'object' },
  steps: calls.map((call, i): ProcessStep => ({ id: `s${String(i)}`, args: {}, require: [], submit: 'manual', ...(call === undefined ? { wait: { seconds: 60 } } : { call }) })),
});

const CALL: ReportSource = { id: 'issues', call: 'issues.search', args: {}, maxRecords: 10 };
const RECORDS: ReportSource = { id: 'record', records: 'changesets', window: { from: '2026-01-01', to: '2026-02-01' }, maxRecords: 10 };
const report = (...sources: ReportSource[]): Pick<ReportDefinition, 'sources'> => ({ sources });

const ROWS: readonly (readonly [tool: string, hints: ToolHints | undefined, readOnly: boolean, destructive: boolean, openWorld: boolean])[] = [
  ['an operation, risk read', operationHints(operation('read')), true, false, true],
  ['an operation, risk write, action create', operationHints(operation('write', { action: 'create' })), false, false, true],
  ['an operation, risk write, action update', operationHints(operation('write', { action: 'update' })), false, true, true],
  ['an operation, risk write, no action stated', operationHints(operation('write', {})), false, true, true],
  ['an operation, risk write, action delete', operationHints(operation('write', { action: 'delete' })), false, true, true],
  ['an operation, risk write, no manifest', operationHints(operation('write')), false, true, true],
  ['an operation, risk write_opaque', operationHints(operation('write_opaque')), false, true, true],
  ['an operation, risk destructive', operationHints(operation('destructive')), false, true, true],
  ['an operation, risk destructive, action create', operationHints(operation('destructive', { action: 'create' })), false, true, true],
  ['a process with a write step', processHints(process('shop.get', 'shop.update'), OPERATIONS), false, true, true],
  ['a process with an opaque step', processHints(process('shop.post'), OPERATIONS), false, true, true],
  ['a process with a destructive step', processHints(process('shop.purge'), OPERATIONS), false, true, true],
  ['a process with a step that calls an unknown operation', processHints(process('shop.get', 'shop.gone'), OPERATIONS), false, true, true],
  ['a process of reads and waits', processHints(process('shop.get', undefined), OPERATIONS), false, false, true],
  ['a report over upstream reads', reportHints(report(CALL)), true, false, true],
  ['a report over upstream reads and records', reportHints(report(RECORDS, CALL)), true, false, true],
  ['a report over records only', reportHints(report(RECORDS)), true, false, false],
  ['ping', builtin('ping'), true, false, false],
  ['list_my_operations', builtin('list_my_operations'), true, false, false],
  ['get_changeset', builtin('get_changeset'), true, false, false],
  ['review_changeset', builtin('review_changeset'), true, false, false],
  ['list_staged_files', builtin('list_staged_files'), true, false, false],
  ['get_process_run', builtin('get_process_run'), true, false, false],
  ['list_process_runs', builtin('list_process_runs'), true, false, false],
  ['rollback_changeset', builtin('rollback_changeset'), true, false, false],
  ['create_plan', builtin('create_plan'), false, false, false],
  ['exclude_changeset_items', builtin('exclude_changeset_items'), false, false, false],
  ['cancel_changeset', builtin('cancel_changeset'), false, true, true],
  ['cancel_process_run', builtin('cancel_process_run'), false, true, true],
  ['submit_for_approval', builtin('submit_for_approval'), false, true, true],
  ['decide_changeset', builtin('decide_changeset'), false, true, true],
];

describe('MCP-12 the hints of every kind of tool', () => {
  it.each(ROWS)('MCP-12 %s', (_tool, hints, readOnlyHint, destructiveHint, openWorldHint) => {
    expect(hints).toEqual({ readOnlyHint, destructiveHint, openWorldHint });
  });

  it('MCP-12 EXE-7 cancel_changeset says that it also stops an execution, and what that leaves', () => {
    expect(BUILTINS.find((tool) => tool.name === 'cancel_changeset')?.description).toBe(
      'Cancel a change-set you prepared. One that is not being executed is cancelled at once; a running execution stops after its current batch, and what it has written stays written.',
    );
  });

  it('MCP-12 every built-in tool has a row', () => {
    const rows = new Set(ROWS.map(([tool]) => tool));
    expect(BUILTINS.map((tool) => tool.name).filter((name) => !rows.has(name))).toEqual([]);
  });
});
