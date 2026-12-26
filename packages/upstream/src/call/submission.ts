// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What submitting a prepared change-set needs (POL-5, POL-4), the same when its requester
 * submits it and when a process step does (ADR 0079): the allowing rule decides approval
 * (ADR 0066), its role decides limits (ADR 0027).
 */
import { approvalRuleFor, executionLimits, type LoadedConfiguration } from '@mandate/config';
import { allowingRole, approvalRequirement, isOpaque, type ApprovalPlan, type ChangeSetRecord, type ExecutionLimits, type PolicyDecision } from '@mandate/core';

export type SubmissionPlan =
  /** No role allowed the call, or approval is required and nobody can give it. */
  | { readonly kind: 'unroutable' }
  | { readonly kind: 'approval'; readonly role: string; readonly plan: ApprovalPlan }
  | { readonly kind: 'direct'; readonly role: string; readonly limits?: ExecutionLimits };

export function submissionPlan(configuration: LoadedConfiguration, decision: PolicyDecision, record: Pick<ChangeSetRecord, 'operation' | 'args' | 'stats'>): SubmissionPlan {
  const role = allowingRole(decision.rule);
  // An operation the engine allowed is in the configuration; the strictest risk and opaque stand in otherwise.
  const operation = configuration.policy.operations.find((op) => op.id === record.operation);
  // The allowing grant's rule, or the role's, then the field rule of a touched field (POL-5).
  const rule = approvalRuleFor(configuration, decision.rule, operation, record.args);
  const risk = operation?.risk ?? 'destructive';
  const opaque = operation === undefined ? true : isOpaque(operation);
  const requirement = approvalRequirement({ risk, opaque, ...(rule === undefined ? {} : { rule }), included: record.stats.included });
  if (role === undefined || (requirement.required && requirement.unroutable === true)) return { kind: 'unroutable' };
  if (requirement.required) {
    const { required: _required, unroutable: _unroutable, ...plan } = requirement; // eslint-disable-line @typescript-eslint/no-unused-vars -- not part of the plan
    return { kind: 'approval', role, plan };
  }
  const limits = executionLimits(configuration, role);
  return { kind: 'direct', role, ...(limits === undefined ? {} : { limits }) };
}
