// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * SEC-11: every denial path of SPEC section 5.3, and every refusal of sections 5.13 to 5.16
 * (processes, triggers, reports, extension packages), with the test that proves it; and the
 * refusals of the list of runs (PRC-13, UI-11), which must refuse what a single run refuses. Codes are the names
 * as built (`pending_approval`, not `approval_required`). The completeness test next to
 * `src/security` checks the codes against core and the titles against the files.
 */
export interface DenialPath {
  readonly id: string;
  readonly requirement:
    | 'MCP-3' | 'POL-1' | 'POL-2' | 'POL-3' | 'POL-4' | 'POL-5' | 'POL-6' | 'POL-7' | 'POL-8' | 'SEC-10'
    // Sections 5.13 to 5.16: processes, triggers, reports, extension packages.
    | 'PRC-3' | 'PRC-4' | 'PRC-6' | 'PRC-7' | 'PRC-8' | 'PRC-13' | 'UI-11' | 'TRG-2' | 'TRG-3' | 'RPT-2' | 'RPT-4' | 'RPT-5' | 'RPT-7' | 'EXT-1' | 'EXT-2' | 'EXT-3';
  readonly code: string;
  readonly surface: 'mcp' | 'page' | 'worker' | 'cli' | 'loader';
  readonly test: { readonly file: string; readonly title: string };
}

const DENIALS = 'apps/api/test/e2e/security-denials.e2e.test.ts';
const RATE = 'apps/api/test/e2e/rate-limits.e2e.test.ts';
const CLI = 'apps/api/src/cli-config.test.ts';

export const DENIAL_PATHS: readonly DenialPath[] = [
  { id: 'MCP-3/invalid_arguments', requirement: 'MCP-3', code: 'invalid_arguments', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 MCP-3 invalid_arguments are refused before policy' } },
  { id: 'POL-1/unknown_tool', requirement: 'POL-1', code: 'unknown_tool', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-1 unknown_tool: an ungranted tool is not listed and its call is refused as unknown' } },
  { id: 'POL-1/no_grant', requirement: 'POL-1', code: 'no_grant', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-1 no_grant: an existing ungranted tool is refused over MCP with default-deny' } },
  { id: 'POL-1/no_grant/cli', requirement: 'POL-1', code: 'no_grant', surface: 'cli', test: { file: CLI, title: 'CFG-3 POL-7 config explain exits 0 for allow, 1 for deny, 2 for usage' } },
  { id: 'POL-2/out_of_scope', requirement: 'POL-2', code: 'out_of_scope', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-2 out_of_scope' } },
  { id: 'POL-2/scope_argument_missing', requirement: 'POL-2', code: 'scope_argument_missing', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-2 scope_argument_missing' } },
  { id: 'POL-3/denied_field', requirement: 'POL-3', code: 'denied_field', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-3 denied_field' } },
  { id: 'POL-3/field_not_allowed', requirement: 'POL-3', code: 'field_not_allowed', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-3 field_not_allowed' } },
  { id: 'POL-4/limit_exceeded/calls_per_minute', requirement: 'POL-4', code: 'limit_exceeded/calls_per_minute', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-4 limit_exceeded/calls_per_minute' } },
  { id: 'POL-4/limit_exceeded/records_per_operation', requirement: 'POL-4', code: 'limit_exceeded/records_per_operation', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-4 limit_exceeded/records_per_operation' } },
  { id: 'POL-4/limit_exceeded/records_per_day', requirement: 'POL-4', code: 'limit_exceeded/records_per_day', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-4 limit_exceeded/records_per_day' } },
  { id: 'POL-4/limit_exceeded/concurrent_executions', requirement: 'POL-4', code: 'limit_exceeded/concurrent_executions', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-4 limit_exceeded/concurrent_executions' } },
  { id: 'POL-5/pending_approval', requirement: 'POL-5', code: 'pending_approval', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-5 pending_approval: a change-set above the threshold does not execute' } },
  { id: 'POL-5/not_approved', requirement: 'POL-5', code: 'not_approved', surface: 'page', test: { file: DENIALS, title: 'SEC-11 POL-5 not_approved: the page start route refuses without approval rows' } },
  { id: 'POL-5/approval_unroutable', requirement: 'POL-5', code: 'approval_unroutable', surface: 'mcp', test: { file: 'apps/api/src/mcp/submit-tool.test.ts', title: 'POL-5 a role with required approval but no steps in the snapshot answers approval_unroutable and stays prepared' } },
  { id: 'POL-6/policy_denied/submit', requirement: 'POL-6', code: 'policy_denied', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-6 a role removed after preparation is refused at submit' } },
  { id: 'POL-6/policy_denied/worker', requirement: 'POL-6', code: 'policy_denied', surface: 'worker', test: { file: 'apps/worker/test/integration/guard.int.test.ts', title: 'POL-6 the production guard denies when the stored groups no longer grant the operation and audits the decision' } },
  { id: 'POL-7/dry_deny', requirement: 'POL-7', code: 'dry_deny', surface: 'cli', test: { file: CLI, title: 'CFG-3 POL-7 config explain writes no audit row and no revision' } },
  { id: 'POL-8/audit', requirement: 'POL-8', code: 'audit', surface: 'mcp', test: { file: DENIALS, title: 'SEC-11 POL-8 an MCP denial ($reason) writes exactly one policy.decision row naming its rule' } },
  { id: 'SEC-10/rate_limited/user', requirement: 'SEC-10', code: 'rate_limited/user', surface: 'mcp', test: { file: RATE, title: 'SEC-10 SEC-11 the fourth request of a user in a minute gets 429 with Retry-After and the JSON-RPC error' } },
  { id: 'SEC-10/rate_limited/service_account', requirement: 'SEC-10', code: 'rate_limited/service_account', surface: 'mcp', test: { file: RATE, title: 'SEC-10 SEC-11 a service account uses its override' } },
  { id: 'SEC-10/rate_limited/anonymous', requirement: 'SEC-10', code: 'rate_limited/anonymous', surface: 'mcp', test: { file: RATE, title: 'SEC-10 SEC-1 anonymous requests over the limit get 429 and write no auth.rejected row' } },
  { id: 'SEC-10/rate_limit_unavailable', requirement: 'SEC-10', code: 'rate_limit_unavailable', surface: 'mcp', test: { file: 'apps/api/src/http/rate-limiter.test.ts', title: 'SEC-10 fails closed when the counter throws' } },
  // Sections 5.13 to 5.16. A stop code is tested where the step logic decides it; what a caller is answered, end to end.
  { id: 'PRC-7/step_not_completed', requirement: 'PRC-7', code: 'step_not_completed', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-8 a step is not prepared after an earlier step of the run was rolled back: the run stops step_not_completed' } },
  { id: 'PRC-4/policy_denied', requirement: 'PRC-4', code: 'policy_denied', surface: 'worker', test: { file: 'apps/worker/test/integration/process.int.test.ts', title: 'PRC-4 PRC-7 a starter without the grant stops the run policy_denied at the first step' } },
  { id: 'PRC-7/invalid_arguments', requirement: 'PRC-7', code: 'invalid_arguments', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-7 an argument that cannot be resolved stops the run invalid_arguments' } },
  { id: 'PRC-7/requirement_failed', requirement: 'PRC-7', code: 'requirement_failed', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-7 a failed requirement stops the run requirement_failed with its code, before any call' } },
  { id: 'PRC-7/read_truncated', requirement: 'PRC-7', code: 'read_truncated', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-5 PRC-7 a page the upstream cut short stops the run read_truncated' } },
  { id: 'PRC-7/read_failed', requirement: 'PRC-7', code: 'read_failed', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-5 PRC-7 a read that fails stops the run read_failed with the fixed code only' } },
  { id: 'PRC-4/operation_missing', requirement: 'PRC-4', code: 'operation_missing', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-4 a step is evaluated against the current configuration, the definition against the stored one: an operation that is gone stops the run operation_missing' } },
  { id: 'PRC-6/preparation_failed', requirement: 'PRC-6', code: 'preparation_failed', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-6 PRC-7 a change-set whose workflow cannot be started stops the run preparation_failed' } },
  { id: 'PRC-7/expired', requirement: 'PRC-7', code: 'expired', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-7 a run without progress for longer than process_runs.expire_after_hours stops expired' } },
  { id: 'PRC-7/wait_timeout', requirement: 'PRC-7', code: 'wait_timeout', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'PRC-12 PRC-7 a condition that does not hold by the timeout stops the run wait_timeout; the last wait is no longer than the deadline allows' } },
  { id: 'TRG-2/unconfirmed_write', requirement: 'TRG-2', code: 'unconfirmed_write', surface: 'worker', test: { file: 'packages/upstream/src/process/advance-step.test.ts', title: 'TRG-2 PRC-6 a triggered run whose write needs no approval stops unconfirmed_write: nobody is there to confirm, and nothing executes' } },
  { id: 'PRC-7/process_ended', requirement: 'PRC-7', code: 'process_ended', surface: 'mcp', test: { file: 'apps/api/test/e2e/processes.e2e.test.ts', title: 'PRC-7 SEC-11 a step of a cancelled run is not started, on approval, by the requester or from the page: process_ended, still cancellable' } },
  { id: 'PRC-7/process_ended/submit', requirement: 'PRC-7', code: 'process_ended', surface: 'mcp', test: { file: 'apps/api/test/e2e/processes.e2e.test.ts', title: 'PRC-7 SEC-11 a prepared step of a cancelled run is not submitted, over MCP or on the page: process_ended, no approver asked, and the page offers neither submit nor exclude' } },
  { id: 'PRC-7/process_ended/exclude', requirement: 'PRC-7', code: 'process_ended', surface: 'mcp', test: { file: 'apps/api/test/e2e/processes.e2e.test.ts', title: 'PRC-7 CS-5 SEC-11 a step of a cancelled run is not derived, over MCP or on the page: process_ended, and the run keeps its step' } },
  { id: 'PRC-8/process_blocked', requirement: 'PRC-8', code: 'process_blocked', surface: 'worker', test: { file: 'packages/testing/src/changeset-repository-contract.ts', title: 'PRC-8 a step does not start while an earlier step of its run is not completed: process_blocked, nothing written' } },
  { id: 'PRC-8/process_order', requirement: 'PRC-8', code: 'process_order', surface: 'page', test: { file: 'packages/core/src/changeset/rollback.test.ts', title: 'PRC-8 a step whose later step holds writes is not_rollbackable process_order' } },
  { id: 'PRC-3/unknown_process', requirement: 'PRC-3', code: 'unknown_process', surface: 'mcp', test: { file: 'packages/config/src/process-grant.test.ts', title: 'an unknown process is unknown_process' } },
  { id: 'PRC-3/no_grant', requirement: 'PRC-3', code: 'no_grant', surface: 'mcp', test: { file: 'apps/api/test/e2e/processes.e2e.test.ts', title: 'SEC-11 a caller whose roles do not list the process gets tool not found, audited no_grant' } },
  { id: 'PRC-3/operation_not_granted', requirement: 'PRC-3', code: 'operation_not_granted', surface: 'mcp', test: { file: 'packages/config/src/process-grant.test.ts', title: 'PRC-3 denies a role that grants the process but not one of its operations as operation_not_granted, naming each missing operation once' } },
  { id: 'TRG-3/unknown_trigger', requirement: 'TRG-3', code: 'unknown_trigger', surface: 'worker', test: { file: 'packages/upstream/src/process/fire-trigger.test.ts', title: 'TRG-3 a trigger the active configuration no longer has is refused unknown_trigger and starts nothing' } },
  { id: 'TRG-3/policy_denied', requirement: 'TRG-3', code: 'policy_denied', surface: 'worker', test: { file: 'packages/upstream/src/process/fire-trigger.test.ts', title: 'SEC-1 TRG-3 a service account whose role no longer lists the process is refused policy_denied, with the deny decision on record' } },
  { id: 'TRG-3/invalid_input', requirement: 'TRG-3', code: 'invalid_input', surface: 'worker', test: { file: 'packages/upstream/src/process/fire-trigger.test.ts', title: 'TRG-3 an input the process no longer accepts is refused invalid_input' } },
  { id: 'TRG-3/executor_unavailable', requirement: 'TRG-3', code: 'executor_unavailable', surface: 'worker', test: { file: 'packages/upstream/src/process/fire-trigger.test.ts', title: 'TRG-3 a run whose workflow cannot be started is stopped, and the firing is refused executor_unavailable' } },
  { id: 'RPT-5/policy_denied', requirement: 'RPT-5', code: 'policy_denied', surface: 'page', test: { file: 'apps/api/test/e2e/reports.e2e.test.ts', title: 'RPT-5 SEC-1 a denied source is 403 policy_denied with nothing partial; a role without the grant is denied before anything is read' } },
  { id: 'RPT-5/read_failed', requirement: 'RPT-5', code: 'read_failed', surface: 'page', test: { file: 'apps/api/test/e2e/reports.e2e.test.ts', title: 'RPT-5 SEC-3 a failed read is 502 read_failed with a code and none of the upstream text' } },
  { id: 'RPT-5/invalid_arguments', requirement: 'RPT-5', code: 'invalid_arguments', surface: 'mcp', test: { file: 'packages/upstream/src/report/run-report.test.ts', title: 'RPT-5 a view without an input that a where names is refused invalid_arguments before anything is read, not answered with zero' } },
  { id: 'RPT-5/rate_limited', requirement: 'RPT-5', code: 'rate_limited', surface: 'mcp', test: { file: 'packages/upstream/src/report/run-report.test.ts', title: 'RPT-5 POL-4 each source counts against calls_per_minute; over the limit the report is rate_limited and nothing is read' } },
  { id: 'RPT-5/unavailable', requirement: 'RPT-5', code: 'unavailable', surface: 'mcp', test: { file: 'packages/upstream/src/report/run-report.test.ts', title: 'RPT-5 a rate counter that is down fails the report as unavailable' } },
  // RPT-7: a report over the installation's own record.
  { id: 'RPT-7/not_listed', requirement: 'RPT-7', code: 'not_found', surface: 'page', test: { file: 'apps/api/test/e2e/reports-activity.e2e.test.ts', title: 'RPT-7 SEC-1 a viewer whose role lists the report but may not view the audit log gets what an unknown report gets, on every route' } },
  { id: 'RPT-7/not_a_tool', requirement: 'RPT-7', code: 'unknown_tool', surface: 'mcp', test: { file: 'apps/api/test/e2e/reports-activity.e2e.test.ts', title: 'RPT-6 RPT-7 MCP-2 the report is no tool: not listed and not callable, for the viewer of the audit log too' } },
  { id: 'RPT-7/audit_view_required', requirement: 'RPT-7', code: 'policy_denied/audit_view_required', surface: 'page', test: { file: 'packages/upstream/src/report/run-report-activity.test.ts', title: 'RPT-7 SEC-1 a viewer whose role lists the report but may not view the audit log is refused before anything is read or decided' } },
  { id: 'RPT-7/invalid_arguments', requirement: 'RPT-7', code: 'invalid_arguments', surface: 'page', test: { file: 'apps/api/test/e2e/reports-activity.e2e.test.ts', title: 'RPT-7 a window that is no window is 400 invalid_input for its source, and nothing is shown' } },
  { id: 'RPT-7/unavailable', requirement: 'RPT-7', code: 'unavailable', surface: 'page', test: { file: 'packages/upstream/src/report/run-report-activity.test.ts', title: 'RPT-7 AUD-1 a record that cannot be read answers unavailable, never numbers: no reader given, or one that throws' } },
  { id: 'RPT-2/unknown_report', requirement: 'RPT-2', code: 'unknown_report', surface: 'mcp', test: { file: 'packages/config/src/reports.test.ts', title: 'RPT-2 an unknown report is denied as unknown_report' } },
  { id: 'RPT-2/no_grant', requirement: 'RPT-2', code: 'no_grant', surface: 'mcp', test: { file: 'packages/config/src/reports.test.ts', title: 'RPT-2 SEC-1 a role that grants the operations but does not list the report is denied no_grant' } },
  { id: 'RPT-2/operation_not_granted', requirement: 'RPT-2', code: 'operation_not_granted', surface: 'mcp', test: { file: 'packages/config/src/reports.test.ts', title: 'RPT-2 SEC-1 a role that lists the report without a grant for a source operation is denied operation_not_granted, and the operation is named' } },
  { id: 'EXT-1/preset_sdk_incompatible', requirement: 'EXT-1', code: 'preset_sdk_incompatible', surface: 'loader', test: { file: 'packages/config/src/presets.test.ts', title: 'CONN-8 NFR-18 a preset whose sdk range the platform does not satisfy is refused with preset_sdk_incompatible' } },
  { id: 'EXT-2/preset_integrity_mismatch', requirement: 'EXT-2', code: 'preset_integrity_mismatch', surface: 'loader', test: { file: 'apps/api/test/e2e/example-config.e2e.test.ts', title: 'EXT-2 one changed byte in the installed package is refused with preset_integrity_mismatch' } },
  { id: 'EXT-2/preset_integrity_required', requirement: 'EXT-2', code: 'preset_integrity_required', surface: 'loader', test: { file: 'packages/config/src/load.test.ts', title: 'EXT-2 EXT-3 with the key set an entry without integrity is refused preset_integrity_required; a pinned one loads' } },
  // The list of runs: it holds what the single run would show, and refuses a query it cannot check.
  { id: 'PRC-13/unknown_tool', requirement: 'PRC-13', code: 'unknown_tool', surface: 'mcp', test: { file: 'apps/api/test/e2e/processes.e2e.test.ts', title: 'PRC-13 list_process_runs gives a caller the runs get_process_run would show them, with the address of each page' } },
  { id: 'PRC-13/invalid_arguments', requirement: 'PRC-13', code: 'invalid_arguments', surface: 'mcp', test: { file: 'apps/api/test/e2e/processes.e2e.test.ts', title: 'PRC-13 list_process_runs gives a caller the runs get_process_run would show them, with the address of each page' } },
  { id: 'UI-11/bad_query', requirement: 'UI-11', code: 'bad_query', surface: 'page', test: { file: 'apps/api/test/e2e/processes.e2e.test.ts', title: 'SEC-11 UI-11 a malformed filter, limit or cursor, and a parameter the list does not have, are a 400; no session is a 401' } },
  { id: 'UI-11/not_found', requirement: 'UI-11', code: 'not_found', surface: 'page', test: { file: 'apps/api/test/e2e/processes.e2e.test.ts', title: 'UI-11 SEC-1 a run is in the list of a session exactly when its own page answers that session' } },
];
