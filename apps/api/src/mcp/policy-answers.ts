// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** How a policy decision is recorded (POL-8) and how a denial is answered, for the pipeline and the built-ins. */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { DenyReason, PolicyDecision } from '@mandate/core';

const REASON_TEXT: Readonly<Record<DenyReason, (detail: string) => string>> = {
  no_grant: () => 'the operation is not granted to you',
  unknown_tool: () => 'the operation is not granted to you',
  scope_argument_missing: (d) => `argument '${d}' is required by your scope`,
  out_of_scope: (d) => `argument '${d}' is outside your scope`,
  denied_field: (d) => `field '${d}' is denied`,
  field_not_allowed: (d) => `field '${d}' is not allowed`,
  limit_exceeded: (d) => `limit ${d} reached`,
};

export function deniedResult(decision: PolicyDecision): CallToolResult {
  const reason = REASON_TEXT[decision.reason ?? 'no_grant'](decision.detail ?? '');
  return { isError: true, content: [{ type: 'text', text: `Denied by policy: ${reason} (rule ${decision.rule})` }] };
}

export { recordDecision, type DecisionIds } from '@mandate/upstream';
