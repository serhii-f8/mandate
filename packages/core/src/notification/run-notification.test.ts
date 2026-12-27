// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ChangeSetRecord } from '../changeset/model.js';
import type { ProcessRun, RunStep } from '../process/run.js';
import { notificationAuditEvent, type RunNotificationRow } from './outbox.js';
import { renderNotification, renderRunNotification, runLink } from './render.js';
import { runNotificationKind, runResultTargets, type RoleNotifyTargets } from './targets.js';

const RUN = '11111111-1111-4111-8111-111111111111';
const INPUT_MARKER = 'zz-input-value';
const READ_MARKER = 'zz-read-value';
const PUBLIC = 'http://localhost:8400';
const LINK = `${PUBLIC}/app/processes/${RUN}`;

const run = (over: Partial<ProcessRun> = {}): ProcessRun => ({
  id: RUN,
  processId: 'release.close',
  definition: {
    id: 'release.close',
    title: 'Close a release',
    inputSchema: { type: 'object' },
    steps: [
      { id: 'found', call: 'issues.search', args: { milestone: INPUT_MARKER }, require: [], submit: 'manual' },
      { id: 'rename', call: 'catalog.update', args: {}, require: [], submit: 'auto' },
    ],
  },
  starter: { subject: 'service:release-bot', groups: [], clientId: 'release-bot' },
  input: { milestone: INPUT_MARKER },
  configHash: 'cfg',
  correlationId: 'corr-1',
  status: 'completed',
  cancelRequested: false,
  createdAt: new Date(0),
  progressedAt: new Date(0),
  ...over,
});
const steps = (...rows: Partial<RunStep>[]): RunStep[] => rows.map((row, position) => ({ runId: RUN, stepId: position === 0 ? 'found' : 'rename', position, status: 'pending', ...row }));

describe('NTF-1 who is told that a run ended', () => {
  const notify: RoleNotifyTargets = new Map([
    ['releaser', { approvalRequests: ['approvers'], results: ['release-chat', 'ops-mail', 'release-chat'] }],
    ['night_bot', { approvalRequests: [], results: ['ops-mail', 'night-chat'] }],
    ['support', { approvalRequests: [], results: ['support-chat'] }],
  ]);
  const configuration = {
    policy: {
      roleMapping: [
        { group: 'release', roles: ['releaser'] },
        { group: 'support', roles: ['support'] },
        { group: 'both', roles: ['releaser', 'night_bot'] },
      ],
      serviceAccounts: [{ clientId: 'release-bot', role: 'night_bot' }],
    },
    processGrants: new Map([
      ['releaser', new Set(['release.close'])],
      ['night_bot', new Set(['release.close', 'other.process'])],
    ]),
    notify,
  };
  const of = (starter: ProcessRun['starter'], processId = 'release.close'): readonly string[] => runResultTargets(configuration, { starter, processId });

  it('NTF-1 the results channels of the starter\'s role that lists the process, each once, in the order they are configured', () => {
    expect(of({ subject: 'alice-id', groups: ['release'] })).toEqual(['release-chat', 'ops-mail']);
  });

  it('NTF-1 TRG-2 a run a trigger started tells the channels of the service account\'s one role', () => {
    expect(of({ subject: 'service:release-bot', groups: [], clientId: 'release-bot' })).toEqual(['ops-mail', 'night-chat']);
  });

  it('NTF-1 two roles that list the process tell the channels of both, a shared channel once', () => {
    expect(of({ subject: 'carol-id', groups: ['both'] })).toEqual(['release-chat', 'ops-mail', 'night-chat']);
  });

  it('NTF-1 a role of the starter that does not list the process tells nobody, whatever channels it has', () => {
    expect(of({ subject: 'dan-id', groups: ['support'] })).toEqual([]);
    expect(of({ subject: 'alice-id', groups: ['release'] }, 'other.process')).toEqual([]);
    // A starter whose roles are gone from the configuration.
    expect(of({ subject: 'erin-id', groups: ['left'] })).toEqual([]);
    expect(of({ subject: 'service:gone-bot', groups: [], clientId: 'gone-bot' })).toEqual([]);
  });

  it('NTF-1 a completed run is run_completed; a stopped and a cancelled one are run_stopped', () => {
    expect(runNotificationKind('completed')).toBe('run_completed');
    expect(runNotificationKind('stopped')).toBe('run_stopped');
    expect(runNotificationKind('cancelled')).toBe('run_stopped');
  });
});

describe('NTF-2 the text that says a run ended', () => {
  it('NTF-2 a completed run: the process title, that it completed, and the address of its page', () => {
    expect(renderRunNotification({ run: run(), steps: steps({ status: 'read_done' }, { status: 'completed' }), publicUrl: PUBLIC })).toEqual({
      subject: 'Close a release: completed',
      text: `Process run ${RUN} of Close a release completed. ${LINK}`,
    });
    expect(runLink(PUBLIC, RUN)).toBe(LINK);
  });

  it('NTF-2 a stopped run names its stop code and the step it stopped at', () => {
    const stopped = run({ status: 'stopped', stopCode: 'requirement_failed' });
    expect(renderRunNotification({ run: stopped, steps: steps({ status: 'stopped', code: 'issues_still_open' }, {}), publicUrl: PUBLIC })).toEqual({
      subject: 'Close a release: stopped (requirement_failed) at step found',
      text: `Process run ${RUN} of Close a release stopped (requirement_failed) at step found. ${LINK}`,
    });
  });

  it('NTF-2 a run stopped without a step, as an expired one can be, names the stop code only', () => {
    const expired = run({ status: 'stopped', stopCode: 'expired' });
    expect(renderRunNotification({ run: expired, steps: steps({ status: 'read_done' }, { status: 'waiting' }), publicUrl: PUBLIC }).subject).toBe('Close a release: stopped (expired)');
  });

  it('NTF-2 a cancelled run says so', () => {
    expect(renderRunNotification({ run: run({ status: 'cancelled' }), steps: steps({ status: 'read_done' }, { status: 'stopped', code: 'cancelled' }), publicUrl: PUBLIC })).toEqual({
      subject: 'Close a release: cancelled',
      text: `Process run ${RUN} of Close a release was cancelled. ${LINK}`,
    });
  });

  it('NTF-2 a run that has not ended cannot be told', () => {
    expect(() => renderRunNotification({ run: run({ status: 'running' }), steps: [], publicUrl: PUBLIC })).toThrow('notification cannot be rendered');
  });

  it('NTF-2 SEC-3 no text carries the input, an argument, what a step read, or the code of a step', () => {
    for (const status of ['completed', 'stopped', 'cancelled'] as const) {
      const r = renderRunNotification({
        run: run({ status, ...(status === 'stopped' ? { stopCode: 'read_failed' as const } : {}) }),
        steps: steps({ status: 'stopped', code: READ_MARKER, result: { kind: 'list', items: [{ title: READ_MARKER }] } }, {}),
        publicUrl: PUBLIC,
      });
      expect(`${r.subject}\n${r.text}`).not.toContain(INPUT_MARKER);
      expect(`${r.subject}\n${r.text}`).not.toContain(READ_MARKER);
    }
  });

  it('NTF-2 control characters in the process title or a step ID become spaces', () => {
    const base = run({ status: 'stopped', stopCode: 'read_failed' });
    const dirty = { ...base, definition: { ...base.definition, title: 'Close\r\nBcc: x@example.test' } };
    const r = renderRunNotification({ run: dirty, steps: [{ stepId: 'fo\nund', status: 'stopped' }], publicUrl: PUBLIC });
    // eslint-disable-next-line no-control-regex -- the absence of control characters is what is tested
    expect(`${r.subject}${r.text}`).not.toMatch(/[\u0000-\u001f]/);
    expect(r.subject).toBe('Close  Bcc: x@example.test: stopped (read_failed) at step fo und');
  });
});

describe('NTF-2 a change-set notification of a step of a run names the process and the step', () => {
  const changeset = {
    id: 'cs-1',
    operation: 'catalog.update',
    requester: 'alice-sub',
    status: 'completed',
    stats: { total: 2, included: 2, excluded: {}, written: 2, failed: 0, skipped: 0 },
    approvalRound: 1,
    approvalPlan: { reason: 'default', steps: ['content_lead'], widget: false },
    processRun: { id: RUN, position: 1 },
  } as unknown as ChangeSetRecord;
  const link = `${PUBLIC}/app/changesets/cs-1`;
  const step = { title: 'Close a release', position: 1, of: 2 };

  it('NTF-2 approval_requested and execution_finished add "<process title>, step N of M"; the link stays the change-set\'s', () => {
    expect(renderNotification({ row: { kind: 'approval_requested', round: 1, step: 1 }, changeset, publicUrl: PUBLIC, run: step }).text).toBe(
      `Change-set cs-1 by alice-sub with 2 changes to catalog.update awaits approval by role content_lead (step 1 of 1). Close a release, step 2 of 2. Review it: ${link}`,
    );
    expect(renderNotification({ row: { kind: 'execution_finished', round: 1, step: 0 }, changeset, publicUrl: PUBLIC, run: step }).text).toBe(
      `Change-set cs-1 finished completed: 2 written, 0 failed, 0 skipped. Close a release, step 2 of 2. ${link}`,
    );
  });

  it('NTF-2 without the run the text is what it was', () => {
    expect(renderNotification({ row: { kind: 'execution_finished', round: 1, step: 0 }, changeset, publicUrl: PUBLIC }).text).toBe(`Change-set cs-1 finished completed: 2 written, 0 failed, 0 skipped. ${link}`);
  });
});

describe('AUD-1 the audit event of a run notification', () => {
  const row: RunNotificationRow = { id: 'n1', kind: 'run_stopped', processRunId: RUN, target: 'ops-mail', state: 'pending', attempts: 2, nextAttemptAt: new Date(0), createdAt: new Date(0) };

  it('AUD-1 names the run, not a change-set', () => {
    const e = notificationAuditEvent({ id: 'a1', row, outcome: 'failed', error: 'timeout', correlationId: 'corr-1' });
    expect(e).toMatchObject({ id: 'a1', action: 'notification.failed', actor: 'system', subject: 'ops-mail', outcome: 'error', correlationId: 'corr-1' });
    expect(e).not.toHaveProperty('changesetId');
    expect(e.details).toEqual({ kind: 'run_stopped', target: 'ops-mail', attempts: 2, run_id: RUN, error: 'timeout' });
  });
});
