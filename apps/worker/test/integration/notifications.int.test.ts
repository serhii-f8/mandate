// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LoadedConfiguration, NotificationConfig } from '@mandate/config';
import { DEFAULT_TUNING } from '@mandate/temporal';
import { DrizzleAuditLog, insertNotifications, PostgresChangeSetRepository, PostgresNotificationOutbox, PostgresProcessRunRepository, PostgresTriggerNotificationOutbox } from '@mandate/db';
import { allowAllGuard, contractRun, runEvent, ScriptedWriter, startSmtpSink, type SmtpSink } from '@mandate/testing';
import { MockActivityEnvironment } from '@temporalio/testing';
import { DefaultLogger } from '@temporalio/worker';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createActivities, createTriggerActivities } from '../../src/activities/index.js';
import { createNotificationDispatcher, type DispatcherDeps } from '../../src/notifications/dispatcher.js';
import { createSmtpSender } from '../../src/notifications/email.js';
import { createWebhookSender } from '../../src/notifications/webhook.js';
import { createPrepared } from '../support/changesets.js';
import { testConfiguration } from '../support/configuration.js';
import { MemoryVault } from '../support/magento.js';
import { processConfiguration, TRIGGER_ID } from '../support/processes.js';
import { auditEventsOf, startTestPostgres, type TestPostgres } from '../support/postgres.js';

const PUBLIC_URL = 'http://mandate.example.test';

let postgres: TestPostgres;
let repository: PostgresChangeSetRepository;
let outbox: PostgresNotificationOutbox;
let notices: PostgresTriggerNotificationOutbox;
let runs: PostgresProcessRunRepository;
let base: LoadedConfiguration;

beforeAll(async () => {
  postgres = await startTestPostgres();
  repository = new PostgresChangeSetRepository(postgres.database.db);
  outbox = new PostgresNotificationOutbox(postgres.database.db);
  notices = new PostgresTriggerNotificationOutbox(postgres.database.db);
  runs = new PostgresProcessRunRepository(postgres.database.db);
  base = await testConfiguration();
});

afterAll(async () => {
  await postgres.stop();
});

function configured(notifications: readonly NotificationConfig[], results: readonly string[]): LoadedConfiguration {
  return { ...base, notifications, notify: new Map([['editor', { approvalRequests: [], results }]]) };
}

function deps(configuration: LoadedConfiguration, clock: () => Date, senders: Pick<DispatcherDeps, 'email' | 'webhook'>): DispatcherDeps {
  return {
    outbox,
    notices,
    repository,
    runs,
    configuration: () => configuration,
    ...senders,
    publicUrl: PUBLIC_URL,
    newId: randomUUID,
    now: clock,
    logger: pino({ level: 'silent' }),
  };
}

const submission = { actor: 'alice', groups: ['editors'], correlationId: 'corr-submit', at: new Date(), role: 'editor', rule: 'role:editor/grant:all' };

describe('NTF-3 notification delivery on PostgreSQL', () => {
  let server: Server | undefined;
  let sink: SmtpSink | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      const s = server;
      s.closeAllConnections();
      await new Promise<void>((resolve) => s.close(() => {
        resolve();
      }));
      server = undefined;
    }
    await sink?.close();
    sink = undefined;
  });

  it('NTF-1 NTF-3 a run that stopped is told by a webhook that fails once and then answers; the run is as it ended', async () => {
    const bodies: string[] = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(bodies.length === 1 ? 503 : 200).end();
      });
    });
    const s = server;
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const port = (s.address() as AddressInfo).port;
    const vault = new MemoryVault();
    await vault.put({ ref: 'chat-hook', scheme: 'webhook_url', secret: { url: `http://127.0.0.1:${String(port)}/hook` }, actor: 'test' });
    const configuration = configured([{ id: 'team-chat', kind: 'webhook', url_credential_ref: 'chat-hook', allowed_hosts: ['127.0.0.1'], allow_private_network: true }], ['team-chat']);

    const run = { ...contractRun(), input: { milestone: 'zz-run-input' } };
    await runs.create(run, runEvent(run, 'process.started'));
    expect(await runs.end(run.id, 'stopped', 'read_failed', runEvent(run, 'process.ended'), { stepId: 'open', from: ['pending'], change: { status: 'stopped', code: 'read_failed' } }, ['team-chat'])).toBe(true);
    const ended = await runs.get(run.id);

    let clock = new Date();
    const dispatcher = createNotificationDispatcher(deps(configuration, () => clock, { webhook: createWebhookSender({ vault }) }));
    await expect(dispatcher.runOnce()).resolves.toEqual({ claimed: 1, sent: 0, retried: 1, failed: 0 });
    const [waiting] = await outbox.listForRun(run.id);
    expect(waiting).toMatchObject({ kind: 'run_stopped', state: 'pending', attempts: 1, lastError: 'http_status' });
    // Not before its time.
    await expect(dispatcher.runOnce()).resolves.toMatchObject({ claimed: 0 });
    if (waiting === undefined) throw new Error('row missing');
    clock = waiting.nextAttemptAt;
    await expect(dispatcher.runOnce()).resolves.toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 });

    expect(await outbox.listForRun(run.id)).toEqual([expect.objectContaining({ state: 'sent', attempts: 2 })]);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain(`Process run ${run.id} of Close a release stopped (read_failed) at step open. ${PUBLIC_URL}/app/processes/${run.id}`);
    expect(bodies.join('')).not.toContain('zz-run-input');
    expect(await runs.get(run.id)).toEqual(ended);
    const audit = await postgres.database.pool.query<{ action: string; changeset_id: string | null; correlation_id: string; details: Record<string, unknown> }>(
      "SELECT action, changeset_id, correlation_id, details FROM audit_event WHERE action LIKE 'notification.%' AND details ->> 'run_id' = $1",
      [run.id],
    );
    expect(audit.rows).toEqual([{ action: 'notification.sent', changeset_id: null, correlation_id: run.correlationId, details: { kind: 'run_stopped', target: 'team-chat', attempts: 2, run_id: run.id } }]);
  });

  it('NTF-1 TRG-2 a skipped firing reaches the webhook once; a second skipped firing of the same day does not, and one of the next day does', async () => {
    const bodies: string[] = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200).end();
      });
    });
    const s = server;
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const port = (s.address() as AddressInfo).port;
    const vault = new MemoryVault();
    await vault.put({ ref: 'chat-hook', scheme: 'webhook_url', secret: { url: `http://127.0.0.1:${String(port)}/hook` }, actor: 'test' });
    const configuration: LoadedConfiguration = {
      ...(await processConfiguration()),
      notifications: [{ id: 'team-chat', kind: 'webhook', url_credential_ref: 'chat-hook', allowed_hosts: ['127.0.0.1'], allow_private_network: true }],
      notify: new Map([['releaser', { approvalRequests: [], results: ['team-chat'] }]]),
    };

    // The trigger's previous run is still running for the whole test.
    const run = { ...contractRun(), processId: 'release.close', trigger: TRIGGER_ID };
    await runs.create(run, runEvent(run, 'process.started'));
    let clock = new Date('2026-12-28T10:00:00.000Z');
    const activities = createTriggerActivities({
      runs,
      audit: new DrizzleAuditLog(postgres.database.db),
      configuration: () => configuration,
      links: { startProcess: () => Promise.reject(new Error('no run starts in this test')) },
      notices: { outbox: notices, onFailure: (_, error) => { throw error; } },
      newId: randomUUID,
      now: () => clock,
    });
    const fire = async (): Promise<unknown> => new MockActivityEnvironment().run((): Promise<unknown> => activities.fireTrigger(TRIGGER_ID));
    const dispatcher = createNotificationDispatcher(deps(configuration, () => clock, { webhook: createWebhookSender({ vault }) }));
    const skipped = { outcome: 'skipped', reason: 'previous_run_running' };

    await expect(fire()).resolves.toEqual(skipped);
    await expect(dispatcher.runOnce()).resolves.toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 });
    clock = new Date('2026-12-28T10:05:00.000Z');
    await expect(fire()).resolves.toEqual(skipped);
    await expect(dispatcher.runOnce()).resolves.toMatchObject({ claimed: 0 });
    const text = `Scheduled start of "Close a release" (nightly) did not happen: its previous run is still running (previous_run_running). ${PUBLIC_URL}/app/processes`;
    expect(bodies.map((body) => JSON.parse(body) as unknown)).toEqual([{ text }]);

    clock = new Date('2026-12-29T00:00:00.000Z');
    await fire();
    await expect(dispatcher.runOnce()).resolves.toMatchObject({ claimed: 1, sent: 1 });
    expect(bodies).toHaveLength(2);

    const audit = await postgres.database.pool.query<{ action: string; details: Record<string, unknown> }>("SELECT action, details FROM audit_event WHERE subject = $1 AND (action LIKE 'notification.%' OR action = 'trigger.skipped') ORDER BY seq", [TRIGGER_ID]);
    expect(audit.rows.map((row) => row.action)).toEqual(['trigger.skipped', 'notification.sent', 'trigger.skipped', 'trigger.skipped', 'notification.sent']);
    expect(audit.rows[1]?.details).toEqual({ kind: 'trigger_not_started', target: 'team-chat', attempts: 1, process: 'release.close', reason: 'previous_run_running', day: '2026-12-28' });
    expect(JSON.stringify(audit.rows)).not.toContain('/hook');
    // The notice says nothing about the run: it is as it was.
    expect((await runs.get(run.id))?.status).toBe('running');
  });

  it('NTF-3 a failing webhook retries and ends failed while the change-set completes', async () => {
    let posts = 0;
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'POST') posts += 1;
        res.writeHead(500).end();
      });
    });
    const s = server;
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const port = (s.address() as AddressInfo).port;
    const vault = new MemoryVault();
    await vault.put({ ref: 'chat-hook', scheme: 'webhook_url', secret: { url: `http://127.0.0.1:${String(port)}/hook` }, actor: 'test' });
    const configuration = configured(
      [{ id: 'team-chat', kind: 'webhook', url_credential_ref: 'chat-hook', allowed_hosts: ['127.0.0.1'], allow_private_network: true }],
      ['team-chat'],
    );

    const cs = await createPrepared(repository, 1, { execute: { submission } });
    const activities = createActivities({
      repository,
      configuration: () => configuration,
      writerFor: () => new ScriptedWriter(),
      rollbackWriterFor: () => undefined,
      readerFor: () => {
        throw new Error('no reads in this test');
      },
      guardFor: () => allowAllGuard,
      executor: { start: () => Promise.reject(new Error('no plan step starts in this test')) },
      tuning: DEFAULT_TUNING,
      newId: randomUUID,
      now: () => new Date(),
    });
    const env = new MockActivityEnvironment({ attempt: 1 }, { logger: new DefaultLogger('ERROR') });
    await env.run(() => activities.executeBatch(cs.id, 0));
    await expect(env.run(() => activities.finishExecution(cs.id, 'done'))).resolves.toEqual({ status: 'completed' });

    // The row was stamped with the wall clock; the fake clock starts at or after it.
    let clock = new Date();
    const dispatcher = createNotificationDispatcher(deps(configuration, () => clock, { webhook: createWebhookSender({ vault }) }));
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const [row] = await outbox.listFor(cs.id);
      if (row === undefined) throw new Error('row missing');
      if (row.nextAttemptAt.getTime() > clock.getTime()) clock = row.nextAttemptAt;
      await expect(dispatcher.runOnce()).resolves.toMatchObject({ claimed: 1 });
    }

    expect(posts).toBe(8);
    const rows = await outbox.listFor(cs.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'execution_finished', state: 'failed', attempts: 8, lastError: 'http_status' });
    const stored = await postgres.database.pool.query<{ last_error: string }>('SELECT last_error FROM notification_outbox WHERE changeset_id = $1', [cs.id]);
    expect(stored.rows).toEqual([{ last_error: 'http_status' }]);
    const failed = (await auditEventsOf(postgres.database, cs.id)).filter((e) => e.action.startsWith('notification.'));
    expect(failed).toEqual([
      expect.objectContaining({
        action: 'notification.failed',
        outcome: 'error',
        details: { kind: 'execution_finished', target: 'team-chat', attempts: 8, error: 'http_status' },
      }),
    ]);
    expect((await repository.get(cs.id))?.status).toBe('completed');
  });

  it('NFR-4 two dispatchers on one database never send a row twice within a lease', async () => {
    sink = await startSmtpSink();
    const configuration = configured([{ id: 'ops-mail', kind: 'email', to: ['ops@example.test'] }], ['ops-mail']);
    const at = new Date();
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const cs = await createPrepared(repository, 1);
      ids.push(cs.id);
      await insertNotifications(postgres.database.db, cs.id, [{ kind: 'execution_finished', round: 0, step: 0, target: 'ops-mail' }], at);
    }
    const now = new Date(Math.max(Date.now(), at.getTime()));
    const email = createSmtpSender({ url: sink.url, from: 'mandate@example.test' });
    let clock = now;
    const a = createNotificationDispatcher(deps(configuration, () => clock, { email, webhook: createWebhookSender({ vault: new MemoryVault() }) }));
    const b = createNotificationDispatcher(deps(configuration, () => clock, { email, webhook: createWebhookSender({ vault: new MemoryVault() }) }));
    try {
      // Thirty rows and a claim limit of twenty: both claims are disjoint and together take all thirty.
      const [ra, rb] = await Promise.all([a.runOnce(), b.runOnce()]);
      expect(ra.claimed + rb.claimed).toBe(30);
      expect(ra.sent + rb.sent).toBe(30);
      expect(sink.messages).toHaveLength(30);
      // Quoted-printable soft line breaks are removed before the link is read.
      const links = sink.messages.map((m) => /\/app\/changesets\/([0-9a-f-]{36})/.exec(m.data.replace(/=\r\n/g, ''))?.[1]);
      expect(new Set(links)).toEqual(new Set(ids));

      clock = new Date(now.getTime() + 60_000);
      const [again1, again2] = await Promise.all([a.runOnce(), b.runOnce()]);
      expect(again1.claimed + again2.claimed).toBe(0);
      expect(sink.messages).toHaveLength(30);
    } finally {
      email.close();
    }
  });
});
