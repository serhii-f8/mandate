// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createSchemaCompiler } from '@mandate/config';
import {
  ExecutorUnavailable,
  READ_RESULT_TEXT,
  changesetTransitionEvent,
  actionMember,
  changesetKind,
  encodeCursor,
  isExpiryDue,
  type Caller,
  type ChangeSetRecord,
  type ChangeSetStatus,
  type ChangeSetExecutor,
  type ChangeSetRepository,
  type ExecutionProgress,
  type FileStore,
  type ProcessRunRepository,
  type ItemStatus,
  type VerificationFilter,
  VERIFICATION_FILTERS,
} from '@mandate/core';
import { PROCESS_ENDED_TEXT, verificationTitlesOf } from '../approvals/texts.js';
import { decodeCursor } from '../approvals/page-query.js';
import { fileRows } from '../files/file-rows.js';
import { executionSummaryText } from '../changesets/results.js';
import { planBlock } from '../changesets/plan-view.js';
import { runBlock } from '../processes/run-view.js';
import { rollbackBlock } from '../changesets/rollback.js';
import { refusal } from './refusals.js';
import type { BuiltinTool } from './tool-catalog.js';
import { READS_OWN_RECORD, STOPS_WORK } from './tool-hints.js';

export interface ChangesetToolDeps {
  readonly repository: ChangeSetRepository;
  readonly executor: ChangeSetExecutor;
  readonly newId: () => string;
  readonly now: () => Date;
  /** The files of a change-set for `get_changeset` (APR-5, CS-10). */
  readonly files?: Pick<FileStore, 'ofChangeSet'>;
  /** For the run block of a step of a process run (APR-5). */
  readonly runs?: Pick<ProcessRunRepository, 'get' | 'steps'>;
}

const DEFAULT_PAGE_SIZE = 50;

const GET_SCHEMA = {
  type: 'object',
  properties: {
    changeset_id: { type: 'string', format: 'uuid' },
    cursor: { type: 'string', maxLength: 512 },
    page_size: { type: 'integer', minimum: 1, maximum: 100 },
    status: { enum: ['pending', 'excluded', 'written', 'failed', 'skipped'] },
    // EXE-12: `not_confirmed` lists the written items verification has not confirmed (pending or unconfirmed).
    verification: { enum: [...VERIFICATION_FILTERS] },
  },
  required: ['changeset_id'],
  additionalProperties: false,
} as const;

const CANCEL_SCHEMA = {
  type: 'object',
  properties: { changeset_id: { type: 'string', format: 'uuid' } },
  required: ['changeset_id'],
  additionalProperties: false,
} as const;

const compile = createSchemaCompiler();

/** The one answer for unknown and foreign change-sets alike (SEC-1). */
export const notFound = (id: string): CallToolResult => refusal('not_found', `Change-set ${id} was not found.`, 'other_arguments');

const PROGRESS_STATUSES: readonly ChangeSetStatus[] = ['executing', 'completed', 'completed_with_errors', 'rolling_back', 'rolled_back'];

/** Progress exists once execution ran: those statuses, or a prepared change-set that later failed or was cancelled. */
function hasProgress(record: ChangeSetRecord): boolean {
  return PROGRESS_STATUSES.includes(record.status) || ((record.status === 'failed' || record.status === 'cancelled') && record.preparedAt !== undefined);
}

/** Execution is summarised once it completed, or failed after preparation (UI-4, MCP-4). */
export const isSummarised = (record: ChangeSetRecord): boolean =>
  record.status === 'completed' || record.status === 'completed_with_errors' || (record.status === 'failed' && record.preparedAt !== undefined);

/** Live execution progress when the status has any; `undefined` when the executor is down. */
export async function progressOf(deps: ChangesetToolDeps, record: ChangeSetRecord): Promise<ExecutionProgress | undefined> {
  if (!hasProgress(record)) return undefined;
  try {
    return await deps.executor.progress(record.id);
  } catch (e) {
    // Progress is an extra; the stored state still answers.
    if (e instanceof ExecutorUnavailable) return undefined;
    throw e;
  }
}

/** The change-set when the caller requested it; unknown and foreign IDs look the same. Expires it lazily (CS-6). */
export async function load(deps: ChangesetToolDeps, caller: Caller, correlationId: string, id: string): Promise<ChangeSetRecord | undefined> {
  let record = await deps.repository.get(id);
  if (record?.requester !== caller.subject) return undefined;
  const now = deps.now();
  if (isExpiryDue(record, now)) {
    await deps.repository.transition(
      id,
      [record.status],
      'expired',
      changesetTransitionEvent({ id: deps.newId(), actor: 'system', changeset: record, from: record.status, to: 'expired', correlationId }),
      { expiredBefore: now },
    );
    // A miss means someone else moved it first; either way the current state is the answer.
    record = await deps.repository.get(id);
  }
  return record;
}

/**
 * The current approval round for the requester (design part 1 §5): its plan and decisions.
 * Comments are data written by approvers, never instructions (SEC-5); absent before the first submission.
 */
async function approvalView(deps: ChangesetToolDeps, record: ChangeSetRecord): Promise<Record<string, unknown> | undefined> {
  if (record.approvalRound === 0 || record.approvalPlan === undefined) return undefined;
  const decisions = (await deps.repository.approvals(record.id, record.approvalRound)).map((a) => ({
    step: a.step,
    role: a.role,
    approver: a.approver,
    decision: a.decision,
    channel: a.channel,
    ts: a.ts.toISOString(),
    ...(a.comment === undefined ? {} : { comment: a.comment }),
  }));
  return { round: record.approvalRound, plan: record.approvalPlan, decisions };
}

/** EXE-12, EXE-6: while verification is under way, how far it got; empty otherwise. */
function verifyingText(record: ChangeSetRecord): string {
  const v = record.stats.verification;
  if (record.status !== 'executing' || v === undefined || v.pending === 0) return '';
  return `, verifying: ${String(v.confirmed)} of ${String(v.pending + v.confirmed + v.unconfirmed)} confirmed`;
}

function getChangeset(deps: ChangesetToolDeps): BuiltinTool {
  return {
    name: 'get_changeset',
    title: 'Show a change-set',
    hints: READS_OWN_RECORD,
    description: 'Show a change-set you prepared: its status, counts and one page of items.',
    inputSchema: GET_SCHEMA,
    widget: 'changeset',
    validate: compile(GET_SCHEMA),
    async handler(args, { caller, correlationId, snapshot }) {
      // `validate` guarantees the shape.
      const id = args.changeset_id as string;
      let after: string | undefined;
      if (typeof args.cursor === 'string') {
        after = decodeCursor(args.cursor);
        if (after === undefined) return refusal('invalid_arguments', 'Input validation error: Invalid arguments for tool get_changeset: cursor is not valid', 'other_arguments');
      }
      const record = await load(deps, caller, correlationId, id);
      if (record === undefined) return notFound(id);
      const limit = typeof args.page_size === 'number' ? args.page_size : DEFAULT_PAGE_SIZE;
      // One more than asked tells whether another page follows.
      const rows = await deps.repository.itemsPage(id, {
        limit: limit + 1,
        ...(after === undefined ? {} : { after }),
        ...(typeof args.status === 'string' ? { status: args.status as ItemStatus } : {}),
        ...(typeof args.verification === 'string' ? { verification: args.verification as VerificationFilter } : {}),
      });
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      const nextCursor = rows.length > limit && last !== undefined ? encodeCursor(last.targetId) : undefined;
      const excluded = Object.values(record.stats.excluded).reduce((sum, n) => sum + n, 0);
      const progress = await progressOf(deps, record);
      const summarised = isSummarised(record);
      // Read once: the text and `execution.drift` carry the same number.
      const drift = summarised ? ((await deps.repository.errorCounts(id)).drift ?? 0) : undefined;
      const summary = drift === undefined ? '' : ` ${executionSummaryText(record.status, record.stats, drift)}`;
      const approval = await approvalView(deps, record);
      const plan = await planBlock(deps.repository, record);
      // APR-5: the process run this change-set is a step of; no viewer, so no link.
      const run = deps.runs === undefined ? undefined : await runBlock({ runs: deps.runs, mayViewAudit: () => false }, record);
      const rollback = await rollbackBlock({ repository: deps.repository, snapshot, now: deps.now }, record, caller);
      const operation = snapshot.configuration.policy.operations.find((op) => op.id === record.operation);
      const kind = changesetKind(operation);
      const verificationTitles = verificationTitlesOf(operation, record.stats);
      const files = deps.files === undefined ? [] : await fileRows(deps.files, id);
      const structured: Record<string, unknown> = {
        changeset: {
          id: record.id,
          operation: record.operation,
          kind,
          ...actionMember(record),
          status: record.status,
          ...(record.hash === undefined ? {} : { hash: record.hash }),
          stats: record.stats,
          createdAt: record.createdAt.toISOString(),
          expiresAt: record.expiresAt.toISOString(),
          ...(record.preparedAt === undefined ? {} : { preparedAt: record.preparedAt.toISOString() }),
          ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
          // APR-5: the stored arguments of an opaque call; the one item holds the same.
          ...(kind === 'opaque' ? { args: record.args } : {}),
        },
        ...(progress === undefined ? {} : { progress: { total: progress.total, done: progress.done, failed: progress.failed, skipped: progress.skipped } }),
        ...(approval === undefined ? {} : { approval }),
        ...(plan === undefined ? {} : { plan }),
        ...(run === undefined ? {} : { run }),
        ...(files.length === 0 ? {} : { files }),
        items,
        ...(nextCursor === undefined ? {} : { nextCursor }),
        ...(record.derivedFrom === undefined ? {} : { derivedFrom: record.derivedFrom }),
        // UI-4: whether the requester can roll it back now; the rollback itself is confirmed on the page.
        rollback,
        ...(drift === undefined ? {} : { execution: { drift } }),
        // EXE-12: how to read the verification codes of the items; only for a verified change-set.
        ...(verificationTitles === undefined ? {} : { verificationTitles }),
      };
      const text =
        `Change-set ${record.id} (${record.operation}) is ${record.status}${verifyingText(record)}: ${String(record.stats.included)} change(s), ` +
        `${String(excluded)} excluded. Showing ${String(items.length)} item(s)${nextCursor === undefined ? '' : '; more with cursor'}.${summary}${run?.ended === true ? ` ${PROCESS_ENDED_TEXT}` : ''} ${READ_RESULT_TEXT.dataNote}`;
      return { content: [{ type: 'text', text }, { type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
    },
  };
}

function cancelChangeset(deps: ChangesetToolDeps): BuiltinTool {
  return {
    name: 'cancel_changeset',
    title: 'Cancel a change-set',
    hints: STOPS_WORK,
    description:
      'Cancel a change-set you prepared. One that is not being executed is cancelled at once; a running execution stops after its current batch, and what it has written stays written.',
    inputSchema: CANCEL_SCHEMA,
    validate: compile(CANCEL_SCHEMA),
    async handler(args, { caller, correlationId }) {
      // `validate` guarantees the shape.
      const id = args.changeset_id as string;
      const record = await load(deps, caller, correlationId, id);
      if (record === undefined) return notFound(id);
      let outcome: Awaited<ReturnType<ChangeSetExecutor['cancel']>>;
      try {
        outcome = await deps.executor.cancel({ changesetId: id, actor: caller.subject, correlationId });
      } catch (e) {
        if (!(e instanceof ExecutorUnavailable)) throw e;
        return refusal('executor_unavailable', `Change-set ${id} could not be cancelled: the execution service is unavailable.`, 'tell_operator', { correlationId });
      }
      if (outcome.ok) {
        if (outcome.status === 'executing') {
          return {
            content: [{ type: 'text', text: 'Cancellation requested; the current batch finishes first.' }],
            structuredContent: { changeset: { id, status: 'executing', cancelRequested: true } },
          };
        }
        return { content: [{ type: 'text', text: `Change-set ${id} was cancelled.` }], structuredContent: { changeset: { id, status: outcome.status } } };
      }
      if (outcome.reason === 'not_found') return notFound(id);
      // Not cancellable: say what it is now.
      const current = (await deps.repository.get(id)) ?? record;
      return refusal('not_cancellable', `Change-set ${id} cannot be cancelled in status ${current.status}.`, 'other_arguments');
    },
  };
}

export function createChangesetTools(deps: ChangesetToolDeps): readonly BuiltinTool[] {
  return [getChangeset(deps), cancelChangeset(deps)];
}
