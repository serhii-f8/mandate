// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Who may see a report (RPT-2): a role of the caller that lists the report and grants every
 * operation its sources read. The full decision on each source, with scope and fields on its real
 * arguments, is made when the report runs (RPT-5); either missing denies.
 */
import { rolesOf, type Caller } from '@mandate/core';
import type { LoadedConfiguration } from './load.js';

export type ReportViewCheck =
  /** `rule` is what the decision row of the view carries. */
  | { readonly effect: 'allow'; readonly role: string; readonly rule: string }
  | { readonly effect: 'deny'; readonly reason: 'unknown_report' | 'no_grant' }
  /** The first role that lists the report, and the operations of its sources that role does not grant. */
  | { readonly effect: 'deny'; readonly reason: 'operation_not_granted'; readonly role: string; readonly missing: readonly string[] };

export function reportViewCheck(
  configuration: Pick<LoadedConfiguration, 'reports' | 'reportGrants' | 'policy'>,
  caller: Pick<Caller, 'subject' | 'groups'>,
  reportId: string,
): ReportViewCheck {
  const definition = configuration.reports.get(reportId);
  if (definition === undefined) return { effect: 'deny', reason: 'unknown_report' };
  const calls = [...new Set(definition.sources.flatMap((source) => ('call' in source ? [source.call] : [])))];
  let lacking: { readonly role: string; readonly missing: readonly string[] } | undefined;
  for (const role of rolesOf(caller, configuration.policy)) {
    if (configuration.reportGrants.get(role)?.has(reportId) !== true) continue;
    const granted = new Set(configuration.policy.roles.find((r) => r.id === role)?.grants.map((grant) => grant.operation));
    const missing = calls.filter((operation) => !granted.has(operation));
    if (missing.length === 0) return { effect: 'allow', role, rule: `role:${role}/report:${reportId}` };
    lacking ??= { role, missing };
  }
  return lacking === undefined ? { effect: 'deny', reason: 'no_grant' } : { effect: 'deny', reason: 'operation_not_granted', ...lacking };
}
