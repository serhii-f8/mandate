// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import type { LoadedConfiguration, NotificationConfig } from '@mandate/config';
import { isRunNotification, renderNotification, type ChangeSetRecord, type NewNotification, type NotificationOutbox, type NotificationRow, type ProcessRun, type TriggerNoticeReason } from '@mandate/core';
import { contractRun, InMemoryChangeSetRepository, InMemoryProcessRunRepository, InMemoryTriggerNotificationOutbox, recordApproval, runEvent, submitChangeSet } from '@mandate/testing';
import type { Logger } from 'pino';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrepared } from '../../test/support/changesets.js';
import { testConfiguration, WRITE_OPERATION } from '../../test/support/configuration.js';
import { createNotificationDispatcher, type DispatcherDeps } from './dispatcher.js';
import type { EmailSender, SendOutcome, WebhookSender, WebhookTarget } from './senders.js';

const PUBLIC_URL = 'http://mandate.example.test';
const RECIPIENT = 'ops-team@example.test';
const OPERATION_TITLE = 'Update product content';

const MAIL: NotificationConfig = { id: 'ops-mail', kind: 'email', to: [RECIPIENT] };
const HOOK: NotificationConfig = {
  id: 'team-chat',
  kind: 'webhook',
  url_credential_ref: 'chat-hook',
  allowed_hosts: ['hooks.example.test'],
  allow_private_network: false,
};

interface LogLine {
  readonly level: 'info' | 'warn' | 'error';
  readonly obj: unknown;
  readonly msg: unknown;
}

class RecordingEmail implements EmailSender {
  readonly calls: { to: readonly string[]; subject: string; text: string }[] = [];
  answer: () => Promise<SendOutcome> = () => Promise.resolve({ ok: true });
  send(mail: { to: readonly string[]; subject: string; text: string }): Promise<SendOutcome> {
    this.calls.push(mail);
    return this.answer();
  }
  close(): void {
    // nothing to close
  }
}

class RecordingWebhook implements WebhookSender {
  readonly calls: { target: WebhookTarget; text: string }[] = [];
  answer: () => Promise<SendOutcome> = () => Promise.resolve({ ok: true });
  send(target: WebhookTarget, text: string): Promise<SendOutcome> {
    this.calls.push({ target, text });
    return this.answer();
  }
}

let base: LoadedConfiguration;
let repository: InMemoryChangeSetRepository;
let runs: InMemoryProcessRunRepository;
let notices: InMemoryTriggerNotificationOutbox;
let email: RecordingEmail;
let webhook: RecordingWebhook;
let lines: LogLine[];
let clock: Date;
let configuration: LoadedConfiguration;

function withNotifications(notifications: readonly NotificationConfig[]): LoadedConfiguration {
  return {
    ...base,
    notifications,
    policy: {
      ...base.policy,
      operations: base.policy.operations.map((o) => (o.id === WRITE_OPERATION ? { ...o, title: OPERATION_TITLE } : o)),
    },
  };
}

function recordingLogger(): Pick<Logger, 'info' | 'warn' | 'error'> {
  const at = (level: LogLine['level']) => (obj: unknown, msg?: unknown) => {
    lines.push({ level, obj, msg });
  };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

function deps(overrides: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    outbox: repository.outbox,
    notices,
    repository,
    runs,
    configuration: () => configuration,
    email,
    webhook,
    publicUrl: PUBLIC_URL,
    newId: randomUUID,
    now: () => clock,
    logger: recordingLogger(),
    ...overrides,
  };
}

function dispatcher(overrides: Partial<DispatcherDeps> = {}) {
  return createNotificationDispatcher(deps(overrides));
}

/** A prepared change-set with one queued `execution_finished` row per target, due at `clock`. */
async function queued(targets: readonly string[]): Promise<ChangeSetRecord> {
  const cs = await createPrepared(repository, 1);
  const rows: NewNotification[] = targets.map((target) => ({ kind: 'execution_finished', round: 0, step: 0, target }));
  repository.outbox.enqueue(cs.id, rows, clock);
  return cs;
}

function rowsOf(changesetId: string): NotificationRow[] {
  return repository.outbox.all().filter((r) => !isRunNotification(r) && r.changesetId === changesetId);
}

/** The outbox with some methods replaced. */
function delegating(outbox: NotificationOutbox, overrides: Partial<NotificationOutbox>): NotificationOutbox {
  return {
    claim: (req) => outbox.claim(req),
    markSent: (req) => outbox.markSent(req),
    markRetry: (req) => outbox.markRetry(req),
    markFailed: (req) => outbox.markFailed(req),
    listFor: (id) => outbox.listFor(id),
    listForRun: (id) => outbox.listForRun(id),
    ...overrides,
  };
}

function only(changesetId: string): NotificationRow {
  const [row, ...rest] = rowsOf(changesetId);
  if (row === undefined || rest.length > 0) throw new Error('expected exactly one row');
  return row;
}

beforeAll(async () => {
  base = await testConfiguration();
});

beforeEach(() => {
  repository = new InMemoryChangeSetRepository();
  // One outbox for both, as the one table.
  runs = new InMemoryProcessRunRepository(repository.audit, { outbox: repository.outbox, now: () => clock });
  notices = new InMemoryTriggerNotificationOutbox(repository.audit);
  email = new RecordingEmail();
  webhook = new RecordingWebhook();
  lines = [];
  clock = new Date('2026-11-18T10:00:00.000Z');
  configuration = withNotifications([MAIL, HOOK]);
});

describe('NTF-3 notification dispatcher', () => {
  it('NTF-1 runOnce renders and sends a due row by email and marks it sent with notification.sent', async () => {
    const cs = await queued(['ops-mail']);
    await expect(dispatcher().runOnce()).resolves.toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 });

    const stored = await repository.get(cs.id);
    if (stored === undefined) throw new Error('change-set missing');
    const expected = renderNotification({
      row: { kind: 'execution_finished', round: 0, step: 0 },
      changeset: stored,
      operationTitle: OPERATION_TITLE,
      publicUrl: PUBLIC_URL,
    });
    expect(email.calls).toEqual([{ to: [RECIPIENT], subject: expected.subject, text: expected.text }]);
    expect(only(cs.id)).toMatchObject({ state: 'sent', attempts: 1 });
    const audit = repository.audit.events.filter((e) => e.action.startsWith('notification.'));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'notification.sent',
      actor: 'system',
      subject: 'ops-mail',
      outcome: 'ok',
      changesetId: cs.id,
      correlationId: cs.correlationId,
      details: { kind: 'execution_finished', target: 'ops-mail', attempts: 1 },
    });
    expect(lines).toContainEqual({
      level: 'info',
      obj: { notification: only(cs.id).id, kind: 'execution_finished', target: 'ops-mail', attempts: 1, outcome: 'sent' },
      msg: 'notification attempt',
    });
  });

  it('NTF-1 a webhook row is sent with the configured target mapped to WebhookTarget', async () => {
    configuration = withNotifications([MAIL, HOOK, { id: 'bare-hook', kind: 'webhook', url_credential_ref: 'bare', allow_private_network: false }]);
    const cs = await queued(['team-chat', 'bare-hook']);
    await expect(dispatcher().runOnce()).resolves.toMatchObject({ claimed: 2, sent: 2 });
    const stored = await repository.get(cs.id);
    if (stored === undefined) throw new Error('change-set missing');
    const { text } = renderNotification({ row: { kind: 'execution_finished', round: 0, step: 0 }, changeset: stored, operationTitle: OPERATION_TITLE, publicUrl: PUBLIC_URL });
    expect(webhook.calls.map((c) => c.target).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'bare-hook', urlCredentialRef: 'bare', allowedHosts: [], allowPrivateNetwork: false },
      { id: 'team-chat', urlCredentialRef: 'chat-hook', allowedHosts: ['hooks.example.test'], allowPrivateNetwork: false },
    ]);
    expect(webhook.calls.map((c) => c.text)).toEqual([text, text]);
    expect(email.calls).toEqual([]);
  });

  it('NTF-1 approval_decided renders the decision of its round and step', async () => {
    const prepared = await createPrepared(repository, 1);
    const pending = await submitChangeSet(repository, prepared, { steps: ['lead', 'owner'] });
    const afterFirst = await recordApproval(repository, pending, { approver: 'carol' });
    await recordApproval(repository, afterFirst, { approver: 'dave', decision: 'rejected' });
    repository.outbox.enqueue(prepared.id, [{ kind: 'approval_decided', round: 1, step: 2, target: 'ops-mail' }], clock);

    await expect(dispatcher().runOnce()).resolves.toMatchObject({ sent: 1 });
    expect(email.calls[0]?.text).toContain('was rejected by dave at step 2.');
  });

  it('NTF-3 a failing channel is retried on the schedule and fails after 8 attempts', async () => {
    webhook.answer = () => Promise.resolve({ ok: false, error: 'http_status' });
    const cs = await queued(['team-chat']);
    const statusBefore = (await repository.get(cs.id))?.status;
    const gaps: number[] = [];
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      clock = only(cs.id).nextAttemptAt;
      await dispatcher().runOnce();
      const row = only(cs.id);
      if (row.state === 'pending') gaps.push(row.nextAttemptAt.getTime() - clock.getTime());
    }
    expect(gaps).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000]);
    expect(webhook.calls).toHaveLength(8);
    expect(only(cs.id)).toMatchObject({ state: 'failed', attempts: 8, lastError: 'http_status' });
    const audit = repository.audit.events.filter((e) => e.action.startsWith('notification.'));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'notification.failed',
      outcome: 'error',
      details: { kind: 'execution_finished', target: 'team-chat', attempts: 8, error: 'http_status' },
    });
    expect((await repository.get(cs.id))?.status).toBe(statusBefore);
  });

  it('NTF-3 email rows fail with channel_unconfigured without an SMTP sender', async () => {
    const cs = await queued(['ops-mail']);
    const { email: _omitted, ...withoutEmail } = deps(); // eslint-disable-line @typescript-eslint/no-unused-vars -- no SMTP sender configured
    await expect(createNotificationDispatcher(withoutEmail).runOnce()).resolves.toEqual({ claimed: 1, sent: 0, retried: 1, failed: 0 });
    expect(only(cs.id)).toMatchObject({ state: 'pending', attempts: 1, lastError: 'channel_unconfigured' });
    expect(email.calls).toEqual([]);
  });

  it('NTF-3 a target removed by a reload fails target_unknown and other rows are still sent', async () => {
    const cs = await queued(['ops-mail', 'team-chat']);
    configuration = withNotifications([MAIL]);
    await expect(dispatcher().runOnce()).resolves.toEqual({ claimed: 2, sent: 1, retried: 1, failed: 0 });
    const byTarget = Object.fromEntries(rowsOf(cs.id).map((r) => [r.target, r]));
    expect(byTarget['ops-mail']).toMatchObject({ state: 'sent' });
    expect(byTarget['team-chat']).toMatchObject({ state: 'pending', lastError: 'target_unknown' });
    expect(webhook.calls).toEqual([]);
  });

  it('NTF-3 a sender that throws becomes internal and runOnce resolves', async () => {
    webhook.answer = () => Promise.reject(new Error(`boom ${RECIPIENT}`));
    const cs = await queued(['team-chat']);
    await expect(dispatcher().runOnce()).resolves.toEqual({ claimed: 1, sent: 0, retried: 1, failed: 0 });
    expect(only(cs.id)).toMatchObject({ state: 'pending', lastError: 'internal' });
    expect(JSON.stringify(lines)).not.toContain('boom');
  });

  it('NTF-3 a store failure is logged with a fixed message and runOnce resolves', async () => {
    const failing = delegating(repository.outbox, { claim: () => Promise.reject(new Error('connection lost to db.internal')) });
    await expect(dispatcher({ outbox: failing }).runOnce()).resolves.toEqual({ claimed: 0, sent: 0, retried: 0, failed: 0 });
    expect(lines).toEqual([{ level: 'error', obj: {}, msg: 'notification claim failed' }]);
  });

  it('NFR-4 the rows of one claim are sent concurrently', async () => {
    let inFlight = 0;
    let peak = 0;
    let open: () => void = () => undefined; // replaced synchronously by the Promise executor
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    webhook.answer = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await gate;
      inFlight -= 1;
      return { ok: true };
    };
    for (let i = 0; i < 5; i += 1) await queued(['team-chat']);
    const pass = dispatcher().runOnce();
    try {
      await vi.waitFor(() => {
        expect(inFlight).toBe(5);
      });
    } finally {
      open();
    }
    await expect(pass).resolves.toEqual({ claimed: 5, sent: 5, retried: 0, failed: 0 });
    expect(peak).toBe(5);
  });

  it('SEC-3 no log line or audit row carries the rendered text, the recipients or the webhook URL', async () => {
    const hookUrl = 'https://hooks.example.test/services/T000/B000/SECRETPART';
    webhook.answer = () => Promise.reject(new Error(`request to ${hookUrl} failed`));
    email.answer = () => Promise.reject(new Error(`550 ${RECIPIENT} rejected`));
    const okCs = await queued(['ops-mail']);
    const failCs = await queued(['team-chat']);
    const d = dispatcher();
    await d.runOnce();
    email.answer = () => Promise.resolve({ ok: true });
    clock = new Date(clock.getTime() + 60_000);
    await d.runOnce();

    const audit = repository.audit.events;
    const stored = await repository.get(okCs.id);
    if (stored === undefined) throw new Error('change-set missing');
    const rendered = renderNotification({
      row: { kind: 'execution_finished', round: 0, step: 0 },
      changeset: stored,
      operationTitle: OPERATION_TITLE,
      publicUrl: PUBLIC_URL,
    });
    expect(only(okCs.id).state).toBe('sent');
    expect(only(failCs.id).lastError).toBe('internal');
    for (const haystack of [JSON.stringify(lines), JSON.stringify(audit)]) {
      expect(haystack).not.toContain(rendered.text);
      expect(haystack).not.toContain(rendered.subject);
      expect(haystack).not.toContain(RECIPIENT);
      expect(haystack).not.toContain(hookUrl);
      expect(haystack).not.toContain('SECRETPART');
      expect(haystack).not.toContain(PUBLIC_URL);
    }
  });

  it('NTF-3 stop() waits for the running pass and stops the loop', async () => {
    let claims = 0;
    const outbox = repository.outbox;
    const counting = delegating(outbox, {
      claim: (req) => {
        claims += 1;
        return outbox.claim(req);
      },
    });
    let open: () => void = () => undefined; // replaced synchronously by the Promise executor
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let reached = false;
    webhook.answer = async () => {
      reached = true;
      await gate;
      return { ok: true };
    };
    // Fake timers: the 10 ms interval advances on demand, so "no further pass" is not a wall-clock window.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const loop = createNotificationDispatcher(deps({ outbox: counting, intervalMs: 10 })).start();
      await vi.advanceTimersByTimeAsync(25);
      expect(claims).toBe(3);
      const cs = await queued(['team-chat']);
      await vi.advanceTimersByTimeAsync(10);
      expect(reached).toBe(true);

      let stopped = false;
      const stopping = loop.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stopped).toBe(false);
      expect(only(cs.id).state).toBe('pending');
      open();
      await stopping;
      expect(only(cs.id).state).toBe('sent');

      const after = claims;
      const later = await queued(['team-chat']);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(claims).toBe(after);
      expect(only(later.id).state).toBe('pending');
    } finally {
      open();
      vi.useRealTimers();
    }
  });
});

describe('NTF-1 the dispatcher tells that a process run ended', () => {
  const INPUT_MARKER = 'zz-run-input';

  /** A run of the contract's two-step process, ended as asked, with one queued row per target. */
  async function ended(how: 'completed' | 'stopped' | 'cancelled', targets: readonly string[]): Promise<ProcessRun> {
    const run = { ...contractRun(), input: { milestone: INPUT_MARKER } };
    await runs.create(run, runEvent(run, 'process.started'));
    if (how === 'stopped') {
      await runs.end(run.id, 'stopped', 'requirement_failed', runEvent(run, 'process.ended'), { stepId: 'open', from: ['pending'], change: { status: 'stopped', code: 'issues_still_open' } }, targets);
    } else {
      await runs.end(run.id, how, undefined, runEvent(run, 'process.ended'), undefined, targets);
    }
    return run;
  }

  it('NTF-1 NTF-2 a stopped run is told by e-mail: the process, the stop code, the step and the address of the run page; the audit row names the run', async () => {
    const run = await ended('stopped', ['ops-mail']);
    await expect(dispatcher().runOnce()).resolves.toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 });
    expect(email.calls).toEqual([
      {
        to: [RECIPIENT],
        subject: 'Close a release: stopped (requirement_failed) at step open',
        text: `Process run ${run.id} of Close a release stopped (requirement_failed) at step open. ${PUBLIC_URL}/app/processes/${run.id}`,
      },
    ]);
    expect(await repository.outbox.listForRun(run.id)).toEqual([expect.objectContaining({ kind: 'run_stopped', state: 'sent', attempts: 1 })]);
    const audit = repository.audit.events.filter((e) => e.action.startsWith('notification.'));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'notification.sent', subject: 'ops-mail', outcome: 'ok', correlationId: run.correlationId, details: { kind: 'run_stopped', target: 'ops-mail', attempts: 1, run_id: run.id } });
    expect(audit[0]).not.toHaveProperty('changesetId');
    // SEC-3: nothing of the input, in the message or in a log line.
    expect(JSON.stringify([email.calls, lines])).not.toContain(INPUT_MARKER);
  });

  it('NTF-1 a completed and a cancelled run are told by webhook', async () => {
    const completed = await ended('completed', ['team-chat']);
    const cancelled = await ended('cancelled', ['team-chat']);
    await expect(dispatcher().runOnce()).resolves.toMatchObject({ claimed: 2, sent: 2 });
    expect(webhook.calls.map((c) => c.text).sort()).toEqual(
      [`Process run ${completed.id} of Close a release completed. ${PUBLIC_URL}/app/processes/${completed.id}`, `Process run ${cancelled.id} of Close a release was cancelled. ${PUBLIC_URL}/app/processes/${cancelled.id}`].sort(),
    );
  });

  it('NTF-3 a channel that fails is tried again on the schedule and the run is not touched', async () => {
    const run = await ended('completed', ['team-chat']);
    const before = await runs.get(run.id);
    webhook.answer = () => Promise.resolve({ ok: false, error: 'http_status' });
    await expect(dispatcher().runOnce()).resolves.toEqual({ claimed: 1, sent: 0, retried: 1, failed: 0 });
    expect(await repository.outbox.listForRun(run.id)).toEqual([expect.objectContaining({ state: 'pending', attempts: 1, lastError: 'http_status', nextAttemptAt: new Date(clock.getTime() + 30_000) })]);
    webhook.answer = () => Promise.resolve({ ok: true });
    clock = new Date(clock.getTime() + 30_000);
    await expect(dispatcher().runOnce()).resolves.toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 });
    expect(await runs.get(run.id)).toEqual(before);
    expect(repository.audit.events.filter((e) => e.action.startsWith('notification.')).map((e) => e.action)).toEqual(['notification.sent']);
  });

  it('NTF-3 a row whose run cannot be read is retried as internal, and a target that is gone fails target_unknown', async () => {
    const run = await ended('completed', ['team-chat', 'removed-channel']);
    await expect(dispatcher({ runs: { get: () => Promise.resolve(undefined), steps: () => Promise.resolve([]) } }).runOnce()).resolves.toEqual({ claimed: 2, sent: 0, retried: 2, failed: 0 });
    expect((await repository.outbox.listForRun(run.id)).map((row) => [row.target, row.lastError])).toEqual([
      ['removed-channel', 'target_unknown'],
      ['team-chat', 'internal'],
    ]);
    expect(webhook.calls).toEqual([]);
  });
});

describe('NTF-2 the dispatcher says which step of which process a change-set is', () => {
  it('NTF-2 execution_finished of a step of a run adds the process title and "step N of M"; a run that cannot be read leaves the text as it was', async () => {
    const run = contractRun();
    await runs.create(run, runEvent(run, 'process.started'));
    const cs = await queued(['ops-mail']);
    const asStep = { get: async (id: string) => { const stored = await repository.get(id); return stored === undefined ? undefined : { ...stored, processRun: { id: run.id, position: 1 } }; }, approvals: repository.approvals.bind(repository) };
    await dispatcher({ repository: asStep }).runOnce();
    expect(email.calls.map((c) => c.text)).toEqual([expect.stringContaining(`skipped. Close a release, step 2 of 2. ${PUBLIC_URL}/app/changesets/${cs.id}`)]);

    email.calls.length = 0;
    await queued(['ops-mail']);
    await dispatcher({ repository: asStep, runs: { get: () => Promise.resolve(undefined), steps: () => Promise.resolve([]) } }).runOnce();
    expect(email.calls).toHaveLength(1);
    expect(email.calls[0]?.text).not.toContain('step 2 of 2');
  });
});

describe('NTF-1 TRG-2 the dispatcher tells that a scheduled start did not happen', () => {
  const TITLE = 'Close a release';

  /** The process of the run contract, so that its title can be read; `configuration` is what the dispatcher sees. */
  function withProcess(): void {
    const { definition } = contractRun();
    configuration = { ...configuration, processes: new Map([['release.close', { ...definition, title: TITLE }]]) };
  }

  const queue = (targets: readonly string[], reason: TriggerNoticeReason = 'previous_run_running'): Promise<number> =>
    notices.queue({ triggerId: 'nightly', processId: 'release.close', reason, now: clock, targets, newId: randomUUID });

  it('NTF-1 NTF-2 a notice is sent by e-mail and by webhook, and each audit row is about the trigger with a correlation ID of its own', async () => {
    withProcess();
    await queue(['ops-mail', 'team-chat']);
    await expect(dispatcher().runOnce()).resolves.toEqual({ claimed: 2, sent: 2, retried: 0, failed: 0 });
    const text = `Scheduled start of "${TITLE}" (nightly) did not happen: its previous run is still running (previous_run_running). ${PUBLIC_URL}/app/processes`;
    expect(email.calls).toEqual([{ to: [RECIPIENT], subject: `${TITLE}: scheduled start did not happen (previous_run_running)`, text }]);
    expect(webhook.calls.map((c) => c.text)).toEqual([text]);
    expect(notices.all().map((row) => [row.state, row.attempts])).toEqual([['sent', 1], ['sent', 1]]);
    const audit = repository.audit.events.filter((e) => e.action.startsWith('notification.'));
    expect(audit).toHaveLength(2);
    for (const event of audit) {
      expect(event).toMatchObject({ action: 'notification.sent', actor: 'system', subject: 'nightly', outcome: 'ok', details: { kind: 'trigger_not_started', process: 'release.close', reason: 'previous_run_running', attempts: 1 } });
      expect(event).not.toHaveProperty('changesetId');
    }
    expect(new Set(audit.map((e) => e.correlationId)).size).toBe(2);
    expect(lines.map((l) => [l.level, l.msg])).toEqual([['info', 'notification attempt'], ['info', 'notification attempt']]);
    expect(lines[0]?.obj).toMatchObject({ kind: 'trigger_not_started', attempts: 1, outcome: 'sent' });
  });

  it('NTF-3 a notice is retried on the schedule of every notification and fails after 8 attempts', async () => {
    withProcess();
    webhook.answer = () => Promise.resolve({ ok: false, error: 'http_status' });
    await queue(['team-chat']);
    const gaps: number[] = [];
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const due = notices.all()[0]?.nextAttemptAt;
      if (due === undefined) throw new Error('row missing');
      clock = due;
      await dispatcher().runOnce();
      const row = notices.all()[0];
      if (row?.state === 'pending') gaps.push(row.nextAttemptAt.getTime() - clock.getTime());
    }
    expect(gaps).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000]);
    expect(notices.all()).toMatchObject([{ state: 'failed', attempts: 8, lastError: 'http_status' }]);
    expect(repository.audit.events.filter((e) => e.action.startsWith('notification.'))).toMatchObject([{ action: 'notification.failed', subject: 'nightly', outcome: 'error', details: { target: 'team-chat', attempts: 8, error: 'http_status' } }]);
  });

  it('NTF-2 a process a reload removed is named by its ID, and a channel it removed fails target_unknown', async () => {
    await queue(['team-chat', 'removed-channel'], 'policy_denied');
    await expect(dispatcher().runOnce()).resolves.toEqual({ claimed: 2, sent: 1, retried: 1, failed: 0 });
    expect(webhook.calls.map((c) => c.text)).toEqual([expect.stringContaining('Scheduled start of "release.close" (nightly) did not happen: its service account may not start the process (policy_denied).')]);
    expect(notices.all().map((row) => [row.target, row.state, row.lastError])).toEqual([['team-chat', 'sent', undefined], ['removed-channel', 'pending', 'target_unknown']]);
  });

  it('NTF-3 a claim of notices that fails is logged with a fixed message and stops no other delivery', async () => {
    const cs = await queued(['ops-mail']);
    const failing = {
      claim: () => Promise.reject(new Error('relation "trigger_notification" does not exist at db.internal')),
      markSent: notices.markSent.bind(notices),
      markRetry: notices.markRetry.bind(notices),
      markFailed: notices.markFailed.bind(notices),
    };
    await expect(dispatcher({ notices: failing }).runOnce()).resolves.toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 });
    expect(only(cs.id).state).toBe('sent');
    expect(lines.filter((l) => l.level === 'error')).toEqual([{ level: 'error', obj: {}, msg: 'trigger notification claim failed' }]);
  });

  it('NTF-3 a claim of notices that hangs does not hold up the other deliveries of the pass', async () => {
    const cs = await queued(['ops-mail']);
    let release: () => void = () => undefined; // replaced synchronously by the Promise executor
    const hanging = {
      claim: () =>
        new Promise<never[]>((resolve) => {
          release = () => {
            resolve([]);
          };
        }),
      markSent: notices.markSent.bind(notices),
      markRetry: notices.markRetry.bind(notices),
      markFailed: notices.markFailed.bind(notices),
    };
    const pass = dispatcher({ notices: hanging }).runOnce();
    try {
      await vi.waitFor(() => {
        expect(only(cs.id).state).toBe('sent');
      });
    } finally {
      release();
    }
    await expect(pass).resolves.toMatchObject({ claimed: 1, sent: 1 });
  });

  it('NTF-3 notices are delivered when the claim of the other outbox fails', async () => {
    withProcess();
    await queue(['team-chat']);
    const failing = delegating(repository.outbox, { claim: () => Promise.reject(new Error('connection lost')) });
    await expect(dispatcher({ outbox: failing }).runOnce()).resolves.toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 });
    expect(webhook.calls).toHaveLength(1);
  });
});
