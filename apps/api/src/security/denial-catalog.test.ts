// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProcessStartCheck, ReportViewCheck } from '@mandate/config';
import type { DenyReason, LimitName, StartRefusal, StopCode } from '@mandate/core';
import type { FireOutcome, RunReportOutcome } from '@mandate/upstream';
import { describe, expect, it } from 'vitest';
import { NEXT_STEP_TEXT } from '../mcp/refusals.js';
import { DENIAL_PATHS } from '../../test/security/denial-catalog.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

// A new DenyReason or LimitName breaks compilation here until it is listed.
const DENY_REASONS = {
  no_grant: true,
  unknown_tool: true,
  scope_argument_missing: true,
  out_of_scope: true,
  denied_field: true,
  field_not_allowed: true,
  limit_exceeded: true,
} as const satisfies Record<DenyReason, true>;
// calls_per_minute is enforced by the tool pipeline, not by a start, so it is not a core LimitName.
const LIMITS = {
  records_per_operation: true,
  records_per_day: true,
  concurrent_executions: true,
} as const satisfies Record<LimitName, true>;
const ALL_LIMITS = [...Object.keys(LIMITS), 'calls_per_minute'];
// true: a denial path of SPEC 5.3 that needs an entry; false: a start refusal that is not a policy denial.
const START_REFUSALS = {
  not_found: false,
  hash_mismatch: false,
  expired: false,
  not_executable: false,
  limit_exceeded: true,
  not_approved: true,
  plan_blocked: false,
  // PRC-8: a step of a run does not start over an earlier step that is not completed.
  process_blocked: true,
  // PRC-7: a step of a run that has ended does not start.
  process_ended: true,
} as const satisfies Record<StartRefusal, boolean>;
const REQUIREMENTS = ['MCP-3', 'POL-1', 'POL-2', 'POL-3', 'POL-4', 'POL-5', 'POL-6', 'POL-7', 'POL-8', 'SEC-10'] as const;


// SEC-11 for sections 5.13 to 5.16: a new member of any of these unions breaks compilation here
// until it is listed, and the tests below fail until it has an entry.
const STOP_CODES = {
  step_not_completed: true,
  policy_denied: true,
  invalid_arguments: true,
  requirement_failed: true,
  read_truncated: true,
  read_failed: true,
  operation_missing: true,
  preparation_failed: true,
  expired: true,
  wait_timeout: true,
  unconfirmed_write: true,
} as const satisfies Record<StopCode, true>;
const PROCESS_START_REASONS = {
  unknown_process: true,
  no_grant: true,
  operation_not_granted: true,
} as const satisfies Record<Extract<ProcessStartCheck, { readonly effect: 'deny' }>['reason'], true>;
const TRIGGER_REFUSALS = {
  unknown_trigger: true,
  policy_denied: true,
  invalid_input: true,
  executor_unavailable: true,
} as const satisfies Record<Extract<FireOutcome, { readonly kind: 'refused' }>['reason'], true>;
const REPORT_CODES = {
  policy_denied: true,
  read_failed: true,
  invalid_arguments: true,
  rate_limited: true,
  unavailable: true,
} as const satisfies Record<Extract<RunReportOutcome, { readonly ok: false }>['code'], true>;
const REPORT_VIEW_REASONS = {
  unknown_report: true,
  no_grant: true,
  operation_not_granted: true,
} as const satisfies Record<Extract<ReportViewCheck, { readonly effect: 'deny' }>['reason'], true>;
// Carried as the prefix of a load issue's message; there is no union to check them against.
const PACKAGE_CODES = ['preset_integrity_mismatch', 'preset_integrity_required', 'preset_sdk_incompatible'];

const codes = DENIAL_PATHS.map((p) => p.code);
/** The codes that have no entry under any of the requirements. */
const missing = (requirements: readonly string[], wanted: readonly string[]): string[] =>
  wanted.filter((code) => !DENIAL_PATHS.some((p) => requirements.includes(p.requirement) && p.code === code));

describe('SEC-11 every denial path of SPEC 5.3 and every refusal of 5.13 to 5.16 has an entry and a test', () => {
  it('SEC-11 every DenyReason has an entry', () => {
    for (const reason of Object.keys(DENY_REASONS)) {
      expect(codes.some((c) => c === reason || c.startsWith(`${reason}/`)), reason).toBe(true);
    }
  });

  it('SEC-11 POL-4 every limit name has a limit_exceeded entry', () => {
    for (const limit of ALL_LIMITS) expect(codes, limit).toContain(`limit_exceeded/${limit}`);
  });

  it('SEC-11 POL-5 the start refusals not_approved and pending_approval have entries', () => {
    for (const [refusal, needsEntry] of Object.entries(START_REFUSALS)) {
      if (needsEntry) expect(codes.some((c) => c === refusal || c.startsWith(`${refusal}/`)), refusal).toBe(true);
    }
    // Not a StartRefusal: the submit answers `pending_approval` instead of starting.
    expect(codes).toContain('pending_approval');
  });

  it('SEC-11 every POL-1..POL-8 and SEC-10 has at least one entry', () => {
    for (const req of REQUIREMENTS) expect(DENIAL_PATHS.some((p) => p.requirement === req), req).toBe(true);
  });

  it('SEC-11 PRC-7 every stop code of a process run has an entry', () => {
    expect(missing(['PRC-4', 'PRC-6', 'PRC-7', 'PRC-8', 'TRG-2'], Object.keys(STOP_CODES))).toEqual([]);
  });

  it('SEC-11 PRC-3 every reason a process start is denied for has an entry', () => {
    expect(missing(['PRC-3'], Object.keys(PROCESS_START_REASONS))).toEqual([]);
  });

  it('SEC-11 TRG-3 every refusal of a trigger firing has an entry', () => {
    expect(missing(['TRG-3'], Object.keys(TRIGGER_REFUSALS))).toEqual([]);
  });

  it('SEC-11 RPT-5 every code a report view fails with has an entry', () => {
    expect(missing(['RPT-4', 'RPT-5'], Object.keys(REPORT_CODES))).toEqual([]);
  });

  it('SEC-11 RPT-7 every refusal of a report over the installation\'s own record has an entry', () => {
    expect(missing(['RPT-7'], ['not_found', 'unknown_tool', 'policy_denied/audit_view_required', 'invalid_arguments', 'unavailable'])).toEqual([]);
  });

  it('SEC-11 RPT-2 every reason a report view is denied for has an entry', () => {
    expect(missing(['RPT-2'], Object.keys(REPORT_VIEW_REASONS))).toEqual([]);
  });

  it('SEC-11 EXT-1 EXT-2 EXT-3 the refusals of a package, its SDK range and its pin, have an entry', () => {
    expect(missing(['EXT-1', 'EXT-2', 'EXT-3'], PACKAGE_CODES)).toEqual([]);
  });

  it('SEC-11 PRC-8 both refusals of the order of a run, a start and a rollback, have an entry', () => {
    expect(missing(['PRC-8'], ['process_blocked', 'process_order'])).toEqual([]);
  });

  it('SEC-11 PRC-7 the start of a step whose run has ended has an entry', () => {
    expect(missing(['PRC-7'], ['process_ended'])).toEqual([]);
  });

  it('SEC-11 PRC-13 UI-11 the refusals of the list of runs, as a tool and on the page, have an entry', () => {
    expect(missing(['PRC-13'], ['unknown_tool', 'invalid_arguments'])).toEqual([]);
    expect(missing(['UI-11'], ['bad_query', 'not_found'])).toEqual([]);
  });

  it('SEC-11 every entry of the MCP tool surface names how it is answered, its code and, for a tool result, one of the five next steps', () => {
    expect(Object.keys(NEXT_STEP_TEXT)).toHaveLength(5);
    const incomplete = DENIAL_PATHS.flatMap((p) => {
      if (p.surface !== 'mcp') return 'answer' in p ? [p.id] : [];
      const { answer } = p;
      const next = answer.as === 'result' ? Object.hasOwn(NEXT_STEP_TEXT, answer.next) : !('next' in answer);
      return /^[a-z][a-z_]*$/.test(answer.code) && next ? [] : [p.id];
    });
    expect(incomplete).toEqual([]);
    // MCP-2: whatever the lookup refused for, the caller is answered alike.
    expect(new Set(DENIAL_PATHS.flatMap((p) => (p.surface === 'mcp' && p.answer.as === 'error' ? [p.answer.code] : [])))).toEqual(new Set(['unknown_tool']));
  });

  it('SEC-11 entry ids are unique', () => {
    const ids = DENIAL_PATHS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('SEC-11 each entry names an existing test file that contains its title verbatim', () => {
    const missing = DENIAL_PATHS.filter((p) => {
      const file = resolve(root, p.test.file);
      if (!existsSync(file)) return true;
      // A test-title call: it( or test(, then the quoted title.
      const title = p.test.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return !new RegExp(`\\b(?:it|test)(?:\\.each\\([^)]*\\))?\\(\\s*(['"\`])${title}\\1`).test(readFileSync(file, 'utf8'));
    }).map((p) => `${p.id}: ${p.test.file} :: ${p.test.title}`);
    expect(missing).toEqual([]);
  });
});
