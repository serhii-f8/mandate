// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import type { AuditEventInput } from '@mandate/core';
import { InMemoryAuditLog, InMemoryProcessRunRepository, InMemoryTriggerNotificationOutbox } from '@mandate/testing';
import { fireTrigger } from './fire-trigger.js';

const NOW = new Date('2026-12-27T02:00:00.000Z');
const MARKER = 'zz-milestone-value';

function yaml(o: { lists?: boolean; input?: string; triggers?: boolean; results?: string } = {}): string {
  return `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: issues.search
    connection: tracker
    risk: read
    description: Search issues.
    upstream: { method: GET, path: /issues, query: { milestone: { arg: milestone } } }
    input_schema: { type: object, additionalProperties: false, properties: { milestone: { type: string } } }
roles:
  - id: releaser
    grants: [{ operation: issues.search }]
${o.lists === false ? '' : '    processes: [release.check]\n'}${o.results === undefined ? '' : `    notify: { results: [${o.results}] }\nnotifications:\n  - { id: ${o.results}, kind: email, to: [ops@example.invalid] }\n`}service_accounts:
  - { client_id: release-bot, role: releaser }
processes:
  - id: release.check
    title: Check a release
    input_schema: { type: object, properties: { milestone: { type: string } }, required: [milestone], additionalProperties: false }
${o.triggers === false ? '' : `    triggers:\n      - { id: nightly, schedule: { cron: '0 2 * * *' }, as: release-bot, input: ${o.input ?? `{ milestone: ${MARKER} }`} }\n`}    steps:
      - { id: found, call: issues.search, args: { milestone: { input: milestone } } }
`;
}

async function config(text: string): Promise<LoadedConfiguration> {
  const loaded = await loadConfigurationSources([{ file: 'config.yaml', text }]);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
  return loaded.configuration;
}

async function setup(o: { configuration?: LoadedConfiguration; failStart?: boolean } = {}) {
  let configuration = o.configuration ?? (await config(yaml()));
  const audit = new InMemoryAuditLog();
  const runs = new InMemoryProcessRunRepository(audit);
  const started: string[] = [];
  const ensured: string[] = [];
  let n = 0;
  const deps = {
    runs,
    audit,
    configuration: () => configuration,
    links: {
      startProcess: (id: string) => {
        started.push(id);
        return o.failStart === true ? Promise.reject(new Error('temporal unreachable')) : Promise.resolve();
      },
      ensureProcessStarted: (id: string) => {
        ensured.push(id);
        return Promise.resolve();
      },
    },
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => NOW,
  };
  const rows = (action: string): AuditEventInput[] => audit.events.filter((e) => e.action === action);
  return { audit, runs, started, ensured, deps, rows, use: (next: LoadedConfiguration) => (configuration = next) };
}

describe('TRG-3 a trigger firing', () => {
  it('TRG-3 starts a run of its process as the service account with the trigger input, and audits the decision and the firing', async () => {
    const t = await setup();
    const outcome = await fireTrigger(t.deps, 'nightly');
    expect(outcome.kind).toBe('fired');
    if (outcome.kind !== 'fired') return;
    const run = await t.runs.get(outcome.runId);
    expect(run).toMatchObject({ processId: 'release.check', trigger: 'nightly', status: 'running', input: { milestone: MARKER }, starter: { subject: 'service:release-bot', groups: [], clientId: 'release-bot' } });
    expect(t.started).toEqual([outcome.runId]);
    expect(t.rows('policy.decision')).toMatchObject([{ actor: 'service:release-bot', subject: 'release.check', decision: 'allow', details: { rule: 'role:releaser/process:release.check', roles: ['releaser'] } }]);
    expect(t.rows('trigger.fired')).toMatchObject([{ actor: 'service:release-bot', subject: 'nightly', outcome: 'ok', details: { process: 'release.check', run_id: outcome.runId } }]);
    // One correlation ID ties the decision, the firing and the run together.
    const correlation = new Set(t.audit.events.map((e) => e.correlationId));
    expect(correlation.size).toBe(1);
    expect(run?.correlationId).toBe([...correlation][0]);
  });

  it('SEC-3 TRG-3 no audit row of a firing carries the input', async () => {
    const t = await setup();
    await fireTrigger(t.deps, 'nightly');
    expect(JSON.stringify(t.audit.events)).not.toContain(MARKER);
  });

  it('TRG-3 a firing while the previous run of the trigger is still running is skipped: no second run, one trigger.skipped row', async () => {
    const t = await setup();
    const first = await fireTrigger(t.deps, 'nightly');
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'skipped', reason: 'previous_run_running' });
    expect(t.started).toHaveLength(1);
    expect(t.rows('trigger.skipped')).toMatchObject([{ subject: 'nightly', outcome: 'ok', details: { process: 'release.check', reason: 'previous_run_running' } }]);
    // Once that run ended, the trigger fires again.
    if (first.kind !== 'fired') throw new Error('not fired');
    await t.runs.end(first.runId, 'completed', undefined, { id: 'e-end', actor: 'system', action: 'process.ended', subject: 'release.check', outcome: 'ok', correlationId: 'c', details: {} });
    expect((await fireTrigger(t.deps, 'nightly')).kind).toBe('fired');
  });

  it('TRG-3 a skipped firing makes sure the running run has its workflow: a run orphaned by a crash between its creation and its start is picked up', async () => {
    const t = await setup();
    const first = await fireTrigger(t.deps, 'nightly');
    if (first.kind !== 'fired') throw new Error('not fired');
    expect(t.ensured).toEqual([]);
    await fireTrigger(t.deps, 'nightly');
    expect(t.ensured).toEqual([first.runId]);
  });

  it('TRG-3 two firings at once start one run: the one that loses the creation is skipped', async () => {
    const t = await setup();
    // Both pass the look for a running run before either creates one.
    const look = t.runs.runningOfTrigger.bind(t.runs);
    let looks = 0;
    t.runs.runningOfTrigger = (id) => (++looks <= 2 ? Promise.resolve(undefined) : look(id));
    const outcomes = await Promise.all([fireTrigger(t.deps, 'nightly'), fireTrigger(t.deps, 'nightly')]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(['fired', 'skipped']);
    expect(t.started).toHaveLength(1);
    expect(t.rows('trigger.skipped')).toHaveLength(1);
    expect(t.rows('process.started')).toHaveLength(1);
  });

  describe('TRG-3 NFR-2 a firing that is tried again after its run was created', () => {
    const FIRING = '99999999-9999-4999-8999-999999999999';

    it('TRG-3 finds that run as its own: fired, no trigger.skipped row, no second run, its workflow started if it has none', async () => {
      const t = await setup();
      // The first attempt created the run and died before it answered.
      const first = await fireTrigger(t.deps, 'nightly', FIRING);
      if (first.kind !== 'fired') throw new Error('not fired');
      expect((await t.runs.get(first.runId))?.correlationId).toBe(FIRING);
      expect(await fireTrigger(t.deps, 'nightly', FIRING)).toEqual(first);
      expect(t.started).toHaveLength(1);
      expect(t.ensured).toEqual([first.runId]);
      expect(t.rows('process.started')).toHaveLength(1);
      expect(t.rows('trigger.skipped')).toEqual([]);
    });

    it('TRG-3 also when the first attempt creates it between the look and the creation of the second', async () => {
      const t = await setup();
      const look = t.runs.runningOfTrigger.bind(t.runs);
      let looks = 0;
      t.runs.runningOfTrigger = (id) => (++looks <= 2 ? Promise.resolve(undefined) : look(id));
      const outcomes = await Promise.all([fireTrigger(t.deps, 'nightly', FIRING), fireTrigger(t.deps, 'nightly', FIRING)]);
      expect(outcomes[0].kind).toBe('fired');
      expect(outcomes[1]).toEqual(outcomes[0]);
      expect(t.rows('process.started')).toHaveLength(1);
      expect(t.rows('trigger.skipped')).toEqual([]);
    });

    it('TRG-3 the run of another firing is still a previous run: skipped', async () => {
      const t = await setup();
      await fireTrigger(t.deps, 'nightly', FIRING);
      expect(await fireTrigger(t.deps, 'nightly', '88888888-8888-4888-8888-888888888888')).toEqual({ kind: 'skipped', reason: 'previous_run_running' });
      expect(t.rows('trigger.skipped')).toHaveLength(1);
    });
  });

  it('TRG-3 a trigger the active configuration no longer has is refused unknown_trigger and starts nothing', async () => {
    const t = await setup();
    t.use(await config(yaml({ triggers: false })));
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'refused', reason: 'unknown_trigger' });
    expect(t.started).toEqual([]);
    expect(t.rows('trigger.refused')).toMatchObject([{ actor: 'system', subject: 'nightly', outcome: 'denied', details: { reason: 'unknown_trigger' } }]);
  });

  it.each(['', 'x'.repeat(65), 'Nightly', "n' OR 1=1 --", 'a\u0000b'])('TRG-3 a malformed trigger ID %j is refused unknown_trigger and is not written to the audit', async (id) => {
    const t = await setup();
    expect(await fireTrigger(t.deps, id)).toEqual({ kind: 'refused', reason: 'unknown_trigger' });
    expect(t.rows('trigger.refused')).toMatchObject([{ subject: 'invalid', details: { reason: 'unknown_trigger' } }]);
  });

  it('SEC-1 TRG-3 a service account whose role no longer lists the process is refused policy_denied, with the deny decision on record', async () => {
    // A trigger like this cannot be loaded; a reload between the check and the firing is what this stands for.
    const base = await config(yaml());
    const without = await config(yaml({ lists: false, triggers: false }));
    const t = await setup({ configuration: { ...without, triggers: base.triggers } });
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'refused', reason: 'policy_denied' });
    expect(t.started).toEqual([]);
    expect(t.rows('policy.decision')).toMatchObject([{ actor: 'service:release-bot', decision: 'deny', outcome: 'denied', details: { rule: 'default-deny', reason: 'no_grant' } }]);
    expect(t.rows('trigger.refused')).toMatchObject([{ actor: 'service:release-bot', subject: 'nightly', details: { process: 'release.check', reason: 'policy_denied' } }]);
  });

  it('TRG-3 an input the process no longer accepts is refused invalid_input', async () => {
    const base = await config(yaml());
    const nightly = base.triggers.get('nightly');
    if (nightly === undefined) throw new Error('no trigger');
    const t = await setup({ configuration: { ...base, triggers: new Map([['nightly', { ...nightly, input: { milestone: 7 } }]]) } });
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'refused', reason: 'invalid_input' });
    expect(t.started).toEqual([]);
    expect(t.rows('trigger.refused')).toMatchObject([{ details: { reason: 'invalid_input' } }]);
  });

  it("NTF-1 TRG-3 a run of a trigger whose workflow cannot be started tells the channels of the account's role: nobody else holds the answer", async () => {
    const t = await setup({ configuration: await config(yaml({ results: 'ops-mail' })), failStart: true });
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'refused', reason: 'executor_unavailable' });
    const runId = String(t.rows('trigger.refused')[0]?.details.run_id);
    expect((await t.runs.outbox.listForRun(runId)).map((row) => `${row.kind} ${row.target}`)).toEqual(['run_stopped ops-mail']);
    expect(t.rows('process.ended')).toMatchObject([{ details: { status: 'stopped', stop_code: 'preparation_failed', notified: 1 } }]);
  });

  it('NTF-1 a role without a channel is told nothing when the start of a trigger fails, and the audit says so', async () => {
    const t = await setup({ failStart: true });
    await fireTrigger(t.deps, 'nightly');
    const runId = String(t.rows('trigger.refused')[0]?.details.run_id);
    expect(await t.runs.outbox.listForRun(runId)).toEqual([]);
    expect(t.rows('process.ended')).toMatchObject([{ details: { notified: 0 } }]);
  });

  it('TRG-3 a run whose workflow cannot be started is stopped, and the firing is refused executor_unavailable', async () => {
    const t = await setup({ failStart: true });
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'refused', reason: 'executor_unavailable' });
    expect(await t.runs.runningOfTrigger('nightly')).toBeUndefined();
    expect(t.rows('trigger.refused')).toMatchObject([{ details: { reason: 'executor_unavailable' } }]);
    expect(t.rows('trigger.fired')).toHaveLength(0);
  });

  it('SEC-1 TRG-3 nothing starts when the decision cannot be audited', async () => {
    const t = await setup();
    t.audit.failNext = new Error('audit down');
    await expect(fireTrigger(t.deps, 'nightly')).rejects.toThrow();
    expect(t.started).toEqual([]);
  });
});

describe('TRG-2 NTF-1 a firing that became no run tells the channels of the service account', () => {
  /** A setup whose role has the channel `ops-mail`, with an outbox of notices and a clock. */
  async function told(change: (configuration: LoadedConfiguration) => LoadedConfiguration = (c) => c) {
    const t = await setup({ configuration: change(await config(yaml({ results: 'ops-mail' }))) });
    const outbox = new InMemoryTriggerNotificationOutbox();
    const failures: { triggerId: string; error: unknown }[] = [];
    let now = NOW;
    const deps = { ...t.deps, now: () => now, notices: { outbox, onFailure: (triggerId: string, error: unknown) => failures.push({ triggerId, error }) } };
    return { ...t, deps, outbox, failures, at: (next: Date) => (now = next) };
  }

  /** The role still lists the process; the operation it calls is not granted any more. */
  const withoutGrant = (c: LoadedConfiguration): LoadedConfiguration => ({ ...c, policy: { ...c.policy, roles: c.policy.roles.map((role) => ({ ...role, grants: [] })) } });

  const withInput = (c: LoadedConfiguration): LoadedConfiguration => {
    const nightly = c.triggers.get('nightly');
    if (nightly === undefined) throw new Error('no trigger');
    return { ...c, triggers: new Map([['nightly', { ...nightly, input: { milestone: 7, marker: MARKER } }]]) };
  };

  it('TRG-2 NTF-1 a skipped firing queues previous_run_running, and its audit row says how many channels are told', async () => {
    const t = await told();
    await fireTrigger(t.deps, 'nightly');
    expect(t.outbox.all()).toEqual([]);
    expect(t.rows('trigger.fired')[0]?.details).not.toHaveProperty('notified');
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'skipped', reason: 'previous_run_running' });
    expect(t.outbox.all()).toMatchObject([{ triggerId: 'nightly', processId: 'release.check', reason: 'previous_run_running', day: '2026-12-27', target: 'ops-mail', state: 'pending', attempts: 0 }]);
    expect(t.rows('trigger.skipped').map((e) => e.details)).toEqual([{ process: 'release.check', reason: 'previous_run_running', notified: 1 }]);
  });

  it('TRG-2 NTF-1 a firing refused policy_denied queues it while the role still lists the process', async () => {
    const t = await told(withoutGrant);
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'refused', reason: 'policy_denied' });
    expect(t.outbox.all()).toMatchObject([{ triggerId: 'nightly', reason: 'policy_denied', target: 'ops-mail' }]);
    expect(t.rows('trigger.refused').map((e) => e.details)).toEqual([{ process: 'release.check', reason: 'policy_denied', notified: 1 }]);
  });

  it('TRG-2 NTF-1 SEC-3 a firing refused invalid_input queues it, without the input', async () => {
    const t = await told(withInput);
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'refused', reason: 'invalid_input' });
    expect(t.outbox.all()).toMatchObject([{ triggerId: 'nightly', reason: 'invalid_input', target: 'ops-mail' }]);
    expect(t.rows('trigger.refused').map((e) => e.details)).toEqual([{ process: 'release.check', reason: 'invalid_input', notified: 1 }]);
    expect(JSON.stringify([t.outbox.all(), t.audit.events])).not.toContain(MARKER);
  });

  it('TRG-2 NTF-1 a role that no longer lists the process queues nothing', async () => {
    const t = await told((c) => ({ ...c, processGrants: new Map() }));
    expect(await fireTrigger(t.deps, 'nightly')).toEqual({ kind: 'refused', reason: 'policy_denied' });
    expect(t.outbox.all()).toEqual([]);
    expect(t.rows('trigger.refused').map((e) => e.details)).toEqual([{ process: 'release.check', reason: 'policy_denied', notified: 0 }]);
  });

  it('TRG-2 NTF-1 unknown_trigger and executor_unavailable queue nothing here', async () => {
    const t = await told();
    await fireTrigger(t.deps, 'no-such-trigger');
    await fireTrigger({ ...t.deps, links: { ...t.deps.links, startProcess: () => Promise.reject(new Error('temporal unreachable')) } }, 'nightly');
    expect(t.rows('trigger.refused').map((e) => e.details.reason)).toEqual(['unknown_trigger', 'executor_unavailable']);
    for (const row of t.rows('trigger.refused')) expect(row.details).not.toHaveProperty('notified');
    expect(t.outbox.all()).toEqual([]);
  });

  it('NTF-3 TRG-2 a queue that throws leaves the outcome and the audit row as they are, and is reported', async () => {
    const t = await told();
    await fireTrigger(t.deps, 'nightly');
    const failure = new Error('connection lost');
    const failing = { ...t.deps, notices: { ...t.deps.notices, outbox: { queue: () => Promise.reject(failure) } } };
    expect(await fireTrigger(failing, 'nightly')).toEqual({ kind: 'skipped', reason: 'previous_run_running' });
    expect(t.rows('trigger.skipped').map((e) => e.details)).toEqual([{ process: 'release.check', reason: 'previous_run_running', notified: 1 }]);
    expect(t.failures).toEqual([{ triggerId: 'nightly', error: failure }]);
  });

  it('NTF-3 TRG-2 channels that cannot be worked out leave the outcome as it is: the audit row says nobody is told, and the failure is reported', async () => {
    const t = await told();
    await fireTrigger(t.deps, 'nightly');
    const failure = new Error('no channels');
    const { configuration } = t.deps;
    const broken = { ...configuration(), get notify(): never { throw failure; } } as LoadedConfiguration;
    expect(await fireTrigger({ ...t.deps, configuration: () => broken }, 'nightly')).toEqual({ kind: 'skipped', reason: 'previous_run_running' });
    expect(t.rows('trigger.skipped').map((e) => e.details)).toEqual([{ process: 'release.check', reason: 'previous_run_running', notified: 0 }]);
    expect(t.failures).toEqual([{ triggerId: 'nightly', error: failure }]);
    expect(t.outbox.all()).toEqual([]);
  });

  it('AUD-1 TRG-2 the audit row of the firing is written first: without it nothing is queued', async () => {
    const t = await told();
    await fireTrigger(t.deps, 'nightly');
    t.audit.failNext = new Error('audit down');
    await expect(fireTrigger(t.deps, 'nightly')).rejects.toThrow('audit down');
    expect(t.outbox.all()).toEqual([]);
  });

  it('TRG-2 NTF-1 a five-minute trigger behind a run that takes a day queues one row on the first skip and none on the next 287', async () => {
    const t = await told();
    const midnight = Date.parse('2026-12-28T00:00:00.000Z');
    await fireTrigger(t.deps, 'nightly');
    const counts: number[] = [];
    for (let i = 0; i < 288; i += 1) {
      t.at(new Date(midnight + i * 300_000));
      await fireTrigger(t.deps, 'nightly');
      counts.push(t.outbox.all().length);
    }
    expect(t.rows('trigger.skipped')).toHaveLength(288);
    expect(counts).toEqual(Array.from({ length: 288 }, () => 1));
    expect(t.outbox.all()).toMatchObject([{ day: '2026-12-28', createdAt: new Date(midnight) }]);
    t.at(new Date(midnight + 288 * 300_000));
    await fireTrigger(t.deps, 'nightly');
    expect(t.outbox.all().map((row) => row.day)).toEqual(['2026-12-28', '2026-12-29']);
  });
});
