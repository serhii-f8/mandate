// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The authorization of one operation call, the same for a tool call (api) and a process step
 * (worker) (ADR 0079). Order: argument validation (MCP-3) → policy decision (POL-1..3) →
 * `calls_per_minute`, whose refusal replaces the allow (POL-4) → exactly one `policy.decision`
 * row (POL-8). Nothing runs here; the caller runs the operation only on `allowed` (SEC-1).
 */
import { createSchemaCompiler, type ArgumentValidator, type LoadedConfiguration, type PinEvaluation } from '@mandate/config';
import { allowingRole, toolCallAuditEvent, type AuditLog, type Caller, type OperationDefinition, type PolicyDecision, type RateCounter } from '@mandate/core';
import type { UpstreamToolView } from '../pin-monitor.js';
import { recordDecision } from './decision.js';
import { usablePin } from './pins.js';
import { minuteWindow } from './rate-window.js';
import type { Snapshot } from './snapshot.js';

export interface CallAuthorizationDeps {
  readonly audit: AuditLog;
  /** Counts calls per (user, role) and UTC minute (POL-4, NFR-3: shared across instances). */
  readonly rateCounter: RateCounter;
  readonly newId: () => string;
  /** Wall-clock time, for the rate-limit window only. */
  readonly wallClock: () => Date;
  /** Pin states of MCP-backed operations (CONN-4); without it they are always refused. */
  readonly upstreamTools?: UpstreamToolView;
}

export interface OperationCall {
  readonly caller: Caller;
  readonly correlationId: string;
  readonly snapshot: Snapshot;
  readonly operation: OperationDefinition;
  /** The name audited as `tool`: the MCP tool name, or the tool name of a process step's operation. */
  readonly tool: string;
  readonly rawArgs: unknown;
  readonly declaredClientName?: string;
}

export type CallAuthorization =
  | {
      readonly kind: 'allowed';
      readonly args: Readonly<Record<string, unknown>>;
      readonly decision: PolicyDecision;
      /** The pin evaluation a derived schema was chosen from; the run is refused unless it is `ok` (R8). */
      readonly derivedFrom?: PinEvaluation;
    }
  | { readonly kind: 'invalid_arguments'; readonly message: string }
  | { readonly kind: 'denied'; readonly decision: PolicyDecision }
  | { readonly kind: 'rate_limit_unavailable' }
  | { readonly kind: 'audit_unavailable' };

/** Only checks that the arguments are an object: what a not-`ok` MCP-backed call is validated with, so policy decides and the call is refused after it (R8). */
const validateObjectOnly: ArgumentValidator = createSchemaCompiler()({ type: 'object' });

/** The validator of a call and, for a schema derived from a pinned tool, the pin evaluation it was chosen from. */
interface ChosenValidator {
  readonly validate: ArgumentValidator | undefined;
  readonly derivedFrom?: PinEvaluation;
}

/**
 * The argument validator of an operation (MCP-3). For an MCP-backed one the pin is refreshed
 * first, so the router's check after policy is fresh (R8): a derived schema comes from the
 * pinned tool when it is `ok`; an explicit `input_schema` is the configured validator. A derived
 * choice carries its evaluation, so a call checked only as an object is refused even when the
 * pin is `ok` again by the time the router looks (fail closed on one evaluation).
 */
async function operationValidator(deps: Pick<CallAuthorizationDeps, 'upstreamTools'>, configuration: LoadedConfiguration, op: OperationDefinition): Promise<ChosenValidator> {
  const binding = configuration.bindings.get(op.id);
  if (binding?.kind !== 'mcp') return { validate: configuration.validators.get(op.id) };
  const view = usablePin(binding, await deps.upstreamTools?.current(configuration, op.id));
  if (!binding.schemaFromTool) return { validate: configuration.validators.get(op.id) };
  // usablePin makes an `ok` view without a validator `schema_invalid`, which is refused.
  return { validate: view.state === 'ok' && view.validator !== undefined ? view.validator : validateObjectOnly, derivedFrom: view };
}

export async function authorizeOperationCall(deps: CallAuthorizationDeps, call: OperationCall): Promise<CallAuthorization> {
  const { caller, correlationId, operation, tool } = call;
  const { configuration, engine } = call.snapshot;

  // 1. Arguments (MCP-3), before any policy or upstream call.
  const args = call.rawArgs ?? {};
  const chosen = await operationValidator(deps, configuration, operation);
  const check = chosen.validate?.(args);
  if (check?.ok !== true) {
    // Nothing ran, so an audit failure does not change the answer.
    await deps.audit
      .append(
        toolCallAuditEvent({
          id: deps.newId(),
          caller,
          tool,
          outcome: 'error',
          correlationId,
          durationMs: 0,
          errorCode: 'invalid_arguments',
          // MCP-9: operation rows record the operation ID behind the called tool name.
          details: { operation: operation.id },
          ...(call.declaredClientName === undefined ? {} : { declaredClientName: call.declaredClientName }),
        }),
      )
      .catch(() => undefined);
    return { kind: 'invalid_arguments', message: check === undefined ? 'no input schema' : check.message };
  }
  // The schema root is `type: object`, so validated arguments are an object.
  const validArgs = args as Readonly<Record<string, unknown>>;

  // 2. Decision (POL-1..3), audited before anything runs (POL-8).
  let decision: PolicyDecision = engine.evaluate({ caller, operationId: operation.id, args: validArgs });
  const ids = { operation: operation.id };
  // POL-4: calls_per_minute per (user, role). Over the limit the deny replaces the allow, so the
  // call still writes exactly one policy.decision row (POL-8).
  if (decision.effect === 'allow') {
    const role = allowingRole(decision.rule);
    const limit = role === undefined ? undefined : configuration.limits.get(role)?.calls_per_minute;
    if (role !== undefined && limit !== undefined) {
      try {
        const count = await deps.rateCounter.hit(`${caller.subject}|${role}`, minuteWindow(deps.wallClock()));
        if (count > limit) {
          decision = { effect: 'deny', rule: `role:${role}/limit:calls_per_minute`, reason: 'limit_exceeded', detail: 'calls_per_minute', roles: decision.roles };
        }
      } catch {
        // Fail closed; the error may name the caller, so nothing of it is kept (SEC-3). One
        // best-effort deny row keeps POL-8 (exactly one decision per call).
        await recordDecision(
          deps,
          call,
          tool,
          { effect: 'deny', rule: `role:${role}/limit:calls_per_minute`, reason: 'limit_exceeded', detail: 'calls_per_minute_unavailable', roles: decision.roles },
          ids,
        );
        return { kind: 'rate_limit_unavailable' };
      }
    }
  }
  const recorded = await recordDecision(deps, call, tool, decision, ids);
  if (decision.effect === 'deny') return { kind: 'denied', decision };
  if (!recorded) return { kind: 'audit_unavailable' };
  return { kind: 'allowed', args: validArgs, decision, ...(chosen.derivedFrom === undefined ? {} : { derivedFrom: chosen.derivedFrom }) };
}
