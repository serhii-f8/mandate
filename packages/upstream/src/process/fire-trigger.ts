// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * One firing of a schedule trigger (TRG-3): under the active configuration, as the trigger's
 * service account, through the same start check and the same run start as a call of the process
 * tool (PRC-3, PRC-7). A firing while the trigger's previous run is still running is skipped.
 * Every firing leaves one `trigger.*` row; none carries the input (SEC-3). A firing that was
 * skipped, or refused by policy or for its input, also tells the channels of the service account,
 * once per trigger, reason and UTC day (TRG-2, NTF-1).
 */
import { processStartCheck, type LoadedConfiguration } from '@mandate/config';
import { policyDecisionAuditEvent, rolesOf, runResultTargets, serviceSubject, TriggerRunExistsError, type AuditLog, type Caller, type PolicyDecision, type ProcessRunRepository, type TriggerNoticeReason, type TriggerNotificationOutbox } from '@mandate/core';
import { startRun, type StartRunDeps } from './start-run.js';

export type FireOutcome =
  | { readonly kind: 'fired'; readonly runId: string }
  | { readonly kind: 'skipped'; readonly reason: 'previous_run_running' }
  | { readonly kind: 'refused'; readonly reason: 'unknown_trigger' | 'policy_denied' | 'invalid_input' | 'executor_unavailable' };

export interface FireTriggerDeps extends Omit<StartRunDeps, 'runs' | 'links'> {
  readonly links: StartRunDeps['links'] & {
    /** Starts the workflow of a run that has none; one that was started is left alone. */
    ensureProcessStarted?(runId: string): Promise<void>;
  };
  readonly runs: Pick<ProcessRunRepository, 'create' | 'end' | 'runningOfTrigger'>;
  /** The current configuration (it changes on a reload). */
  readonly configuration: () => LoadedConfiguration;
  readonly audit: AuditLog;
  /** NTF-1: where the notice of a firing that became no run is queued; absent, nobody is told. */
  readonly notices?: Pick<TriggerNotificationOutbox, 'queue'>;
  /** Called when a notice could not be queued; log the class only. */
  readonly onNoticeFailure?: (triggerId: string, error: unknown) => void;
}

/** The shape of an ID of the configuration; anything else names no trigger and is not written down. */
const TRIGGER_ID = /^[a-z][a-z0-9_-]{0,62}$/;

export async function fireTrigger(deps: FireTriggerDeps, triggerId: string): Promise<FireOutcome> {
  const configuration = deps.configuration();
  const correlationId = deps.newId();
  const trigger = TRIGGER_ID.test(triggerId) ? configuration.triggers.get(triggerId) : undefined;
  const definition = trigger === undefined ? undefined : configuration.processes.get(trigger.processId);

  const row = (action: 'trigger.fired' | 'trigger.skipped' | 'trigger.refused', actor: Pick<Caller, 'subject' | 'clientId'> | undefined, details: Readonly<Record<string, string | number>>) =>
    deps.audit.append({
      id: deps.newId(),
      actor: actor?.subject ?? 'system',
      ...(actor?.clientId === undefined ? {} : { clientId: actor.clientId }),
      action,
      subject: TRIGGER_ID.test(triggerId) ? triggerId : 'invalid',
      outcome: action === 'trigger.refused' ? 'denied' : 'ok',
      correlationId,
      details,
    });

  if (trigger === undefined || definition === undefined) {
    await row('trigger.refused', undefined, { reason: 'unknown_trigger' });
    return { kind: 'refused', reason: 'unknown_trigger' };
  }
  const caller: Caller = { subject: serviceSubject(trigger.as), groups: [], clientId: trigger.as };
  const process = definition.id;

  /**
   * The audit row of a firing that became no run, then its notice: the row is the record and does
   * not wait for the queue, and a queue that fails does not fail the firing (NTF-3). `notified` is
   * the number of channels such a firing is told to, as in `process.ended`; each of them hears of
   * it once a day, which the outbox sees to.
   */
  const notStarted = async (action: 'trigger.skipped' | 'trigger.refused', reason: TriggerNoticeReason): Promise<void> => {
    const { notices } = deps;
    const targets = notices === undefined ? [] : runResultTargets(configuration, { starter: caller, processId: process });
    await row(action, caller, { process, reason, notified: targets.length });
    if (notices === undefined || targets.length === 0) return;
    try {
      await notices.queue({ triggerId: trigger.id, processId: process, reason, now: deps.now(), targets, newId: deps.newId });
    } catch (error) {
      deps.onNoticeFailure?.(trigger.id, error);
    }
  };
  const skipped = async (): Promise<FireOutcome> => {
    await notStarted('trigger.skipped', 'previous_run_running');
    return { kind: 'skipped', reason: 'previous_run_running' };
  };
  const running = await deps.runs.runningOfTrigger(trigger.id);
  if (running !== undefined) {
    // A run whose creation was not followed by the start of its workflow (a crash in between) would
    // block its trigger until it expires: its workflow is started now if it has none.
    await deps.links.ensureProcessStarted?.(running);
    return skipped();
  }

  // PRC-3, POL-8: the decision is on record before anything starts; an audit that fails throws (SEC-1).
  const roles = rolesOf(caller, configuration.policy);
  const check = processStartCheck(configuration, caller, process);
  const decision: PolicyDecision =
    check.effect === 'allow'
      ? { effect: 'allow', rule: check.rule, roles }
      : { effect: 'deny', rule: check.reason === 'operation_not_granted' ? `role:${check.role}/process:${process}` : 'default-deny', reason: 'no_grant', roles };
  await deps.audit.append(policyDecisionAuditEvent({ id: deps.newId(), caller, tool: process, decision, correlationId }));
  if (decision.effect === 'deny') {
    await notStarted('trigger.refused', 'policy_denied');
    return { kind: 'refused', reason: 'policy_denied' };
  }

  // The loader checked the input; a schema the process changed since is caught here.
  if (configuration.processValidators.get(process)?.(trigger.input).ok !== true) {
    await notStarted('trigger.refused', 'invalid_input');
    return { kind: 'refused', reason: 'invalid_input' };
  }

  let started: Awaited<ReturnType<typeof startRun>>;
  try {
    started = await startRun(deps, {
      definition,
      caller,
      correlationId,
      input: trigger.input,
      configHash: configuration.hash,
      trigger: trigger.id,
      // NTF-1: nobody waits for the answer of a firing, so a start that fails is told like any other end.
      notifyTargets: (run) => runResultTargets(configuration, run),
    });
  } catch (error) {
    // Another firing created the trigger's run between the look above and this creation.
    if (error instanceof TriggerRunExistsError) return skipped();
    throw error;
  }
  if (!started.ok) {
    await row('trigger.refused', caller, { process, reason: 'executor_unavailable', run_id: started.runId });
    return { kind: 'refused', reason: 'executor_unavailable' };
  }
  await row('trigger.fired', caller, { process, run_id: started.run.id });
  return { kind: 'fired', runId: started.run.id };
}
