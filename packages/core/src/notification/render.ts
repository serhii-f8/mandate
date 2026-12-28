// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { ApprovalRecord } from '../approval/model.js';
import type { ChangeSetRecord } from '../changeset/model.js';
import type { ProcessRun, RunStep } from '../process/run.js';
import type { ChangeSetNotificationRow } from './outbox.js';
import type { TriggerNoticeReason, TriggerNoticeRow } from './trigger-notice.js';

export interface RenderInput {
  readonly row: Pick<ChangeSetNotificationRow, 'kind' | 'round' | 'step'>;
  readonly changeset: ChangeSetRecord;
  /** The configured title of the operation; absent → the operation ID. */
  readonly operationTitle?: string;
  /** approval_decided only: the decision of `row.step` in `row.round`. */
  readonly decision?: ApprovalRecord;
  /**
   * The change-set is a step of a process run: the process title, the step's 0-based position and
   * the number of steps. `approval_requested` and `execution_finished` then say which step of
   * which process this is.
   */
  readonly run?: { readonly title: string; readonly position: number; readonly of: number };
  /** Origin without trailing slash, e.g. `http://localhost:8400`. */
  readonly publicUrl: string;
}

export interface RenderedNotification {
  readonly subject: string;
  readonly text: string;
}

const UNRENDERABLE = 'notification cannot be rendered';

/** Configuration and identity text may carry control characters (header injection); every interpolation passes here. */
function clean(s: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the purpose
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ');
}

export function changesetLink(publicUrl: string, changesetId: string): string {
  return `${publicUrl}/app/changesets/${changesetId}`;
}

export function runLink(publicUrl: string, runId: string): string {
  return `${publicUrl}/app/processes/${runId}`;
}

/**
 * NTF-2: that a run ended: the process title, the status, the stop code and the step it stopped
 * at, and the address of its page. Never the input, an argument, what a step read or the code of
 * a step (SEC-3).
 */
export function renderRunNotification(input: { readonly run: Pick<ProcessRun, 'id' | 'definition' | 'status' | 'stopCode'>; readonly steps: readonly Pick<RunStep, 'stepId' | 'status'>[]; readonly publicUrl: string }): RenderedNotification {
  const { run } = input;
  const title = clean(run.definition.title);
  const head = `Process run ${clean(run.id)} of ${title}`;
  const link = clean(runLink(input.publicUrl, run.id));
  switch (run.status) {
    case 'completed':
      return { subject: `${title}: completed`, text: `${head} completed. ${link}` };
    case 'cancelled':
      return { subject: `${title}: cancelled`, text: `${head} was cancelled. ${link}` };
    case 'stopped': {
      const at = input.steps.find((step) => step.status === 'stopped');
      const how = `stopped${run.stopCode === undefined ? '' : ` (${clean(run.stopCode)})`}${at === undefined ? '' : ` at step ${clean(at.stepId)}`}`;
      return { subject: `${title}: ${how}`, text: `${head} ${how}. ${link}` };
    }
    case 'running':
      throw new Error(UNRENDERABLE);
  }
}

/** One fixed sentence per reason, with its code as the audit row of the firing names it. */
const NOT_STARTED: Readonly<Record<TriggerNoticeReason, string>> = {
  previous_run_running: 'its previous run is still running (previous_run_running)',
  policy_denied: 'its service account may not start the process (policy_denied)',
  invalid_input: "the process does not accept the trigger's input (invalid_input)",
};

/**
 * NTF-2: that a scheduled start did not happen: the process title, the trigger, the reason and the
 * address of the processes page. Never the input or a part of it (SEC-3).
 */
export function renderTriggerNotice(row: Pick<TriggerNoticeRow, 'triggerId' | 'reason'>, at: { readonly processTitle: string; readonly publicUrl: string }): RenderedNotification {
  const title = clean(at.processTitle);
  return {
    subject: `${title}: scheduled start did not happen (${row.reason})`,
    text: `Scheduled start of "${title}" (${clean(row.triggerId)}) did not happen: ${NOT_STARTED[row.reason]}. ${clean(at.publicUrl)}/app/processes`,
  };
}

/** NTF-2: fixed templates; only identifiers, counts, names and the link are interpolated (SEC-3). */
export function renderNotification(input: RenderInput): RenderedNotification {
  const { row, changeset: cs, publicUrl } = input;
  // "Close a release, step 2 of 3. ": which step of which process this change-set is.
  const ofRun = input.run === undefined ? '' : `${clean(input.run.title)}, step ${String(input.run.position + 1)} of ${String(input.run.of)}. `;
  const link = clean(changesetLink(publicUrl, cs.id));
  const id = clean(cs.id);
  switch (row.kind) {
    case 'approval_requested': {
      const plan = cs.approvalPlan;
      if (plan === undefined) throw new Error(UNRENDERABLE);
      const title = clean(input.operationTitle ?? cs.operation);
      const actor = clean(cs.submission?.actor ?? cs.requester);
      const role = clean(plan.steps[row.step - 1] ?? cs.awaitingRole ?? '');
      return {
        subject: `Approval requested: ${title}`,
        text: `Change-set ${id} by ${actor} with ${cs.stats.included} changes to ${title} awaits approval by role ${role} (step ${row.step} of ${plan.steps.length}). ${ofRun}Review it: ${link}`,
      };
    }
    case 'approval_decided': {
      const d = input.decision;
      if (d === undefined) throw new Error(UNRENDERABLE);
      const who = clean(d.approverName ?? d.approver);
      return {
        subject: `Change-set ${d.decision}: ${clean(input.operationTitle ?? cs.operation)}`,
        text: `Change-set ${id} was ${d.decision} by ${who} at step ${row.step}. ${link}`,
      };
    }
    case 'execution_finished': {
      const s = cs.stats;
      return {
        subject: `Change-set ${cs.status}: ${clean(input.operationTitle ?? cs.operation)}`,
        text: `Change-set ${id} finished ${cs.status}: ${s.written} written, ${s.failed} failed, ${s.skipped} skipped. ${ofRun}${link}`,
      };
    }
    case 'rollback_result': {
      const r = cs.stats.rollback ?? { restored: 0, skipped: 0, failed: 0 };
      const status = clean(cs.status);
      const counts = `${clean(String(r.restored))} restored, ${clean(String(r.skipped))} skipped, ${clean(String(r.failed))} failed`;
      return {
        subject: `Change-set ${status}: ${clean(input.operationTitle ?? cs.operation)}`,
        text: `Change-set ${id} rollback finished ${status}: ${counts}. ${link}`,
      };
    }
  }
}
