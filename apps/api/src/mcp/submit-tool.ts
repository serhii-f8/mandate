// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `submit_for_approval` (MCP-8; design part 1 §5): re-checks policy for a prepared or approved
 * change-set with the caller's current identity and configuration (POL-6). A prepared one starts
 * when the allowing role needs no approval (POL-5), with that role's limits (POL-4), or moves to
 * `pending_approval` for the role's approval steps; an approved one starts with the identity it was
 * submitted under. The steps live in `SubmitService`; this tool maps its outcome to texts, tasks and
 * `tool.call` details. Answers carry counts and IDs only (SEC-5).
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createSchemaCompiler } from '@mandate/config';
import { planBlockedText, TASK_TTL_MS, type ApprovalPlan, type ChangeSetRecord, type ChangeSetStatus, type StartOutcome } from '@mandate/core';
import { PROCESS_ENDED_TEXT } from '../approvals/texts.js';
import { planGateOf } from '../changesets/plan-view.js';
import { pageLink } from '../changesets/links.js';
import { SUBMIT_TOOL, SubmitService, type SubmitOutcome } from '../changesets/submit-service.js';
import { auditUnavailable } from './audited-tool.js';
import type { BuiltinToolDeps } from './builtin-tools.js';
import { notFound } from './changeset-tools.js';
import { deniedResult } from './policy-answers.js';
import { DEFAULT_WAIT_SECONDS, prepareAgain, refusal, refusalInStatus, SHORT_WAIT_SECONDS, type FixedStep } from './refusals.js';
import { createTaskResult, type ToolAnswer } from './tasks/task-result.js';
import type { BuiltinContext, BuiltinTool } from './tool-catalog.js';
import { RELEASES_CHANGES } from './tool-hints.js';

export { SUBMIT_TOOL };

const SUBMIT_SCHEMA = {
  type: 'object',
  properties: {
    changeset_id: { type: 'string', format: 'uuid' },
    hash: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
  },
  required: ['changeset_id', 'hash'],
  additionalProperties: false,
} as const;

const HASH_MISMATCH_TEXT = 'The change-set changed; review it again.';

/**
 * A refusal for the caller's own change-set: it names the change-set, so the pipeline adds its page
 * link (MCP-6). `not_found` and policy denials do not use it.
 */
const refusedFor = (id: string, code: string, text: string, next: FixedStep): CallToolResult => refusal(code, text, next, { structured: { changesetId: id } });
const unavailable = (id: string, correlationId: string): CallToolResult =>
  refusal('executor_unavailable', `Change-set ${id} could not be started: the execution service is unavailable.`, 'tell_operator', { correlationId, structured: { changesetId: id } });

type StartRefusal = Exclude<StartOutcome, { ok: true }>;

/** The statuses from which an earlier step can still complete. */
const MAY_COMPLETE: readonly ChangeSetStatus[] = ['preparing', 'prepared', 'pending_approval', 'approved', 'executing'];

/**
 * What to do next after a refused start (SEC-11). `not_found`, `not_executable` and the two orders,
 * of a plan and of a process run, are answered by what is stored now; so is `prepare_again`, which
 * `prepareAgain` has to allow. `hash_mismatch` here is not the caller's: the hash passed the check
 * of the submission, and what is stored no longer matches it (SEC-9).
 */
const START_NEXT_STEP: Readonly<Record<Exclude<StartRefusal['reason'], 'not_found' | 'not_executable' | 'plan_blocked' | 'process_blocked'>, FixedStep>> = {
  hash_mismatch: 'prepare_again',
  expired: 'prepare_again',
  not_approved: 'ask_administrator',
  limit_exceeded: 'ask_administrator',
  process_ended: 'other_arguments',
};

/** Fixed texts for the executor's refusals; the error code is the refusal reason. */
function startRefusalText(id: string, role: string, refused: StartRefusal): string {
  switch (refused.reason) {
    case 'not_found':
      return `Change-set ${id} was not found.`;
    case 'hash_mismatch':
      return HASH_MISMATCH_TEXT;
    case 'expired':
      return `Change-set ${id} has expired.`;
    case 'not_executable':
      return `Change-set ${id} cannot be executed in its current state.`;
    case 'not_approved':
      return `Change-set ${id} lacks the approvals its execution needs.`;
    case 'limit_exceeded':
      return `Execution refused: limit ${refused.limit} of role ${role} reached.`;
    case 'plan_blocked':
      return planBlockedText(id, { kind: 'none' });
    case 'process_ended':
      return PROCESS_ENDED_TEXT;
    case 'process_blocked':
      return `Change-set ${id} is a step of a process run in which an earlier step did not complete or was rolled back; it cannot be executed.`;
  }
}


type Call = Omit<BuiltinContext, 'snapshot'>;

export function submitForApprovalTool(deps: BuiltinToolDeps): BuiltinTool {
  const service = new SubmitService(deps);

  /** Started: a task for a declaring client (MCP-7), otherwise the plain answer (MCP-1). */
  async function started(call: Call, record: ChangeSetRecord): Promise<ToolAnswer> {
    const { caller } = call;
    if (call.tasks) {
      const task = {
        taskId: deps.newId(),
        owner: caller.subject,
        ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }),
        changesetId: record.id,
        kind: 'execute' as const,
        tool: SUBMIT_TOOL,
        createdAt: deps.now(),
        ttlMs: TASK_TTL_MS,
      };
      // The change-set ID is on the tool.call row even if the task write throws (AUD-1).
      call.report({ changesetId: record.id });
      // Committed before the handle is returned, so the first tasks/get finds it.
      await deps.tasks.create(task);
      call.report({ taskId: task.taskId });
      return createTaskResult(task);
    }
    const total = record.stats.included;
    return {
      content: [{ type: 'text', text: `Execution of ${String(total)} changes started. Call get_changeset with this ID to follow it.` }],
      structuredContent: { changesetId: record.id, status: 'executing', total },
    };
  }

  /** Required approval (POL-5): no task, since it waits for people (APR-1). */
  function pendingApproval(record: ChangeSetRecord, plan: ApprovalPlan): ToolAnswer {
    const id = record.id;
    // A required plan always has steps (SubmitService checks it before the transaction).
    const first = plan.steps[0] ?? '';
    const url = pageLink(deps.publicUrl, id);
    const total = record.stats.included;
    return {
      content: [
        {
          type: 'text',
          text: `Change-set ${id} (${String(total)} changes) awaits approval by role ${first} (step 1 of ${String(plan.steps.length)}). Approvers decide on ${url}.`,
        },
      ],
      structuredContent: { changesetId: id, status: 'pending_approval', total, approval: { step: 1, steps: plan.steps, url } },
    };
  }

  /** `status` is the one the submission was refused in. */
  async function wrongStatus(id: string, code: 'wrong_status' | 'not_prepared', status: ChangeSetStatus): Promise<ToolAnswer> {
    return refusalInStatus(code, `Change-set ${id} cannot be submitted in status ${status}.`, status, await deps.repository.get(id), { changesetId: id });
  }

  /** A change-set that cannot be started any more, for a reason that is not in the call. */
  async function unusable(id: string, code: string, text: string): Promise<ToolAnswer> {
    return refusedFor(id, code, text, prepareAgain(await deps.repository.get(id)));
  }

  async function planBlocked(id: string): Promise<ToolAnswer> {
    const gate = await planGateOf(deps.repository, id);
    const text = planBlockedText(id, gate);
    if (gate.kind === 'blocked') return refusedFor(id, 'plan_blocked', text, 'other_arguments');
    // The step before it has not completed yet.
    return refusal('plan_blocked', text, 'wait', { seconds: DEFAULT_WAIT_SECONDS, structured: { changesetId: id } });
  }

  /** The text does not name the status, which the caller reads with `get_changeset`; only the next step follows it. */
  async function notExecutable(id: string, text: string): Promise<ToolAnswer> {
    const record = await deps.repository.get(id);
    return refusalInStatus('not_executable', text, record?.status, record, { changesetId: id });
  }

  /**
   * PRC-8: worth waiting for unless an earlier step ended otherwise than completed. Never prepared
   * again: outside its run the write would have none of the run's guards.
   */
  async function processBlocked(id: string, text: string): Promise<ToolAnswer> {
    const run = (await deps.repository.get(id))?.processRun;
    if (run === undefined) return refusedFor(id, 'process_blocked', text, 'other_arguments');
    const earlier = (await deps.repository.processRunSteps(run.id)).filter((s) => s.position < run.position && s.status !== 'completed');
    if (!earlier.every((s) => MAY_COMPLETE.includes(s.status))) return refusedFor(id, 'process_blocked', text, 'other_arguments');
    // With nothing left before it, the earlier step completed since the refusal.
    const seconds = earlier.length === 0 ? SHORT_WAIT_SECONDS : DEFAULT_WAIT_SECONDS;
    return refusal('process_blocked', text, 'wait', { seconds, structured: { changesetId: id } });
  }

  /** Today's text and `errorCode` for every outcome; no code for an unknown ID, a wrong status or a failed audit write. */
  function answer(call: Call, id: string, outcome: SubmitOutcome): Promise<ToolAnswer> | ToolAnswer {
    switch (outcome.kind) {
      case 'started':
        return started(call, outcome.changeset);
      case 'pending_approval':
        return pendingApproval(outcome.changeset, outcome.plan);
      case 'refused':
        break;
    }
    switch (outcome.reason) {
      case 'not_found':
        // Unknown and foreign IDs are not reported; the lost race is (ruling F2).
        if ('raced' in outcome) call.report({ errorCode: 'not_found' });
        return notFound(id);
      case 'wrong_status':
        return wrongStatus(id, outcome.reason, outcome.status);
      case 'audit_unavailable':
        return auditUnavailable(call.correlationId);
      case 'policy_denied':
        call.report({ errorCode: 'policy_denied' });
        return deniedResult(outcome.decision, deps.now());
      case 'hash_mismatch':
        call.report({ errorCode: 'hash_mismatch' });
        // The change-set is intact and can be submitted; the hash is what is wrong.
        return refusedFor(id, outcome.reason, HASH_MISMATCH_TEXT, 'other_arguments');
      case 'expired':
        call.report({ errorCode: 'expired' });
        return unusable(id, outcome.reason, `Change-set ${id} has expired.`);
      case 'not_prepared':
        call.report({ errorCode: 'not_prepared' });
        return wrongStatus(id, outcome.reason, outcome.status);
      case 'approval_unroutable':
        call.report({ errorCode: 'approval_unroutable' });
        return refusedFor(id, outcome.reason, `Change-set ${id} needs approval, but its role has no approval steps configured.`, 'ask_administrator');
      case 'process_ended':
        call.report({ errorCode: 'process_ended' });
        return refusedFor(id, outcome.reason, PROCESS_ENDED_TEXT, 'other_arguments');
      case 'executor_unavailable':
        call.report({ errorCode: 'executor_unavailable' });
        return unavailable(id, call.correlationId);
      case 'start_refused': {
        const { reason } = outcome.refusal;
        call.report({ errorCode: reason });
        // The executor's not_found names nothing, like any not_found answer.
        if (reason === 'not_found') return notFound(id);
        if (reason === 'plan_blocked') return planBlocked(id);
        const text = startRefusalText(id, outcome.role, outcome.refusal);
        if (reason === 'not_executable') return notExecutable(id, text);
        if (reason === 'process_blocked') return processBlocked(id, text);
        const next = START_NEXT_STEP[reason];
        return next === 'prepare_again' ? unusable(id, reason, text) : refusedFor(id, reason, text, next);
      }
    }
  }

  return {
    name: SUBMIT_TOOL,
    title: 'Submit a change-set',
    hints: RELEASES_CHANGES,
    description: 'Submit a change-set you prepared, by its ID and hash: it is executed, or sent for approval when your role requires it.',
    inputSchema: SUBMIT_SCHEMA,
    widget: 'changeset',
    validate: createSchemaCompiler()(SUBMIT_SCHEMA),
    async handler(args, { caller, snapshot, correlationId, tasks, report }) {
      // `validate` guarantees the shape.
      const id = args.changeset_id as string;
      const hash = args.hash as string;
      const call: Call = { caller, correlationId, tasks, report };
      return answer(call, id, await service.submit({ caller, correlationId, changesetId: id, hash, snapshot }));
    },
  };
}
