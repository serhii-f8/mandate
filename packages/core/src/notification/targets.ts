// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { ChangeSetNotificationKind, NewNotification, RunNotificationKind } from '../approval/model.js';
import type { PolicyConfiguration } from '../policy-model.js';
import type { ProcessRun, RunStatus } from '../process/run.js';
import { rolesOf } from '../roles.js';

export type RoleNotifyTargets = ReadonlyMap<
  string,
  { readonly approvalRequests: readonly string[]; readonly results: readonly string[] }
>;

function rows(kind: ChangeSetNotificationKind, targets: readonly string[], round: number, step: number): NewNotification[] {
  return [...new Set(targets)].map((target) => ({ kind, round, step, target }));
}

/** NTF-1: the targets of the role whose approval step became current, deduplicated in order. */
export function approvalRequestNotifications(
  notify: RoleNotifyTargets,
  at: { role: string; round: number; step: number },
): readonly NewNotification[] {
  return rows('approval_requested', notify.get(at.role)?.approvalRequests ?? [], at.round, at.step);
}

/** NTF-1: the result targets of the requesting role; none when the role is unknown. */
export function resultNotifications(
  notify: RoleNotifyTargets,
  at: { kind: 'approval_decided' | 'execution_finished' | 'rollback_result'; role: string | undefined; round: number; step: number },
): readonly NewNotification[] {
  if (at.role === undefined) return [];
  return rows(at.kind, notify.get(at.role)?.results ?? [], at.round, at.step);
}

/** NTF-1: what the notification of an ended run says. A cancelled run is told as a stopped one. */
export function runNotificationKind(status: Exclude<RunStatus, 'running'>): RunNotificationKind {
  return status === 'completed' ? 'run_completed' : 'run_stopped';
}

/**
 * NTF-1: who is told that a run ended: the `results` channels of those roles of the run's starter
 * that list the process, under the configuration given (the one active when the run ends), each
 * channel once, in the order of the roles and of their channels. A run a trigger started has a
 * service account as its starter, whose one role is where the operator puts the channel. A
 * starter whose roles no longer list the process tells nobody.
 */
export function runResultTargets(
  configuration: {
    readonly policy: Pick<PolicyConfiguration, 'roleMapping' | 'serviceAccounts'>;
    readonly processGrants: ReadonlyMap<string, ReadonlySet<string>>;
    readonly notify: RoleNotifyTargets;
  },
  run: Pick<ProcessRun, 'starter' | 'processId'>,
): readonly string[] {
  const listing = rolesOf(run.starter, configuration.policy).filter((role) => configuration.processGrants.get(role)?.has(run.processId) === true);
  return [...new Set(listing.flatMap((role) => configuration.notify.get(role)?.results ?? []))];
}
