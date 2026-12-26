// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** How a policy decision is recorded (POL-8): one `policy.decision` row, for a tool call and for a process step alike. */
import { policyDecisionAuditEvent, type AuditLog, type Caller, type PolicyDecision } from '@mandate/core';

/** Identifiers a decision row may carry besides the tool name; never argument values (SEC-3). */
export interface DecisionIds {
  /** The operation ID behind the called tool (MCP-9). */
  readonly operation?: string;
  readonly changesetId?: string;
}

/** Appends one `policy.decision` row; false when the audit could not be written. */
export async function recordDecision(
  deps: { readonly audit: AuditLog; readonly newId: () => string },
  req: { readonly caller: Caller; readonly correlationId: string },
  tool: string,
  decision: PolicyDecision,
  ids: DecisionIds = {},
): Promise<boolean> {
  try {
    const event = policyDecisionAuditEvent({
      id: deps.newId(),
      caller: req.caller,
      tool,
      ...(ids.operation === undefined ? {} : { operation: ids.operation }),
      decision,
      correlationId: req.correlationId,
    });
    await deps.audit.append(ids.changesetId === undefined ? event : { ...event, changesetId: ids.changesetId });
    return true;
  } catch {
    return false;
  }
}
