// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { LoadedConfiguration, NotificationConfig } from '@mandate/config';
import {
  afterFailure,
  NOTIFICATION_CLAIM_LIMIT,
  NOTIFICATION_DISPATCH_INTERVAL_MS,
  NOTIFICATION_LEASE_MS,
  isRunNotification,
  notificationAuditEvent,
  renderNotification,
  renderRunNotification,
  renderTriggerNotice,
  TRIGGER_NOTICE_KIND,
  triggerNoticeAuditEvent,
  type AuditEventInput,
  type ChangeSetNotificationRow,
  type ChangeSetRecord,
  type ChangeSetRepository,
  type NotificationDeliveries,
  type NotificationError,
  type NotificationOutbox,
  type NotificationRow,
  type NotificationRowBase,
  type ProcessRunRepository,
  type RenderedNotification,
  type RenderInput,
  type RunNotificationRow,
  type TriggerNoticeRow,
} from '@mandate/core';
import type { Logger } from 'pino';
import type { EmailSender, SendOutcome, WebhookSender, WebhookTarget } from './senders.js';

export interface DispatcherDeps {
  readonly outbox: NotificationOutbox;
  /** NTF-1: the notices about firings that became no run; claimed beside `outbox` in every pass. */
  readonly notices: NotificationDeliveries<TriggerNoticeRow>;
  readonly repository: Pick<ChangeSetRepository, 'get' | 'approvals'>;
  /** NTF-1: the run a row of an ended run names, and the run a change-set is a step of. */
  readonly runs: Pick<ProcessRunRepository, 'get' | 'steps'>;
  readonly configuration: () => LoadedConfiguration;
  /** Absent when `MANDATE_SMTP_URL` is not set: e-mail rows fail with `channel_unconfigured`. */
  readonly email?: EmailSender;
  readonly webhook: WebhookSender;
  /** Origin without trailing slash. */
  readonly publicUrl: string;
  readonly newId: () => string;
  readonly now: () => Date;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** Pause between passes; default NOTIFICATION_DISPATCH_INTERVAL_MS. */
  readonly intervalMs?: number;
}

export interface PassResult {
  readonly claimed: number;
  readonly sent: number;
  readonly retried: number;
  readonly failed: number;
}

export interface NotificationDispatcher {
  /** One claim of each outbox and the concurrent sends; never throws (store errors are logged with a fixed message). */
  runOnce(): Promise<PassResult>;
  /** Loops runOnce every intervalMs until stop() resolves after the running pass. */
  start(): { stop(): Promise<void> };
}

type WebhookConfig = Extract<NotificationConfig, { kind: 'webhook' }>;

/** The configured webhook notification as the sender takes it (ruling N6). */
export function webhookTargetOf(n: WebhookConfig): WebhookTarget {
  return {
    id: n.id,
    urlCredentialRef: n.url_credential_ref,
    allowedHosts: n.allowed_hosts ?? [],
    allowPrivateNetwork: n.allow_private_network,
  };
}

/** What became of one row; `lease_lost` when the mark was fenced (another dispatcher re-claimed it). */
type RowOutcome = 'sent' | 'retried' | 'failed' | 'lease_lost';

const fail = (error: NotificationError): SendOutcome => ({ ok: false, error });

/** What a row says, and the correlation ID of what it is about. */
interface Told {
  readonly rendered: RenderedNotification;
  readonly correlationId: string;
}

/** An outbox and what its rows are about; delivery, retries and marks are the same for all. */
interface Source<Row extends NotificationRowBase> {
  readonly outbox: NotificationDeliveries<Row>;
  /** Logged when the claim fails; nothing of the store's own message is (SEC-3). */
  readonly claimFailed: string;
  kindOf(row: Row): string;
  /** Undefined when what the row is about cannot be read. */
  tell(row: Row, configuration: LoadedConfiguration): Promise<Told | undefined>;
  /** The correlation ID of the audit event when delivery did not come to know it. */
  correlationOf(row: Row): Promise<string>;
  auditEvent(input: { id: string; row: Row; outcome: 'sent' | 'failed'; error?: NotificationError; correlationId: string }): AuditEventInput;
}

/**
 * NTF-3 delivery beside the Temporal worker: claims due outbox rows under a lease, sends all rows
 * of a claim concurrently (so a claim never outlives its lease, NFR-4), and records the outcome
 * through the fenced marks. It never touches the state of a change-set or of a process run. Errors reach logs, audit and the
 * outbox only as the fixed codes (SEC-3).
 */
export function createNotificationDispatcher(deps: DispatcherDeps): NotificationDispatcher {
  const intervalMs = deps.intervalMs ?? NOTIFICATION_DISPATCH_INTERVAL_MS;

  /** NTF-1: that a run ended. The title is the one the run was started with; nothing of its input is read. */
  async function ofRun(row: RunNotificationRow): Promise<Told | undefined> {
    const run = await deps.runs.get(row.processRunId);
    if (run === undefined) return undefined;
    const steps = await deps.runs.steps(run.id);
    return { rendered: renderRunNotification({ run, steps, publicUrl: deps.publicUrl }), correlationId: run.correlationId };
  }

  /** NTF-2: for a change-set that is a step of a run, the process and the step; nothing when the run cannot be read. */
  async function stepOf(changeset: ChangeSetRecord): Promise<RenderInput['run']> {
    if (changeset.processRun === undefined) return undefined;
    const run = await deps.runs.get(changeset.processRun.id);
    return run === undefined ? undefined : { title: run.definition.title, position: changeset.processRun.position, of: run.definition.steps.length };
  }

  async function ofChangeSet(row: ChangeSetNotificationRow, configuration: LoadedConfiguration): Promise<Told | undefined> {
    const changeset = await deps.repository.get(row.changesetId);
    if (changeset === undefined) return undefined;
    const decision =
      row.kind === 'approval_decided'
        ? (await deps.repository.approvals(row.changesetId, row.round)).find((a) => a.step === row.step)
        : undefined;
    const title = configuration.policy.operations.find((o) => o.id === changeset.operation)?.title;
    const run = await stepOf(changeset);
    const rendered = renderNotification({
      row,
      changeset,
      publicUrl: deps.publicUrl,
      ...(title === undefined ? {} : { operationTitle: title }),
      ...(decision === undefined ? {} : { decision }),
      ...(run === undefined ? {} : { run }),
    });
    return { rendered, correlationId: changeset.correlationId };
  }

  /** The change-sets and the runs. */
  const notifications: Source<NotificationRow> = {
    outbox: deps.outbox,
    claimFailed: 'notification claim failed',
    kindOf: (row) => row.kind,
    tell: (row, configuration) => (isRunNotification(row) ? ofRun(row) : ofChangeSet(row, configuration)),
    correlationOf: async (row) => {
      const stored = isRunNotification(row) ? await deps.runs.get(row.processRunId) : await deps.repository.get(row.changesetId);
      // The outbox references the change-set or the run, so it exists; the row ID keeps the event traceable otherwise.
      return stored?.correlationId ?? row.id;
    },
    auditEvent: notificationAuditEvent,
  };

  /**
   * NTF-1, TRG-2: the firings that became no run. Many firings stand behind one notice, so its
   * events carry a correlation ID of their own. A process a reload removed is named by its ID.
   */
  const notices: Source<TriggerNoticeRow> = {
    outbox: deps.notices,
    claimFailed: 'trigger notification claim failed',
    kindOf: () => TRIGGER_NOTICE_KIND,
    tell: (row, configuration) =>
      Promise.resolve({
        rendered: renderTriggerNotice(row, { processTitle: configuration.processes.get(row.processId)?.title ?? row.processId, publicUrl: deps.publicUrl }),
        correlationId: deps.newId(),
      }),
    correlationOf: () => Promise.resolve(deps.newId()),
    auditEvent: triggerNoticeAuditEvent,
  };

  /** Renders and sends one row; any throw (store, render, sender) is `internal`. */
  async function deliver<Row extends NotificationRowBase>(source: Source<Row>, row: Row): Promise<{ outcome: SendOutcome; correlationId?: string }> {
    try {
      const configuration = deps.configuration();
      const target = configuration.notifications.find((n) => n.id === row.target);
      if (target === undefined) return { outcome: fail('target_unknown') };
      const told = await source.tell(row, configuration);
      if (told === undefined) return { outcome: fail('internal') };
      const { rendered, correlationId } = told;
      if (target.kind === 'email') {
        if (deps.email === undefined) return { outcome: fail('channel_unconfigured'), correlationId };
        return { outcome: await deps.email.send({ to: target.to, subject: rendered.subject, text: rendered.text }), correlationId };
      }
      return { outcome: await deps.webhook.send(webhookTargetOf(target), rendered.text), correlationId };
    } catch {
      // The thrown text may carry the URL, a recipient or the server's reply; only the code is kept.
      return { outcome: fail('internal') };
    }
  }

  async function record<Row extends NotificationRowBase>(source: Source<Row>, row: Row, delivered: { outcome: SendOutcome; correlationId?: string }): Promise<RowOutcome> {
    const attempt = row.attempts;
    const { outcome } = delivered;
    if (outcome.ok) {
      const audit = source.auditEvent({
        id: deps.newId(),
        row,
        outcome: 'sent',
        correlationId: delivered.correlationId ?? (await source.correlationOf(row)),
      });
      return (await source.outbox.markSent({ id: row.id, attempt, now: deps.now(), audit })) ? 'sent' : 'lease_lost';
    }
    const next = afterFailure(attempt);
    if (next.kind === 'retry') {
      const nextAttemptAt = new Date(deps.now().getTime() + next.delayMs);
      return (await source.outbox.markRetry({ id: row.id, attempt, error: outcome.error, nextAttemptAt })) ? 'retried' : 'lease_lost';
    }
    const audit = source.auditEvent({
      id: deps.newId(),
      row,
      outcome: 'failed',
      error: outcome.error,
      correlationId: delivered.correlationId ?? (await source.correlationOf(row)),
    });
    return (await source.outbox.markFailed({ id: row.id, attempt, error: outcome.error, audit })) ? 'failed' : 'lease_lost';
  }

  async function handle<Row extends NotificationRowBase>(source: Source<Row>, row: Row): Promise<RowOutcome | undefined> {
    const delivered = await deliver(source, row);
    const error = delivered.outcome.ok ? undefined : delivered.outcome.error;
    let outcome: RowOutcome;
    try {
      outcome = await record(source, row, delivered);
    } catch {
      // The lease runs out and the row is claimed again; the store's message can name the database.
      deps.logger.error({ notification: row.id }, 'notification mark failed');
      return undefined;
    }
    deps.logger.info(
      {
        notification: row.id,
        kind: source.kindOf(row),
        target: row.target,
        attempts: row.attempts,
        outcome,
        ...(error === undefined ? {} : { error }),
      },
      'notification attempt',
    );
    return outcome;
  }

  /** One claim and its sends. A claim that fails is logged and yields nothing. */
  async function passOf<Row extends NotificationRowBase>(source: Source<Row>): Promise<readonly (RowOutcome | undefined)[]> {
    let rows: readonly Row[];
    try {
      rows = await source.outbox.claim({ now: deps.now(), limit: NOTIFICATION_CLAIM_LIMIT, leaseMs: NOTIFICATION_LEASE_MS });
    } catch {
      deps.logger.error({}, source.claimFailed);
      return [];
    }
    // All rows at once: 20 sequential sends of up to 10 s each would outlive the 120 s lease (NFR-4).
    return Promise.all(rows.map((row) => handle(source, row)));
  }

  async function runOnce(): Promise<PassResult> {
    // Side by side: a claim that fails or is slow holds up nothing of the other outbox in this pass. The next pass
    // starts when both are done, so an outbox that hangs holds up the passes of both.
    const outcomes = (await Promise.all([passOf(notifications), passOf(notices)])).flat();
    const count = (o: RowOutcome): number => outcomes.filter((x) => x === o).length;
    return { claimed: outcomes.length, sent: count('sent'), retried: count('retried'), failed: count('failed') };
  }

  function start(): { stop(): Promise<void> } {
    // An object, so the loop re-reads the flag that stop() sets across the awaits.
    const state: { stopping: boolean; timer?: ReturnType<typeof setTimeout>; wake?: () => void } = { stopping: false };
    const pause = (): Promise<void> =>
      new Promise<void>((resolve) => {
        state.wake = resolve;
        state.timer = setTimeout(resolve, intervalMs);
      });
    const loop = (async () => {
      do {
        await runOnce();
        if (!state.stopping) await pause();
      } while (!state.stopping);
    })();
    return {
      async stop() {
        state.stopping = true;
        clearTimeout(state.timer);
        state.wake?.();
        await loop;
      },
    };
  }

  return { runOnce, start };
}
