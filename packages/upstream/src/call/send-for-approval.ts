// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Asks for approval of a prepared change-set (APR-1, POL-5): one transaction to
 * `pending_approval` with its two audit events and the notifications of the first step. The same
 * for `submit_for_approval`, the change-set page (api) and a process step with `submit: auto`
 * (worker) (ADR 0079). The caller has re-checked policy and computed the plan (`submissionPlan`).
 */
import type { LoadedConfiguration } from '@mandate/config';
import {
  approvalRequestedEvent,
  approvalRequestNotifications,
  changesetTransitionEvent,
  type ApprovalPlan,
  type Caller,
  type ChangeSetRecord,
  type ChangeSetRepository,
  type Submission,
} from '@mandate/core';

export interface SendForApprovalDeps {
  readonly repository: Pick<ChangeSetRepository, 'submitForApproval'>;
  readonly newId: () => string;
}

export interface SendForApprovalInput {
  /** Who is notified for a role (NTF-1), from the configuration the plan was computed with. */
  readonly notify: LoadedConfiguration['notify'];
  readonly caller: Pick<Caller, 'subject' | 'clientId'>;
  readonly correlationId: string;
  readonly record: ChangeSetRecord;
  /** The hash the submitter stands for (SEC-9); the transaction refuses another. */
  readonly hash: string;
  readonly submission: Submission;
  readonly plan: ApprovalPlan;
}

export type SendForApprovalOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: 'not_found' | 'hash_mismatch' | 'not_prepared' | 'expired' | 'process_ended' };

export async function sendForApproval(deps: SendForApprovalDeps, input: SendForApprovalInput): Promise<SendForApprovalOutcome> {
  const { caller, correlationId, record, plan } = input;
  const first = plan.steps[0];
  // A required plan always has steps; the unroutable case is answered by `submissionPlan`.
  if (first === undefined) throw new Error('approval plan has no steps');
  const clientId = caller.clientId === undefined ? {} : { clientId: caller.clientId };
  const round = record.approvalRound + 1;
  const outcome = await deps.repository.submitForApproval({
    changesetId: record.id,
    expectedHash: input.hash,
    submission: input.submission,
    plan,
    audit: {
      transition: changesetTransitionEvent({ id: deps.newId(), actor: caller.subject, ...clientId, changeset: record, from: 'prepared', to: 'pending_approval', correlationId }),
      requested: approvalRequestedEvent({ id: deps.newId(), actor: caller.subject, ...clientId, changeset: record, round, step: 1, role: first, correlationId }),
    },
    // NTF-1: the step-1 role is asked to decide, not the requester's role.
    notifications: approvalRequestNotifications(input.notify, { role: first, round, step: 1 }),
  });
  return outcome.ok ? { ok: true } : { ok: false, reason: outcome.reason };
}
