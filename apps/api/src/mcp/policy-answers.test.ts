// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { DenyReason } from '@mandate/core';
import { deniedResult } from './policy-answers.js';

const NOW = new Date('2026-11-17T12:00:30.000Z');
const ADMINISTRATOR = 'Ask whoever administers this installation.';

/** The text of 1.6.0 for each reason, with the detail `brand`. */
const TEXT_1_6_0 = {
  no_grant: 'Denied by policy: the operation is not granted to you (rule r)',
  unknown_tool: 'Denied by policy: the operation is not granted to you (rule r)',
  scope_argument_missing: "Denied by policy: argument 'brand' is required by your scope (rule r)",
  out_of_scope: "Denied by policy: argument 'brand' is outside your scope (rule r)",
  denied_field: "Denied by policy: field 'brand' is denied (rule r)",
  field_not_allowed: "Denied by policy: field 'brand' is not allowed (rule r)",
  limit_exceeded: 'Denied by policy: limit brand reached (rule r)',
} as const satisfies Record<DenyReason, string>;

describe('SEC-11 policy denials', () => {
  it('SEC-11 a policy denial names its reason and rule as before and adds only the administrator sentence', () => {
    for (const reason of Object.keys(TEXT_1_6_0) as DenyReason[]) {
      const result = deniedResult({ effect: 'deny', rule: 'r', reason, detail: 'brand', roles: [] }, NOW);
      expect(result.content, reason).toEqual([{ type: 'text', text: `${TEXT_1_6_0[reason]} ${ADMINISTRATOR}` }]);
      // The text never told an operation that is gone from one that is not granted, so the code does not either.
      expect(result.structuredContent, reason).toEqual({ code: reason === 'unknown_tool' ? 'no_grant' : reason });
    }
    expect(deniedResult({ effect: 'deny', rule: 'r', roles: [] }, NOW).structuredContent).toEqual({ code: 'no_grant' });
  });

  it('SEC-11 POL-4 over calls_per_minute the next step is to wait for the next UTC minute', () => {
    const decision = { effect: 'deny', rule: 'r', reason: 'limit_exceeded', detail: 'calls_per_minute', roles: [] } as const;
    expect(deniedResult(decision, NOW)).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'Denied by policy: limit calls_per_minute reached (rule r) Wait 30 seconds and call it again.' }],
      structuredContent: { code: 'limit_exceeded' },
    });
  });
});
