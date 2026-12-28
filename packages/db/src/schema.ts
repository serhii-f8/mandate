// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  ApprovalChannel,
  ApprovalDecision,
  ApprovalPlan,
  ChangeSetStats,
  ChangeSetStatus,
  ConfigRevisionSource,
  ConfigRevisionSummary,
  ExclusionReason,
  ItemStatus,
  ProcessDefinition,
  RunStarter,
  RunStatus,
  StepResult,
  StepStatus,
  StopCode,
  ManifestAction,
  NotificationError,
  NotificationKind,
  NotificationState,
  PlanEntry,
  RollbackItemStatus,
  TaskKind,
  TriggerNoticeReason,
  VerificationStatus,
} from '@mandate/core';

/** `Submission` as stored: `at` is an ISO 8601 string in JSON, revived to a `Date` on read. */
export interface StoredSubmission {
  readonly actor: string;
  readonly groups: readonly string[];
  readonly clientId?: string;
  readonly correlationId: string;
  readonly at: string;
  readonly role: string;
  readonly rule: string;
}

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

/**
 * Audit base table (AUD-1). Append-only: a trigger added by migration
 * `0001_audit_event_append_only` rejects UPDATE, DELETE and TRUNCATE (AUD-3), except the two
 * sanctioned paths migration `0013_audit_chain` adds, each behind a transaction-local setting:
 * the sealer (`mandate.audit_seal = on`) may fill `chain_pos`, `prev_hash` and `hash` of an
 * unsealed row once, and retention (`mandate.audit_retention = on`, AUD-7) may delete sealed rows
 * at or below the newest `audit_anchor`. TRUNCATE is always refused.
 */
export const auditEvent = pgTable(
  'audit_event',
  {
    seq: bigint('seq', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    id: uuid('id').notNull().unique(),
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    actor: text('actor').notNull(),
    clientId: text('client_id'),
    action: text('action').notNull(),
    subject: text('subject'),
    decision: text('decision'),
    outcome: text('outcome').notNull(),
    correlationId: text('correlation_id').notNull(),
    changesetId: uuid('changeset_id'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    prevHash: text('prev_hash'),
    hash: text('hash'),
    chainPos: bigint('chain_pos', { mode: 'number' }).unique(),
  },
  (t) => [
    index('audit_event_ts_idx').on(t.ts),
    index('audit_event_correlation_id_idx').on(t.correlationId),
    index('audit_event_changeset_id_idx').on(t.changesetId),
    index('audit_event_actor_seq_idx').on(t.actor, t.seq),
    index('audit_event_action_seq_idx').on(t.action, t.seq),
  ],
);

/**
 * Retention anchors (AUD-7): one row per archived range, naming the last archived chain position,
 * its hash, the archive file and its digest. Verification after retention starts from the newest
 * anchor. Append-only: migration `0013_audit_chain` rejects UPDATE, DELETE and TRUNCATE.
 */
export const auditAnchor = pgTable('audit_anchor', {
  chainPos: bigint('chain_pos', { mode: 'number' }).primaryKey(),
  hash: text('hash').notNull(),
  archive: text('archive').notNull(),
  sha256: text('sha256').notNull(),
  count: bigint('count', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Envelope-encrypted upstream credentials (SEC-2, ADR 0019). Plaintext and data keys are
 * never stored; see `envelope.ts` for the AAD bindings.
 */
export const credential = pgTable('credential', {
  ref: text('ref').primaryKey(),
  scheme: text('scheme').notNull(),
  ciphertext: bytea('ciphertext').notNull(),
  nonce: bytea('nonce').notNull(),
  wrappedKey: bytea('wrapped_key').notNull(),
  keyNonce: bytea('key_nonce').notNull(),
  keyVersion: integer('key_version').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text('updated_by').notNull(),
});

/** Single-use OIDC login state for trusted pages (AUTH-5). Keyed by the SHA-256 of `state`. */
export const webLogin = pgTable('web_login', {
  stateHash: text('state_hash').primaryKey(),
  codeVerifier: text('code_verifier').notNull(),
  nonce: text('nonce').notNull(),
  returnTo: text('return_to').notNull(),
  fresh: boolean('fresh').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

/** Trusted-page sessions shared by every `api` instance (NFR-3). Keyed by the SHA-256 of the cookie. */
export const webSession = pgTable(
  'web_session',
  {
    idHash: text('id_hash').primaryKey(),
    subject: text('subject').notNull(),
    username: text('username'),
    clientId: text('client_id').notNull(),
    groups: jsonb('groups').$type<string[]>().notNull(),
    authTime: timestamp('auth_time', { withTimezone: true }).notNull(),
    csrfToken: text('csrf_token').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('web_session_expires_at_idx').on(t.expiresAt)],
);

/**
 * Plans (CS-9, ADR 0074): an ordered group of 2 to 20 prepared change-sets of one requester. The order lives on
 * the change-sets (`plan_id`, `plan_step`), outside every hash; migration `0017_plans` fixes it once a change-set
 * has left `preparing` or `prepared`.
 */
export const plan = pgTable('plan', {
  id: uuid('id').primaryKey(),
  title: text('title').notNull(),
  requester: text('requester').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

/**
 * Staged files (CS-10, ADR 0075): content uploaded ahead of a tool call, sealed by `sha256`. Migration `0018_staged_files`
 * adds the trigger: the only UPDATE is the purge (`content` to NULL, `purged_at` from NULL to a time); DELETE is refused.
 * `owner` is the user ID; the file name is user text and never reaches a log or an audit row (SEC-3).
 */
export const stagedFile = pgTable(
  'staged_file',
  {
    id: uuid('id').primaryKey(),
    owner: text('owner').notNull(),
    clientId: text('client_id'),
    name: text('name').notNull(),
    mediaType: text('media_type').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    preview: text('preview').$type<'image' | 'text' | 'none'>().notNull(),
    content: bytea('content'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    purgedAt: timestamp('purged_at', { withTimezone: true }),
  },
  (t) => [
    index('staged_file_owner_created_at_idx').on(t.owner, t.createdAt.desc()),
    check('staged_file_size_check', sql`${t.size} > 0`),
    check('staged_file_preview_check', sql`${t.preview} IN ('image', 'text', 'none')`),
    check('staged_file_purged_check', sql`(${t.content} IS NULL) = (${t.purgedAt} IS NOT NULL)`),
  ],
);

/**
 * Process runs (PRC-7, ADR 0080): one row per run of a declared process, with the definition it
 * started with, and one row per step. The change-set of a write step is found through
 * `change_set.process_run_id` and `process_step`, which move with an exclusion (CS-5).
 * `input` and step results are caller and upstream data: they never reach a log or an audit row (SEC-3).
 */
export const processRun = pgTable(
  'process_run',
  {
    id: uuid('id').primaryKey(),
    processId: text('process_id').notNull(),
    definition: jsonb('definition').$type<ProcessDefinition>().notNull(),
    starter: jsonb('starter').$type<RunStarter>().notNull(),
    input: jsonb('input').$type<Record<string, unknown>>().notNull(),
    configHash: text('config_hash').notNull(),
    correlationId: text('correlation_id').notNull(),
    status: text('status').$type<RunStatus>().notNull(),
    stopCode: text('stop_code').$type<StopCode>(),
    cancelRequested: boolean('cancel_requested').notNull().default(false),
    /** TRG-2: the trigger that started the run; null for a run a caller started. */
    trigger: text('trigger'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    progressedAt: timestamp('progressed_at', { withTimezone: true }).notNull(),
    /**
     * PRC-13: who started the run, for the list. Generated from `starter`, so a row an instance of
     * an earlier version inserts has it too and nothing had to be filled in when it was added.
     */
    starterSubject: text('starter_subject').generatedAlwaysAs(sql`("starter" ->> 'subject')`),
  },
  (t) => [
    index('process_run_status_progressed_at_idx').on(t.status, t.progressedAt),
    // PRC-13: "my runs, newest first" and "every run, newest first".
    index('process_run_starter_created_idx').on(t.starterSubject, t.createdAt, t.id),
    index('process_run_created_idx').on(t.createdAt, t.id),
    // TRG-3: "is a run of this trigger still running" on every firing.
    // At most one running run per trigger: two firings at once start one run.
    uniqueIndex('process_run_trigger_running_uq').on(t.trigger).where(sql`${t.trigger} IS NOT NULL AND ${t.status} = 'running'`),
    check('process_run_status_check', sql`${t.status} IN ('running', 'completed', 'stopped', 'cancelled')`),
    check('process_run_stop_code_check', sql`${t.stopCode} IS NULL OR ${t.status} = 'stopped'`),
  ],
);

export const processRunStep = pgTable(
  'process_run_step',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => processRun.id),
    stepId: text('step_id').notNull(),
    position: integer('position').notNull(),
    status: text('status').$type<StepStatus>().notNull(),
    result: jsonb('result').$type<StepResult>(),
    code: text('code'),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.stepId] }),
    unique('process_run_step_position_key').on(t.runId, t.position),
    check('process_run_step_position_check', sql`${t.position} >= 0`),
    check(
      'process_run_step_status_check',
      sql`${t.status} IN ('pending', 'read_done', 'skipped_empty', 'waiting', 'completed', 'stopped')`,
    ),
  ],
);

/**
 * Change-sets (CS-2, CS-4, CS-6). Immutability after `prepared` is enforced by triggers of
 * migration `0004_change_set_immutability`; status transitions are compare-and-set in the
 * repository and checked in core.
 */
export const changeSet = pgTable(
  'change_set',
  {
    id: uuid('id').primaryKey(),
    operation: text('operation').notNull(),
    connection: text('connection').notNull(),
    requester: text('requester').notNull(),
    clientId: text('client_id'),
    args: jsonb('args').$type<Record<string, unknown>>().notNull(),
    hash: text('hash'),
    // CS-4 (ADR 0069): the seal of `hash`, written with it by completePreparation and fixed from then
    // on by the guard of migration `0015_change_set_hash_version`. A row an older process prepared
    // keeps the default 1 and NULL, the version its hash was computed with. Any version >= 1 is
    // stored, so a newer release's row reads back and fails verification closed.
    hashVersion: integer('hash_version').notNull().default(1),
    action: text('action').$type<ManifestAction>(),
    status: text('status').$type<ChangeSetStatus>().notNull(),
    stats: jsonb('stats').$type<ChangeSetStats>().notNull(),
    errorCode: text('error_code'),
    // Upstream HTTP status of a failed preparation read (a number only, SEC-3).
    errorStatus: integer('error_status'),
    configHash: text('config_hash').notNull(),
    correlationId: text('correlation_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    preparedAt: timestamp('prepared_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    // Execution request (POL-6) and cancel request (EXE-7): each group is written once, fixed by
    // migration `0006_execution_guards`.
    executionActor: text('execution_actor'),
    executionGroups: jsonb('execution_groups').$type<string[]>(),
    executionClientId: text('execution_client_id'),
    executionCorrelationId: text('execution_correlation_id'),
    executionStartedAt: timestamp('execution_started_at', { withTimezone: true }),
    cancelRequestedBy: text('cancel_requested_by'),
    cancelCorrelationId: text('cancel_correlation_id'),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    // Approval (APR-1, POL-5): round, submission and plan are written only by the submission out of
    // `prepared`; `awaiting_role` only while awaiting approval (migration `0009_approvals`).
    approvalRound: integer('approval_round').notNull().default(0),
    submission: jsonb('submission').$type<StoredSubmission>(),
    approvalPlan: jsonb('approval_plan').$type<ApprovalPlan>(),
    awaitingRole: text('awaiting_role'),
    // CS-5: the source of a derived change-set, set on insert and fixed by the identity-column
    // guard of migration `0011_derived_change_sets`; NULL for a change-set prepared by a tool call.
    derivedFrom: uuid('derived_from').references((): AnyPgColumn => changeSet.id),
    // EXE-8 rollback (migration `0012_rollback`): the window is written once by the workflow; the
    // request columns are written once, together with the move into `rolling_back`.
    rollbackUntil: timestamp('rollback_until', { withTimezone: true }),
    rollbackRequestedAt: timestamp('rollback_requested_at', { withTimezone: true }),
    rollbackActor: text('rollback_actor'),
    rollbackCorrelationId: text('rollback_correlation_id'),
    rollbackClientId: text('rollback_client_id'),
    // EXE-12 verify-after (migration `0016_verification`): the first look and the deadline, written once
    // when verification begins, and the end, written once when it finishes (each fixed by the guard).
    verificationFirstAt: timestamp('verification_first_at', { withTimezone: true }),
    verificationUntil: timestamp('verification_until', { withTimezone: true }),
    verificationFinishedAt: timestamp('verification_finished_at', { withTimezone: true }),
    // CS-9, EXE-13 (migration `0017_plans`): the plan and the 1-based step, both set or both NULL, unique per plan;
    // written by createPlan and the derive handover only, while the row is `preparing` or `prepared` (the guard).
    planId: uuid('plan_id').references(() => plan.id),
    planStep: integer('plan_step'),
    // PRC-6 (migration `0019_process_runs`): the process run and the 0-based step position, both set or both NULL,
    // unique per run, never together with a plan; written at creation and by the derive handover only (the guard).
    processRunId: uuid('process_run_id').references(() => processRun.id),
    processStep: integer('process_step'),
  },
  (t) => [
    index('change_set_requester_created_at_idx').on(t.requester, t.createdAt),
    index('change_set_status_awaiting_role_idx').on(t.status, t.awaitingRole),
    index('change_set_requester_status_idx').on(t.requester, t.status),
    index('change_set_requester_execution_started_at_idx').on(t.requester, t.executionStartedAt),
    // RPT-7: the change-sets of a time window, by time.
    index('change_set_created_at_idx').on(t.createdAt, t.id),
    check(
      'change_set_status_check',
      sql`${t.status} IN ('preparing', 'prepared', 'pending_approval', 'approved', 'executing', 'completed', 'completed_with_errors', 'failed', 'rejected', 'expired', 'cancelled', 'rolling_back', 'rolled_back')`,
    ),
    check('change_set_hash_version_check', sql`${t.hashVersion} >= 1`),
    check('change_set_action_check', sql`${t.action} IS NULL OR ${t.action} IN ('update', 'create', 'delete')`),
    check(
      'change_set_plan_check',
      sql`(${t.planId} IS NULL AND ${t.planStep} IS NULL) OR (${t.planId} IS NOT NULL AND ${t.planStep} IS NOT NULL AND ${t.planStep} >= 1)`,
    ),
    uniqueIndex('change_set_plan_step_idx').on(t.planId, t.planStep),
    check(
      'change_set_process_run_check',
      sql`(${t.processRunId} IS NULL AND ${t.processStep} IS NULL) OR (${t.processRunId} IS NOT NULL AND ${t.processStep} IS NOT NULL AND ${t.processStep} >= 0 AND ${t.planId} IS NULL)`,
    ),
    uniqueIndex('change_set_process_step_idx').on(t.processRunId, t.processStep),
  ],
);

/**
 * Items of a change-set. `target_id` is `COLLATE "C"` (set by migration
 * `0004_change_set_immutability`, drizzle-kit cannot express it), so the primary key orders
 * by code point like `compareTargetIds` and serves the keyset scans (NFR-7).
 */
export const changeItem = pgTable(
  'change_item',
  {
    changesetId: uuid('changeset_id')
      .notNull()
      .references(() => changeSet.id),
    targetId: text('target_id').notNull(),
    status: text('status').$type<ItemStatus>().notNull(),
    reason: text('reason').$type<ExclusionReason>(),
    before: jsonb('before').$type<unknown>().notNull(),
    after: jsonb('after').$type<unknown>().notNull(),
    error: text('error'),
    // EXE-8: the rollback outcome of an item this run wrote, written once (migration `0012_rollback`).
    rollbackStatus: text('rollback_status').$type<RollbackItemStatus>(),
    rollbackError: text('rollback_error'),
    // EXE-12: the verification state of a written item, NULL when never verified; the code of the first
    // failing check or a fixed verification code (never a value, SEC-3); the round of its last miss.
    verificationStatus: text('verification_status').$type<VerificationStatus>(),
    verificationCode: text('verification_code'),
    verificationRound: integer('verification_round').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.changesetId, t.targetId] }),
    check('change_item_status_check', sql`${t.status} IN ('pending', 'excluded', 'written', 'failed', 'skipped')`),
    check(
      'change_item_rollback_status_check',
      sql`${t.rollbackStatus} IS NULL OR ${t.rollbackStatus} IN ('restored', 'skipped', 'failed')`,
    ),
    check(
      'change_item_verification_status_check',
      sql`${t.verificationStatus} IS NULL OR ${t.verificationStatus} IN ('pending', 'confirmed', 'unconfirmed')`,
    ),
  ],
);

/**
 * Write batches of an execution (EXE-3). One row per batch attempt; a `done` row is frozen by
 * migration `0006_execution_guards`. `last_target` is `COLLATE "C"` (set by that migration) so it
 * compares by code point like `target_id`. `plan` holds target IDs, actions and codes, no values.
 */
export const changeBatch = pgTable(
  'change_batch',
  {
    changesetId: uuid('changeset_id')
      .notNull()
      .references(() => changeSet.id),
    batchNo: integer('batch_no').notNull(),
    attempt: integer('attempt').notNull(),
    state: text('state').$type<'open' | 'done'>().notNull(),
    targetIds: jsonb('target_ids').$type<string[]>().notNull(),
    lastTarget: text('last_target').notNull(),
    upstreamBatchId: text('upstream_batch_id'),
    plan: jsonb('plan').$type<PlanEntry[]>(),
    written: integer('written').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.changesetId, t.batchNo] }),
    check('change_batch_state_check', sql`${t.state} IN ('open', 'done')`),
  ],
);

// EXE-3, EXE-8: the batches of a rollback run, with the columns and guards of `change_batch`
// (migration `0012_rollback`).
export const changeRollbackBatch = pgTable(
  'change_rollback_batch',
  {
    changesetId: uuid('changeset_id')
      .notNull()
      .references(() => changeSet.id),
    batchNo: integer('batch_no').notNull(),
    attempt: integer('attempt').notNull(),
    state: text('state').$type<'open' | 'done'>().notNull(),
    targetIds: jsonb('target_ids').$type<string[]>().notNull(),
    lastTarget: text('last_target').notNull(),
    upstreamBatchId: text('upstream_batch_id'),
    plan: jsonb('plan').$type<PlanEntry[]>(),
    written: integer('written').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.changesetId, t.batchNo] }),
    check('change_rollback_batch_state_check', sql`${t.state} IN ('open', 'done')`),
  ],
);

/**
 * Approval decisions (APR-1, APR-3, APR-4). Append-only by the triggers of migration
 * `0009_approvals` (AUD-3). One row per decided step of a round; `hash` is the hash the approver saw.
 */
export const approval = pgTable(
  'approval',
  {
    id: uuid('id').primaryKey(),
    changesetId: uuid('changeset_id')
      .notNull()
      .references(() => changeSet.id),
    round: integer('round').notNull(),
    step: integer('step').notNull(),
    role: text('role').notNull(),
    approver: text('approver').notNull(),
    approverName: text('approver_name'),
    decision: text('decision').$type<ApprovalDecision>().notNull(),
    comment: text('comment'),
    hash: text('hash').notNull(),
    itemCount: integer('item_count').notNull(),
    channel: text('channel').$type<ApprovalChannel>().notNull(),
    authTime: timestamp('auth_time', { withTimezone: true }),
    clientId: text('client_id'),
    correlationId: text('correlation_id').notNull(),
    ts: timestamp('ts', { withTimezone: true }).notNull(),
  },
  (t) => [
    unique('approval_changeset_round_step_key').on(t.changesetId, t.round, t.step),
    // RPT-7: the decisions of a time window, by time.
    index('approval_ts_idx').on(t.ts, t.id),
    check('approval_decision_check', sql`${t.decision} IN ('approved', 'rejected', 'returned')`),
    check('approval_channel_check', sql`${t.channel} IN ('page', 'widget')`),
    check('approval_comment_length_check', sql`char_length(${t.comment}) <= 2000`),
  ],
);

/**
 * MCP Tasks (MCP-7): binds a task ID to its owner and change-set; the task state is derived from
 * the change-set. Looked up by `(task_id, owner)` so a foreign ID is indistinguishable from an unknown one.
 */
export const mcpTask = pgTable(
  'mcp_task',
  {
    taskId: uuid('task_id').primaryKey(),
    owner: text('owner').notNull(),
    clientId: text('client_id'),
    changesetId: uuid('changeset_id')
      .notNull()
      .references(() => changeSet.id),
    kind: text('kind').$type<TaskKind>().notNull(),
    tool: text('tool').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    ttlMs: integer('ttl_ms').notNull(),
  },
  (t) => [
    index('mcp_task_task_id_owner_idx').on(t.taskId, t.owner),
    check('mcp_task_kind_check', sql`${t.kind} IN ('prepare', 'execute')`),
  ],
);

/** Fixed-window counters for operation rate limits (POL-4). */
export const rateBucket = pgTable(
  'rate_bucket',
  {
    key: text('key').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    count: integer('count').notNull(),
  },
  (t) => [primaryKey({ columns: [t.key, t.windowStart] })],
);

/**
 * Notification outbox (NTF-3). Producers insert in the transaction of the event they announce;
 * one row per `(changeset_id, kind, round, step, target)`. Dispatchers claim due pending rows with
 * `FOR UPDATE SKIP LOCKED` (NFR-4). `last_error` holds a fixed code only (SEC-3).
 */
export const notificationOutbox = pgTable(
  'notification_outbox',
  {
    id: uuid('id').primaryKey(),
    kind: text('kind').$type<NotificationKind>().notNull(),
    // A row belongs to a change-set, with its round and step, or to a process run (NTF-1,
    // migration `0023_notification_outbox_runs`); `notification_outbox_owner_check` allows nothing else.
    changesetId: uuid('changeset_id').references(() => changeSet.id),
    round: integer('round'),
    step: integer('step'),
    processRunId: uuid('process_run_id').references(() => processRun.id),
    target: text('target').notNull(),
    state: text('state').$type<NotificationState>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    lastError: text('last_error').$type<NotificationError>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('notification_outbox_producer_key').on(t.changesetId, t.kind, t.round, t.step, t.target),
    // An ended run is told once per target.
    uniqueIndex('notification_outbox_run_key')
      .on(t.processRunId, t.kind, t.target)
      .where(sql`${t.processRunId} IS NOT NULL`),
    index('notification_outbox_due_idx').on(t.nextAttemptAt).where(sql`${t.state} = 'pending'`),
    check(
      'notification_outbox_kind_check',
      sql`${t.kind} IN ('approval_requested', 'approval_decided', 'execution_finished', 'rollback_result', 'run_completed', 'run_stopped')`,
    ),
    check(
      'notification_outbox_owner_check',
      sql`(${t.kind} IN ('run_completed', 'run_stopped') AND ${t.processRunId} IS NOT NULL AND ${t.changesetId} IS NULL AND ${t.round} IS NULL AND ${t.step} IS NULL) OR (${t.kind} NOT IN ('run_completed', 'run_stopped') AND ${t.processRunId} IS NULL AND ${t.changesetId} IS NOT NULL AND ${t.round} IS NOT NULL AND ${t.step} IS NOT NULL)`,
    ),
    check('notification_outbox_state_check', sql`${t.state} IN ('pending', 'sent', 'failed')`),
  ],
);

/**
 * Notices that a scheduled firing became no run (NTF-1, TRG-2), added by migration
 * `0025_trigger_notification`: an outbox of its own with the delivery columns of
 * `notification_outbox`, whose claim has no filter by kind, so an earlier worker never meets a row
 * it cannot render. One row per trigger, reason, UTC day and target. It holds no input (SEC-3).
 */
export const triggerNotification = pgTable(
  'trigger_notification',
  {
    id: uuid('id').primaryKey(),
    // Identifiers of the configuration; neither has a table to reference.
    triggerId: text('trigger_id').notNull(),
    processId: text('process_id').notNull(),
    reason: text('reason').$type<TriggerNoticeReason>().notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    target: text('target').notNull(),
    state: text('state').$type<NotificationState>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    lastError: text('last_error').$type<NotificationError>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('trigger_notification_producer_key').on(t.triggerId, t.reason, t.day, t.target),
    index('trigger_notification_due_idx').on(t.nextAttemptAt).where(sql`${t.state} = 'pending'`),
    check('trigger_notification_reason_check', sql`${t.reason} IN ('previous_run_running', 'policy_denied', 'invalid_input')`),
    check('trigger_notification_state_check', sql`${t.state} IN ('pending', 'sent', 'failed')`),
  ],
);

/**
 * Configuration revisions (CFG-4), added by migration `0014_config_revision`. One row per applied
 * or bootstrapped configuration; the active revision is the row with the highest `seq`. `files`
 * maps a path relative to the configuration directory (with `/`) to its text, and `hash` is the
 * hex configuration hash without prefix. Append-only: the migration's triggers reject UPDATE,
 * DELETE and TRUNCATE.
 */
export const configRevision = pgTable(
  'config_revision',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    id: uuid('id').notNull().unique(),
    hash: text('hash').notNull(),
    files: jsonb('files').$type<Record<string, string>>().notNull(),
    source: text('source').$type<ConfigRevisionSource>().notNull(),
    actor: text('actor').notNull(),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
    summary: jsonb('summary').$type<ConfigRevisionSummary>().notNull(),
  },
  (t) => [
    check('config_revision_hash_check', sql`${t.hash} ~ '^[0-9a-f]{64}$'`),
    check('config_revision_source_check', sql`${t.source} IN ('apply', 'bootstrap')`),
  ],
);

/** The files a change-set carries, by JSON pointer into its arguments (CS-10). Insert-only (migration `0018_staged_files`). */
export const changeSetFile = pgTable(
  'change_set_file',
  {
    changeSetId: uuid('change_set_id')
      .notNull()
      .references(() => changeSet.id),
    pointer: text('pointer').notNull(),
    fileId: uuid('file_id')
      .notNull()
      .references(() => stagedFile.id),
  },
  (t) => [primaryKey({ columns: [t.changeSetId, t.pointer] }), index('change_set_file_file_id_idx').on(t.fileId)],
);
