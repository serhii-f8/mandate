// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Who may start a process (PRC-3): a role of the caller that lists the process and grants every
 * operation its steps call, so a run does not start that can only be denied later. The full
 * decision on each step, with scope and fields on its real arguments, is made when the step is
 * reached (PRC-4); either missing denies.
 */
import { rolesOf, type Caller } from '@mandate/core';
import type { LoadedConfiguration } from './load.js';

export type ProcessStartCheck =
  /** `rule` is what the decision row of the start carries. */
  | { readonly effect: 'allow'; readonly role: string; readonly rule: string }
  | { readonly effect: 'deny'; readonly reason: 'unknown_process' | 'no_grant' }
  /** The first role that lists the process, and the operations of its steps that role does not grant. */
  | { readonly effect: 'deny'; readonly reason: 'operation_not_granted'; readonly role: string; readonly missing: readonly string[] };

export function processStartCheck(
  configuration: Pick<LoadedConfiguration, 'processes' | 'processGrants' | 'policy'>,
  caller: Pick<Caller, 'subject' | 'groups'>,
  processId: string,
): ProcessStartCheck {
  const definition = configuration.processes.get(processId);
  if (definition === undefined) return { effect: 'deny', reason: 'unknown_process' };
  // A `wait` step calls nothing (PRC-11); a `wait_until` step reads through its operation like any step (PRC-12).
  const calls = [...new Set(definition.steps.flatMap((step) => (step.call === undefined ? [] : [step.call])))];
  let lacking: { readonly role: string; readonly missing: readonly string[] } | undefined;
  for (const role of rolesOf(caller, configuration.policy)) {
    if (configuration.processGrants.get(role)?.has(processId) !== true) continue;
    const granted = new Set(configuration.policy.roles.find((r) => r.id === role)?.grants.map((grant) => grant.operation));
    const missing = calls.filter((operation) => !granted.has(operation));
    if (missing.length === 0) return { effect: 'allow', role, rule: `role:${role}/process:${processId}` };
    lacking ??= { role, missing };
  }
  return lacking === undefined ? { effect: 'deny', reason: 'no_grant' } : { effect: 'deny', reason: 'operation_not_granted', ...lacking };
}
