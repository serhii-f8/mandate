// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `tools/list` and `tools/call` as `api` owns them (ADR 0016): every request,
 * including the ones rejected before anything runs, passes through code that
 * audits it. Order of a call: lookup in the caller's own list (MCP-2) →
 * argument validation (MCP-3) → policy decision, audited (POL-8) → run (SEC-1).
 */
import { ProtocolError, ProtocolErrorCode, type CallToolResult, type Tool } from '@modelcontextprotocol/server';
import { processStartCheck, reportViewCheck, type ArgumentCheck, type LoadedConfiguration, type PinEvaluation } from '@mandate/config';
import { authorizeOperationCall, snapshotOf, type RunReportInput, type RunReportOutcome, type Snapshot, type UpstreamToolView } from '@mandate/upstream';
import {
  rolesOf,
  servedTitle,
  toolCallAuditEvent,
  type AuditLog,
  type Caller,
  type DenyReason,
  type OperationDefinition,
  type OperationInvoker,
  type PolicyDecision,
  type ProcessDefinition,
  type ReportDefinition,
  type RateCounter,
} from '@mandate/core';
import { minuteWindow } from '../http/rate-window.js';
import { preparesChangeSet } from '../changesets/changeset-invoker.js';
import { withPageLink } from '../changesets/links.js';
import { pinRefusal, usablePin } from '../upstream/pin-refusal.js';
import { toCallToolResult } from '../changesets/results.js';
import { createTaskResult, isTaskAnswer, type ToolAnswer } from './tasks/task-result.js';
import { auditedRun, auditUnavailable } from './audited-tool.js';
import { NO_TELEMETRY, UNKNOWN_TOOL, type PipelineTelemetry, type ToolCallOutcome } from './pipeline-telemetry.js';
import { deniedResult, recordDecision } from './policy-answers.js';
import { listedProcesses, processTool, runAnswer, startFailedAnswer } from './process-tools.js';
import { completeRefusal, refusal } from './refusals.js';
import { listedReports, reportAnswer, reportFailedAnswer, reportTool } from './report-tools.js';
import type { ProcessRuns } from '../processes/process-runs.js';
import type { BuiltinTool } from './tool-catalog.js';
import { operationHints } from './tool-hints.js';
import type { WidgetCatalog } from './widget-bundles.js';

export interface PipelineDeps {
  readonly snapshot: () => Snapshot;
  readonly builtins: readonly BuiltinTool[];
  /**
   * The invoker for one call, bound to the configuration snapshot its lookup, validation
   * and policy decision used, so a reload in flight cannot change what runs (SEC-1).
   */
  readonly invokerFor: (configuration: LoadedConfiguration, correlationId: string) => OperationInvoker;
  readonly audit: AuditLog;
  readonly newId: () => string;
  /** Monotonic milliseconds. */
  readonly now: () => number;
  /** Counts calls per (user, role) and UTC minute (POL-4, NFR-3: shared across instances). */
  readonly rateCounter: RateCounter;
  /** Wall-clock time, for the rate-limit window only. */
  readonly wallClock: () => Date;
  /** The widget bundles served as UI resources and linked from tools (MCP-5, MCP-6). */
  readonly widgets: WidgetCatalog;
  /** `MANDATE_PUBLIC_URL`, the base of the change-set page links (MCP-6). */
  readonly publicUrl: URL;
  /** Spans and counters of tool calls (NFR-11, NFR-12); default `NO_TELEMETRY`. */
  readonly telemetry?: PipelineTelemetry;
  /** Pin states of MCP-backed operations (CONN-4); without it they are never listed and always refused. */
  readonly upstreamTools?: UpstreamToolView;
  /** Starts process runs (PRC-7); without it no process is listed or callable. */
  readonly processes?: Pick<ProcessRuns, 'start'>;
  /** Computes reports (RPT-5); without it no report is listed or callable. */
  readonly reports?: { run(input: RunReportInput): Promise<RunReportOutcome> };
}

export { minuteWindow, snapshotOf, type Snapshot };

const rateLimitUnavailable = (correlationId: string): CallToolResult =>
  refusal('rate_limit_unavailable', 'Rate limit check unavailable; the call was not completed.', 'tell_operator', { correlationId });

export interface PipelineRequest {
  readonly caller: Caller;
  readonly correlationId: string;
  readonly declaredClientName?: string;
  readonly snapshot: Snapshot;
  /** The request declared the Tasks extension (MCP-7, MCP-1). */
  readonly tasks: boolean;
}

/** Operations that prepare a change-set (opaque ones included) link the change-set widget (MCP-5). */
export function linksChangeset(op: OperationDefinition): boolean {
  return preparesChangeSet(op);
}

/** `_meta` with the MCP Apps linkage: the nested form and the flat legacy key (MCP-5). */
export function uiMeta(existing: Readonly<Record<string, unknown>> | undefined, resourceUri: string): Record<string, unknown> {
  return { ...existing, ui: { ...(existing?.ui as object | undefined), resourceUri }, 'ui/resourceUri': resourceUri };
}

/**
 * Operations are published under their tool name (MCP-9); policy and audit use the operation ID.
 * The description is always the configured one (SEC-6); `inputSchema` replaces the operation's
 * own when the schema is derived from a pinned upstream tool.
 */
function operationTool(op: OperationDefinition, widgets: WidgetCatalog, inputSchema: Readonly<Record<string, unknown>> = op.inputSchema): Tool {
  const uri = linksChangeset(op) ? widgets.uriFor('changeset') : undefined;
  return {
    name: op.toolName,
    title: servedTitle(op.title, op.id),
    description: op.description,
    inputSchema: inputSchema as Tool['inputSchema'],
    annotations: { ...operationHints(op) },
    ...(uri === undefined ? {} : { _meta: uiMeta(undefined, uri) }),
  };
}

function builtinTool(tool: BuiltinTool, widgets: WidgetCatalog): Tool {
  const uri = tool.widget === undefined ? undefined : widgets.uriFor(tool.widget);
  const meta = uri === undefined ? tool.meta : uiMeta(tool.meta, uri);
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema as Tool['inputSchema'],
    annotations: { ...tool.hints },
    ...(meta === undefined ? {} : { _meta: { ...meta } }),
  };
}

/** The built-ins this caller sees under this configuration (MCP-2). */
function visibleBuiltins(builtins: readonly BuiltinTool[], caller: Caller, configuration: LoadedConfiguration): BuiltinTool[] {
  return builtins.filter((t) => t.visibleTo?.(caller, configuration) ?? true);
}

/**
 * The granted operations as tools. An MCP-backed one is listed only while its pinned tool is
 * `ok` (CONN-4), with the derived schema when it takes its schema from the tool; without a tool
 * view it is never listed (fail closed). In memory (NFR-6): stale connections are refreshed in
 * the background for the next list (R9).
 */
function operationTools(deps: PipelineDeps, configuration: LoadedConfiguration, granted: readonly OperationDefinition[]): Tool[] {
  const tools: Tool[] = [];
  const mcpBacked: string[] = [];
  for (const op of granted) {
    const binding = configuration.bindings.get(op.id);
    if (binding?.kind !== 'mcp') {
      tools.push(operationTool(op, deps.widgets));
      continue;
    }
    mcpBacked.push(op.id);
    // Without a tool view the state is `unverified`: never listed (fail closed).
    const view = usablePin(binding, deps.upstreamTools?.view(configuration, op.id));
    if (view.state !== 'ok') continue;
    tools.push(binding.schemaFromTool && view.inputSchema !== undefined ? operationTool(op, deps.widgets, view.inputSchema) : operationTool(op, deps.widgets));
  }
  if (mcpBacked.length > 0) deps.upstreamTools?.touch(configuration, mcpBacked);
  return tools;
}

/** The processes a role of the caller lists (PRC-3); none without the run service (fail closed). */
function callableProcesses(deps: PipelineDeps, configuration: LoadedConfiguration, caller: Caller): ProcessDefinition[] {
  return deps.processes === undefined ? [] : listedProcesses(configuration, caller);
}

/** The reports a role of the caller lists (RPT-2); none without the report service (fail closed). */
function callableReports(deps: PipelineDeps, configuration: LoadedConfiguration, caller: Caller): ReportDefinition[] {
  return deps.reports === undefined ? [] : listedReports(configuration, caller, 'tool');
}

/**
 * The caller's tools, always in this order (MCP-13): built-in tools, operations, processes, reports,
 * each in configuration order.
 */
export async function listTools(deps: PipelineDeps, req: PipelineRequest): Promise<Tool[]> {
  const granted = req.snapshot.engine.grantedOperations(req.caller);
  const builtins = visibleBuiltins(deps.builtins, req.caller, req.snapshot.configuration);
  const operations = new Map(req.snapshot.configuration.policy.operations.map((op) => [op.id, op]));
  const tools = [
    ...builtins.map((t) => builtinTool(t, deps.widgets)),
    ...operationTools(deps, req.snapshot.configuration, granted),
    ...callableProcesses(deps, req.snapshot.configuration, req.caller).map((definition) => processTool(definition, operations)),
    ...callableReports(deps, req.snapshot.configuration, req.caller).map((definition) => reportTool(definition, deps.widgets.uriFor('report'))),
  ];
  try {
    await deps.audit.append({
      id: deps.newId(),
      actor: req.caller.subject,
      ...(req.caller.clientId === undefined ? {} : { clientId: req.caller.clientId }),
      action: 'tools.list',
      outcome: 'ok',
      correlationId: req.correlationId,
      details: { count: tools.length },
    });
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InternalError, 'Audit unavailable; the request was not completed.', { code: 'audit_unavailable' });
  }
  return tools;
}

/**
 * The metric label and span attribute of a called name (NFR-12, SEC-3): the name itself when it is
 * a built-in (visible to the caller or not), a configured operation tool or a process of the snapshot,
 * `_unknown` otherwise, so a caller cannot grow the label set. Not taken from the caller's grants.
 */
function toolLabel(builtins: readonly BuiltinTool[], configuration: LoadedConfiguration, name: string): string {
  const known = builtins.some((t) => t.name === name) || configuration.policy.operations.some((op) => op.toolName === name) || configuration.processes.has(name) || configuration.reports.has(name);
  return known ? name : UNKNOWN_TOOL;
}

/** How one call ended, for the counters: an answer, or the lookup error that is thrown after counting. */
type CallEnd =
  | { readonly answer: ToolAnswer; readonly outcome: ToolCallOutcome; readonly denial?: DenyReason }
  | { readonly thrown: ProtocolError; readonly denial: DenyReason };

function answered(answer: ToolAnswer): CallEnd {
  // A task handle is a successful answer (MCP-7); a refused or failed call carries isError.
  return { answer, outcome: !isTaskAnswer(answer) && answer.isError === true ? 'error' : 'ok' };
}

export async function callTool(deps: PipelineDeps, req: PipelineRequest, name: string, rawArgs: unknown): Promise<ToolAnswer> {
  const telemetry = deps.telemetry ?? NO_TELEMETRY;
  const tool = toolLabel(deps.builtins, req.snapshot.configuration, name);
  return telemetry.toolCall(tool, req.correlationId, async () => {
    let end: CallEnd;
    try {
      end = await runCall(deps, req, name, rawArgs);
    } catch (error) {
      telemetry.countToolCall(tool, 'error');
      throw error;
    }
    if (end.denial !== undefined) telemetry.countDenial(end.denial);
    if ('thrown' in end) {
      telemetry.countToolCall(tool, 'denied');
      throw end.thrown;
    }
    telemetry.countToolCall(tool, end.outcome);
    // SEC-11: no error leaves without its code and a next step, whoever built it.
    return isTaskAnswer(end.answer) ? end.answer : completeRefusal(end.answer, req.correlationId);
  });
}

function invalidArguments(name: string, message: string): CallToolResult {
  return refusal('invalid_arguments', `Input validation error: Invalid arguments for tool ${name}: ${message}`, 'other_arguments');
}

async function runCall(deps: PipelineDeps, req: PipelineRequest, name: string, rawArgs: unknown): Promise<CallEnd> {
  const { configuration, engine } = req.snapshot;
  // A built-in the caller does not see is looked up like any unknown name.
  const builtin = visibleBuiltins(deps.builtins, req.caller, configuration).find((t) => t.name === name);
  const operation = builtin === undefined ? engine.grantedOperations(req.caller).find((op) => op.toolName === name) : undefined;

  const process = builtin === undefined && operation === undefined ? callableProcesses(deps, configuration, req.caller).find((p) => p.id === name) : undefined;

  const viewed = builtin === undefined && operation === undefined && process === undefined ? callableReports(deps, configuration, req.caller).find((r) => r.id === name) : undefined;

  // 1. Lookup (MCP-2): unknown, not granted and not visible get the same answer, so the list does not leak.
  if (builtin === undefined && operation === undefined && process === undefined && viewed === undefined) {
    const exists = configuration.policy.operations.some((op) => op.toolName === name) || configuration.processes.has(name) || configuration.reports.has(name);
    const reason: DenyReason = exists ? 'no_grant' : 'unknown_tool';
    await recordDecision(deps, req, name, {
      effect: 'deny',
      rule: 'default-deny',
      reason,
      roles: rolesOf(req.caller, configuration.policy),
    });
    // The code is the same for both reasons too; which one it was is in the audit only.
    return { thrown: new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${name} not found`, { code: 'unknown_tool' }), denial: reason };
  }

  const runDeps = {
    audit: deps.audit,
    caller: req.caller,
    correlationId: req.correlationId,
    newId: deps.newId,
    now: deps.now,
    ...(req.declaredClientName === undefined ? {} : { declaredClientName: req.declaredClientName }),
  };

  // 2 and 3 for an operation: validation, decision, calls_per_minute and the decision row, shared
  // with the process steps of the worker (ADR 0079).
  let validArgs: Readonly<Record<string, unknown>>;
  let derivedFrom: PinEvaluation | undefined;
  if (operation !== undefined) {
    const authorization = await authorizeOperationCall(deps, {
      caller: req.caller,
      correlationId: req.correlationId,
      snapshot: req.snapshot,
      operation,
      tool: name,
      rawArgs,
      ...(req.declaredClientName === undefined ? {} : { declaredClientName: req.declaredClientName }),
    });
    switch (authorization.kind) {
      case 'invalid_arguments':
        return { answer: invalidArguments(name, authorization.message), outcome: 'error' };
      case 'rate_limit_unavailable':
        return { answer: rateLimitUnavailable(req.correlationId), outcome: 'denied', denial: 'limit_exceeded' };
      case 'denied':
        // deniedResult answers a deny without a reason as no_grant; the counter does the same.
        return { answer: deniedResult(authorization.decision, deps.wallClock()), outcome: 'denied', denial: authorization.decision.reason ?? 'no_grant' };
      case 'audit_unavailable':
        return { answer: auditUnavailable(req.correlationId), outcome: 'error' };
      case 'allowed':
        validArgs = authorization.args;
        derivedFrom = authorization.derivedFrom;
    }
  } else {
    // Step 1 returned unless a built-in, a granted operation, a listed process or a listed report was found.
    if (builtin === undefined && process === undefined && viewed === undefined) throw new Error('no tool after lookup');
    // 2. Arguments (MCP-3), before any policy call. A process or report without a compiled schema validates nothing (fail closed).
    const args = rawArgs ?? {};
    const validator = process !== undefined ? configuration.processValidators.get(name) : configuration.reportValidators.get(name);
    const check: ArgumentCheck = builtin !== undefined ? builtin.validate(args) : (validator?.(args) ?? { ok: false, message: 'the input schema is unavailable' });
    if (!check.ok) {
      // Nothing ran, so an audit failure does not change the answer.
      await deps.audit
        .append(
          toolCallAuditEvent({
            id: deps.newId(),
            caller: req.caller,
            tool: name,
            outcome: 'error',
            correlationId: req.correlationId,
            durationMs: 0,
            errorCode: 'invalid_arguments',
            ...(req.declaredClientName === undefined ? {} : { declaredClientName: req.declaredClientName }),
          }),
        )
        .catch(() => undefined);
      return { answer: invalidArguments(name, check.message), outcome: 'error' };
    }
    // The schema root is `type: object`, so validated arguments are an object.
    validArgs = args as Readonly<Record<string, unknown>>;
    // 3. Decision, audited before anything runs (POL-8). Built-ins and the start of a process are
    // not counted against calls_per_minute; each step of a run is, when it is reached (PRC-4).
    const roles = rolesOf(req.caller, configuration.policy);
    let decision: PolicyDecision = { effect: 'allow', rule: 'builtin', roles };
    if (process !== undefined) {
      // PRC-3: a role that lists the process and grants every operation its steps call.
      const check = processStartCheck(configuration, req.caller, process.id);
      if (check.effect === 'allow') decision = { effect: 'allow', rule: check.rule, roles };
      else decision = { effect: 'deny', rule: check.reason === 'operation_not_granted' ? `role:${check.role}/process:${process.id}` : 'default-deny', reason: 'no_grant', roles };
    }
    if (viewed !== undefined) {
      // RPT-2: a role that lists the report and grants every operation its sources read. The call
      // itself is not counted against calls_per_minute; each source is, when it is authorized (RPT-5).
      const check = reportViewCheck(configuration, req.caller, viewed.id);
      if (check.effect === 'allow') decision = { effect: 'allow', rule: check.rule, roles };
      else decision = { effect: 'deny', rule: check.reason === 'operation_not_granted' ? `role:${check.role}/report:${viewed.id}` : 'default-deny', reason: 'no_grant', roles };
    }
    const recorded = await recordDecision(deps, req, name, decision);
    if (decision.effect === 'deny') return { answer: deniedResult(decision, deps.wallClock()), outcome: 'denied', denial: 'no_grant' };
    if (!recorded) return { answer: auditUnavailable(req.correlationId), outcome: 'error' };
  }

  // 4. Run (SEC-1: only after an allow decision of this request is on record).
  const answer = await auditedRun(
    name,
    async (report) => {
      if (builtin !== undefined) {
        // A change-set ID is an identifier, not argument content, so it may be audited.
        if (typeof validArgs.changeset_id === 'string') report({ changesetId: validArgs.changeset_id });
        const answer = await builtin.handler(validArgs, { caller: req.caller, snapshot: req.snapshot, correlationId: req.correlationId, tasks: req.tasks, report });
        // Never a task for a request that did not declare the extension, whoever built it (MCP-1).
        if (isTaskAnswer(answer) && !req.tasks) throw new Error('task answer for a request without the Tasks declaration');
        return answer;
      }
      if (process !== undefined) {
        // Step 1 found the process only with the run service.
        if (deps.processes === undefined) throw new Error('no run service after lookup');
        report({ process: process.id });
        // The input is an object: the schema root of a process is `type: object`.
        const started = await deps.processes.start({ definition: process, caller: req.caller, correlationId: req.correlationId, input: validArgs, configHash: configuration.hash });
        report({ runId: started.ok ? started.view.runId : started.runId });
        return started.ok ? runAnswer(started.view, deps.publicUrl) : startFailedAnswer(started.runId, deps.publicUrl, req.correlationId);
      }
      if (viewed !== undefined) {
        // Step 1 found the report only with the report service.
        if (deps.reports === undefined) throw new Error('no report service after lookup');
        report({ report: viewed.id });
        // The input is an object: the schema root of a report is `type: object`.
        const outcome = await deps.reports.run({ definition: viewed, caller: req.caller, correlationId: req.correlationId, input: validArgs, configuration });
        return outcome.ok ? reportAnswer(outcome.result, deps.publicUrl) : reportFailedAnswer(outcome, req.correlationId);
      }
      // Step 1 returned unless a built-in, a granted operation, a listed process or a listed report was found.
      if (operation === undefined) throw new Error('no operation after lookup');
      report({ operation: operation.id });
      // R8 on the evaluation the arguments were validated with: not `ok` there is refused here,
      // whatever the router sees later; the router still checks its own (both must be `ok`).
      const refusal = derivedFrom === undefined ? undefined : pinRefusal(operation, derivedFrom);
      const result = refusal ?? (await deps.invokerFor(configuration, req.correlationId).invoke({ operation, args: validArgs, caller: req.caller, asTask: req.tasks, report }));
      // The operation ID stays authoritative over whatever the invoker reports.
      if (result.auditDetails !== undefined) report({ ...result.auditDetails, operation: operation.id });
      if (result.task !== undefined) {
        // A task for a request that did not declare the extension is a server bug; it must not reach the client (MCP-1).
        if (!req.tasks) throw new Error('task created for a request without the Tasks declaration');
        report({ taskId: result.task.taskId });
        return createTaskResult(result.task);
      }
      return toCallToolResult(result, req.correlationId);
    },
    runDeps,
  );
  // MCP-6: the tools linked to a widget answer with the page link too, bundle or not; added after
  // the tool.call row is written, so the audit never holds the URL.
  const linked = builtin !== undefined ? builtin.widget !== undefined : operation !== undefined && linksChangeset(operation);
  return answered(linked ? withPageLink(answer, deps.publicUrl) : answer);
}
