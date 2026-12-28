// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ApprovalRecord } from '../approval/model.js';
import type { ChangeSetRecord } from '../changeset/model.js';
import { renderNotification, renderTriggerNotice, type RenderInput } from './render.js';
import { resultNotifications } from './targets.js';

const changeset = {
  id: 'cs-1',
  operation: 'catalog.update_content',
  connection: 'c',
  requester: 'alice-sub',
  args: { skus: ['SKU-SECRET-1'], changes: { description: 'ARG-SECRET-VALUE' } },
  status: 'completed_with_errors',
  stats: { total: 4, included: 3, excluded: {}, written: 2, failed: 1, skipped: 0 },
  errorCode: 'ERROR-SECRET-CODE',
  configHash: 'h',
  correlationId: 'k',
  createdAt: new Date(0),
  expiresAt: new Date(0),
  approvalRound: 1,
  submission: { actor: 'alice-sub', groups: [], correlationId: 'k', at: new Date(0), role: 'r', rule: 'x' },
  approvalPlan: { reason: 'default', steps: ['content_lead', 'brand_owner'], widget: false },
} as unknown as ChangeSetRecord;

const decision = {
  step: 1,
  round: 1,
  decision: 'returned',
  approver: 'dave-sub',
  approverName: 'Dave',
  comment: 'COMMENT-SECRET',
} as unknown as ApprovalRecord;

const base = { changeset, publicUrl: 'http://localhost:8400' };
const link = 'http://localhost:8400/app/changesets/cs-1';
const row = (kind: RenderInput['row']['kind']): RenderInput['row'] => ({ kind, round: 1, step: 1 });

describe('NTF-2 notification templates', () => {
  it('NTF-2 approval_requested renders the fixed text', () => {
    const r = renderNotification({ ...base, row: row('approval_requested'), operationTitle: 'Update content' });
    expect(r.subject).toBe('Approval requested: Update content');
    expect(r.text).toBe(
      `Change-set cs-1 by alice-sub with 3 changes to Update content awaits approval by role content_lead (step 1 of 2). Review it: ${link}`,
    );
  });

  it('NTF-2 approval_decided renders the fixed text', () => {
    const r = renderNotification({ ...base, row: row('approval_decided'), decision });
    expect(r.subject).toBe('Change-set returned: catalog.update_content');
    expect(r.text).toBe(`Change-set cs-1 was returned by Dave at step 1. ${link}`);
  });

  it('NTF-2 execution_finished renders the fixed text', () => {
    const r = renderNotification({ ...base, row: row('execution_finished') });
    expect(r.text).toBe(
      `Change-set cs-1 finished completed_with_errors: 2 written, 1 failed, 0 skipped. ${link}`,
    );
  });

  it('NTF-1 NTF-2 rollback_result names the counts and the link only', () => {
    const rolled = {
      ...changeset,
      status: 'rolled_back',
      stats: { ...changeset.stats, rollback: { restored: 2, skipped: 1, failed: 0 } },
    } as ChangeSetRecord;
    const r = renderNotification({ ...base, changeset: rolled, row: row('rollback_result'), operationTitle: 'Up\ndate' });
    expect(r.subject).toBe('Change-set rolled_back: Up date');
    expect(r.text).toBe(`Change-set cs-1 rollback finished rolled_back: 2 restored, 1 skipped, 0 failed. ${link}`);
    const none = renderNotification({ ...base, changeset: { ...changeset, status: 'failed' }, row: row('rollback_result') });
    expect(none.text).toBe(`Change-set cs-1 rollback finished failed: 0 restored, 0 skipped, 0 failed. ${link}`);
    const notify = new Map([['editor', { approvalRequests: [], results: ['chat', 'chat', 'mail'] }]]);
    expect(resultNotifications(notify, { kind: 'rollback_result', role: 'editor', round: 1, step: 0 })).toEqual([
      { kind: 'rollback_result', round: 1, step: 0, target: 'chat' },
      { kind: 'rollback_result', round: 1, step: 0, target: 'mail' },
    ]);
  });

  it('NTF-2 SEC-3 no template carries arguments, item values, comments or error codes', () => {
    for (const kind of ['approval_requested', 'approval_decided', 'execution_finished', 'rollback_result'] as const) {
      const r = renderNotification({ ...base, row: row(kind), decision });
      const all = r.subject + r.text;
      for (const s of ['SKU-SECRET-1', 'ARG-SECRET-VALUE', 'COMMENT-SECRET', 'ERROR-SECRET-CODE']) {
        expect(all).not.toContain(s);
      }
    }
  });

  it('NTF-2 control characters in configuration or identity text become spaces', () => {
    const r = renderNotification({ ...base, row: row('approval_requested'), operationTitle: 'Up\r\nBcc: x@evil.test' });
    expect(r.subject).not.toMatch(/[\r\n]/);
    const d = renderNotification({
      ...base,
      row: row('approval_decided'),
      decision: { ...decision, approverName: 'Da\u0007ve' },
    });
    expect(d.text).toContain('Da ve');
  });

  it('NTF-2 approval_decided without a decision throws the fixed message', () => {
    expect(() => renderNotification({ ...base, row: row('approval_decided') })).toThrow(
      'notification cannot be rendered',
    );
    expect(() =>
      renderNotification({ ...base, changeset: { ...changeset, approvalPlan: undefined } as unknown as ChangeSetRecord, row: row('approval_requested') }),
    ).toThrow('notification cannot be rendered');
  });
});

describe('NTF-2 the text that says a scheduled start did not happen', () => {
  const PUBLIC = 'http://localhost:8400';
  const notice = { triggerId: 'nightly', reason: 'previous_run_running' as const };

  it.each([
    ['previous_run_running', 'its previous run is still running (previous_run_running)'],
    ['policy_denied', 'its service account may not start the process (policy_denied)'],
    ['invalid_input', "the process does not accept the trigger's input (invalid_input)"],
  ] as const)('NTF-2 TRG-2 %s: the process title, the trigger, the reason and the address of the processes page', (reason, sentence) => {
    expect(renderTriggerNotice({ triggerId: 'nightly', reason }, { processTitle: 'Close a release', publicUrl: PUBLIC })).toEqual({
      subject: `Close a release: scheduled start did not happen (${reason})`,
      text: `Scheduled start of "Close a release" (nightly) did not happen: ${sentence}. ${PUBLIC}/app/processes`,
    });
  });

  it('NTF-2 control characters in the process title become spaces', () => {
    const r = renderTriggerNotice(notice, { processTitle: 'Close\r\nBcc: x@example.test', publicUrl: PUBLIC });
    // eslint-disable-next-line no-control-regex -- the absence of control characters is what is tested
    expect(`${r.subject}${r.text}`).not.toMatch(/[\u0000-\u001f]/);
    expect(r.subject).toBe('Close  Bcc: x@example.test: scheduled start did not happen (previous_run_running)');
  });
});
