// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** How a policy decision is recorded (POL-8) and how a denial is answered, for the pipeline and the built-ins. */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { DenyReason, PolicyDecision } from '@mandate/core';
import { retryAfterSeconds } from '../http/rate-limiter.js';
import { refusal } from './refusals.js';

const REASON_TEXT: Readonly<Record<DenyReason, (detail: string) => string>> = {
  no_grant: () => 'the operation is not granted to you',
  unknown_tool: () => 'the operation is not granted to you',
  scope_argument_missing: (d) => `argument '${d}' is required by your scope`,
  out_of_scope: (d) => `argument '${d}' is outside your scope`,
  denied_field: (d) => `field '${d}' is denied`,
  field_not_allowed: (d) => `field '${d}' is not allowed`,
  limit_exceeded: (d) => `limit ${d} reached`,
};

/**
 * A policy denial names its reason and rule, and only whom to ask (SEC-11). `unknown_tool` reads as
 * `no_grant` in the text, so the code says no more. `now` gives the wait until the next UTC minute.
 */
export function deniedResult(decision: PolicyDecision, now: Date): CallToolResult {
  const reason = decision.reason ?? 'no_grant';
  const code = reason === 'unknown_tool' ? 'no_grant' : reason;
  const text = `Denied by policy: ${REASON_TEXT[reason](decision.detail ?? '')} (rule ${decision.rule})`;
  if (reason === 'limit_exceeded' && decision.detail === 'calls_per_minute') return refusal(code, text, 'wait', { seconds: retryAfterSeconds(now) });
  return refusal(code, text, 'ask_administrator');
}

export { recordDecision, type DecisionIds } from '@mandate/upstream';
