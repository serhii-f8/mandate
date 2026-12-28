// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What `tools/list` states about each tool (MCP-12, ADR 0096). A hint describes the change a tool
 * sets in motion, not only what the call itself does; it never depends on the caller, and where the
 * truth is unknown it is the less safe one.
 */
import type { OperationDefinition, ProcessDefinition, ReportDefinition } from '@mandate/core';

/** All three are always stated: the protocol reads an absent hint as a default, not as unknown. */
export interface ToolHints {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly openWorldHint: boolean;
}

/** A built-in that only reads Mandate's own record. */
export const READS_OWN_RECORD: ToolHints = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
/** A built-in that changes only Mandate's own record, and nothing that cannot be made again. */
export const CHANGES_OWN_RECORD: ToolHints = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
/**
 * A built-in that stops work. A cancel ends an execution between two batches, so part of a change is written
 * upstream and part is not (EXE-7), or a run that cannot be resumed; it also decides whether a next write happens.
 */
export const STOPS_WORK: ToolHints = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
/** A built-in that lets a prepared change reach the upstream system. */
export const RELEASES_CHANGES: ToolHints = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

/** Only a create adds without overwriting; an update replaces a value, and an opaque write is unknown. */
export function operationHints(op: Pick<OperationDefinition, 'risk' | 'manifest'>): ToolHints {
  const readOnly = op.risk === 'read';
  const creates = op.risk === 'write' && op.manifest?.action === 'create';
  return { readOnlyHint: readOnly, destructiveHint: !readOnly && !creates, openWorldHint: true };
}

/**
 * Starting a run is itself a change, so a process is never read-only. A step that calls an operation
 * missing from `operations` counts as a write; a wait step calls nothing.
 */
export function processHints(definition: ProcessDefinition, operations: ReadonlyMap<string, Pick<OperationDefinition, 'risk'>>): ToolHints {
  const writes = definition.steps.some((step) => step.call !== undefined && operations.get(step.call)?.risk !== 'read');
  return { readOnlyHint: false, destructiveHint: writes, openWorldHint: true };
}

/** A report only reads: upstream systems, or Mandate's own record (RPT-7). */
export function reportHints(definition: Pick<ReportDefinition, 'sources'>): ToolHints {
  return { readOnlyHint: true, destructiveHint: false, openWorldHint: definition.sources.some((source) => 'call' in source) };
}
