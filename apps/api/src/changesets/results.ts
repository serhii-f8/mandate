// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Answers about a change-set, shared by the write call, `get_changeset` and the Tasks
 * handlers so one state yields one answer (MCP-7, MCP-4). Counts and IDs only (SEC-5).
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  encodeCursor,
  preparationErrorResult,
  preparedResult,
  type ChangeSetKind,
  type ChangeSetRecord,
  type ChangeSetRepository,
  type ChangeSetStats,
  type ChangeSetStatus,
  type InvocationResult,
} from '@mandate/core';
import { DEFAULT_WAIT_SECONDS, refusal, type NextStep } from '../mcp/refusals.js';

const FIRST_ITEMS = 20;

/** The prepared result: counts, hash and the first 20 items with the cursor for the rest. */
export async function preparedAnswer(repository: Pick<ChangeSetRepository, 'itemsPage'>, record: ChangeSetRecord, kind?: ChangeSetKind): Promise<InvocationResult> {
  const items = await repository.itemsPage(record.id, { limit: FIRST_ITEMS });
  const last = items.at(-1);
  const nextCursor = items.length === FIRST_ITEMS && record.stats.total > FIRST_ITEMS && last !== undefined ? encodeCursor(last.targetId) : undefined;
  return preparedResult(record, items, nextCursor, kind);
}

/** A change-set that failed, or was cancelled, while preparing. */
export function preparationErrorAnswer(record: ChangeSetRecord): InvocationResult {
  const code = record.status === 'cancelled' ? 'cancelled' : (record.errorCode ?? 'internal');
  return preparationErrorResult(record.operation, code, record.id, record.errorStatus);
}

export function expiredDuringPreparationAnswer(record: ChangeSetRecord): InvocationResult {
  // Named in the structured data, as a preparation error is, so the answer links its page (MCP-6).
  const structured = { changeset: { id: record.id, status: 'expired', errorCode: 'expired' } };
  return {
    text: `${record.operation} could not prepare a change-set: it expired before preparation finished (change-set ${record.id}).`,
    structured,
    dataText: JSON.stringify(structured),
    isError: true,
  };
}

export function preparingAnswer(id: string): InvocationResult {
  return {
    text: `Change-set ${id} is being prepared. Call get_changeset with this ID to see the result.`,
    structured: { changesetId: id, status: 'preparing' },
  };
}

export function executionSummaryText(status: ChangeSetStatus, stats: ChangeSetStats, drift: number): string {
  const v = stats.verification;
  // EXE-12: an item still pending counts as not confirmed.
  const verified = v === undefined ? '' : `; ${String(v.confirmed)} confirmed, ${String(v.unconfirmed + v.pending)} not confirmed`;
  return `${status}: ${String(stats.written)} written, ${String(stats.failed)} failed, ${String(stats.skipped)} skipped (${String(drift)} changed upstream since preparation)${verified}.`;
}

export function executionAnswer(record: ChangeSetRecord, errorCounts: Readonly<Record<string, number>>): InvocationResult {
  const drift = errorCounts.drift ?? 0;
  const { written, failed, skipped } = record.stats;
  return {
    text: executionSummaryText(record.status, record.stats, drift),
    structured: { changesetId: record.id, status: record.status, stats: { written, failed, skipped, drift, ...(record.stats.verification === undefined ? {} : { verification: record.stats.verification }) } },
    ...(record.status === 'failed' ? { isError: true, auditDetails: { errorCode: 'execution_failed' } } : {}),
  };
}

/**
 * The next step of each code an operation call fails with (SEC-11); a code that is not here
 * is answered as `internal`, `not_bound` among them: its text says nothing about the binding either.
 */
const NEXT_STEP = {
  // The call itself: what it names, or the file it passes (CS-10).
  targets_missing: 'other_arguments',
  duplicate_targets: 'other_arguments',
  too_many_targets: 'other_arguments',
  file_not_found: 'other_arguments',
  file_too_large: 'other_arguments',
  file_type_not_allowed: 'other_arguments',
  // An execution started, so it may have written; what it left is looked at, not written again.
  execution_failed: 'other_arguments',
  // Preparation; `nextStepOf` adds most other failures of a change-set that exists.
  incomplete_read: 'prepare_again',
  lookup_failed: 'prepare_again',
  cancelled: 'prepare_again',
  expired: 'prepare_again',
  config_changed: 'prepare_again',
  preparation_interrupted: 'prepare_again',
  executor_error: 'prepare_again',
  workflow_closed: 'prepare_again',
  // What only the installation's configuration can change.
  operation_unavailable: 'ask_administrator',
  risk_not_supported: 'ask_administrator',
  not_readable: 'ask_administrator',
  credential_missing: 'ask_administrator',
  credential_unusable: 'ask_administrator',
  egress_denied: 'ask_administrator',
  // The upstream has too many requests in flight.
  busy: 'wait',
  // Something did not work, here or upstream.
  executor_unavailable: 'tell_operator',
  upstream_changed: 'tell_operator',
  upstream_unavailable: 'tell_operator',
  timeout: 'tell_operator',
  network: 'tell_operator',
  http_status: 'tell_operator',
  invalid_response: 'tell_operator',
  mapping: 'tell_operator',
  upstream_error: 'tell_operator',
  internal: 'tell_operator',
} as const satisfies Record<string, NextStep>;

const isKnown = (code: unknown): code is keyof typeof NEXT_STEP => typeof code === 'string' && Object.hasOwn(NEXT_STEP, code);

/** The fixed code of a failed call: the one its audit row carries, else the one its change-set carries (tasks/get). */
function codeOf(r: InvocationResult): keyof typeof NEXT_STEP {
  const changeset = r.structured?.changeset as { readonly errorCode?: unknown } | undefined;
  const code = r.auditDetails?.errorCode ?? changeset?.errorCode;
  return isKnown(code) ? code : 'internal';
}

/**
 * A failed preparation is prepared again, unless the same call would fail the same way: on what it
 * names, on the configuration, on an upstream tool an operator has to review, or without the
 * execution service.
 */
function nextStepOf(r: InvocationResult, code: keyof typeof NEXT_STEP): NextStep {
  const next = NEXT_STEP[code];
  if (r.structured?.changeset === undefined || next === 'other_arguments' || next === 'ask_administrator') return next;
  return code === 'executor_unavailable' || code === 'upstream_changed' ? next : 'prepare_again';
}

/** An operation's result on the wire; `correlationId` is that of the request, for a failure to name (SEC-11). */
export function toCallToolResult(r: InvocationResult, correlationId: string): CallToolResult {
  if (r.isError === true) {
    const code = codeOf(r);
    const refused = refusal(code, r.text, nextStepOf(r, code), { seconds: DEFAULT_WAIT_SECONDS, correlationId, ...(r.structured === undefined ? {} : { structured: r.structured }) });
    // MCP-4: the text copy of the data stays a copy, with the code.
    return r.dataText === undefined ? refused : { ...refused, content: [...refused.content, { type: 'text', text: JSON.stringify(refused.structuredContent) }] };
  }
  return {
    // MCP-4: summary first; the data again as JSON for clients that ignore structuredContent.
    content: [{ type: 'text', text: r.text }, ...(r.dataText === undefined ? [] : [{ type: 'text' as const, text: r.dataText }])],
    ...(r.structured === undefined ? {} : { structuredContent: { ...r.structured } }),
  };
}

/** What a refused file argument says (CS-10): the path and the upload page, never a file name or content (SEC-1, SEC-3). */
export function fileRefusalResult(code: 'file_not_found' | 'file_too_large' | 'file_type_not_allowed', pointer: string, publicUrl: URL | undefined): InvocationResult {
  const text = {
    file_not_found: `The file at ${pointer} was not found.${publicUrl === undefined ? '' : ` Upload it at ${new URL('/app/files', publicUrl).href} and pass its ID.`}`,
    file_too_large: `The file at ${pointer} is larger than this operation allows.`,
    file_type_not_allowed: `The file at ${pointer} has a type this operation does not allow.`,
  }[code];
  return { text, isError: true };
}

export function isFileRefusal(code: string): code is 'file_not_found' | 'file_too_large' | 'file_type_not_allowed' {
  return code === 'file_not_found' || code === 'file_too_large' || code === 'file_type_not_allowed';
}
