// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { CallToolResult } from '@modelcontextprotocol/server';
import { refusal } from './refusals.js';
import { isTaskAnswer, type ToolAnswer } from './tasks/task-result.js';
import { toolCallAuditEvent, type AuditLog, type AuditOutcome, type Caller } from '@mandate/core';

export interface AuditedRunDeps {
  readonly audit: AuditLog;
  readonly caller: Caller;
  readonly correlationId: string;
  /** Unverified client name the request declared, if any. */
  readonly declaredClientName?: string;
  readonly newId: () => string;
  /** Monotonic milliseconds, for the duration. */
  readonly now: () => number;
}

export const auditUnavailable = (correlationId: string): CallToolResult =>
  refusal('audit_unavailable', 'Audit unavailable; the call was not completed.', 'tell_operator', { correlationId });

const toolFailed = (correlationId: string): CallToolResult => refusal('handler_failed', 'Tool failed.', 'tell_operator', { correlationId });

/**
 * Runs an allowed call and stores its `tool.call` event (AUD-1) before the
 * result is returned. A call whose audit write fails is reported as failed: an
 * unaudited call is never presented as done (ADR 0013). Failures are not echoed
 * to the client, since their text can carry upstream detail (SEC-3).
 */
export type AuditDetails = Readonly<Record<string, string | number | boolean>>;

/**
 * `run` may call `report` with non-sensitive details (operation ID, upstream status) to
 * add to the `tool.call` event; later calls add to earlier ones.
 */
export async function auditedRun(
  tool: string,
  run: (report: (details: AuditDetails) => void) => Promise<ToolAnswer>,
  deps: AuditedRunDeps,
): Promise<ToolAnswer> {
  const started = deps.now();
  let details: AuditDetails = {};
  const report = (more: AuditDetails): void => {
    details = { ...details, ...more };
  };
  let result: ToolAnswer;
  let outcome: AuditOutcome;
  let failed = false;
  try {
    result = await run(report);
    // A task handle is a successful answer: the work it stands for continues elsewhere (MCP-7).
    outcome = !isTaskAnswer(result) && result.isError === true ? 'error' : 'ok';
  } catch {
    result = toolFailed(deps.correlationId);
    failed = true;
    outcome = 'error';
  }
  const event = toolCallAuditEvent({
    id: deps.newId(),
    caller: deps.caller,
    tool,
    outcome,
    correlationId: deps.correlationId,
    durationMs: deps.now() - started,
    ...(Object.keys(details).length === 0 ? {} : { details }),
    ...(failed ? { errorCode: 'handler_failed' } : {}),
    ...(deps.declaredClientName === undefined ? {} : { declaredClientName: deps.declaredClientName }),
  });
  try {
    await deps.audit.append(event);
  } catch {
    return auditUnavailable(deps.correlationId);
  }
  return result;
}
