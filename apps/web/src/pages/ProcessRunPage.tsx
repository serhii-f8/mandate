// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { StatusBadge } from '@mandate/widgets';
import { createApi, NotFound, toLogin, Unauthenticated, type ProcessRunDetail } from '../api.js';
import { changesetPath, processRunPath } from '../routes.js';

type State = { kind: 'loading' } | { kind: 'error' } | { kind: 'not_found' } | { kind: 'ready'; run: ProcessRunDetail };

/** PRC-7: why a run stopped, in words. A code this page does not know is shown as it is. */
export const STOP_CODE_TEXT: Readonly<Record<string, string>> = {
  step_not_completed: "a step's change-set did not complete.",
  policy_denied: 'policy denied a step.',
  invalid_arguments: 'the arguments of a step were not valid.',
  requirement_failed: 'a requirement of a step did not hold.',
  read_truncated: 'a step read more than a run may hold, or only part of a list.',
  read_failed: 'a step could not read from the upstream system.',
  operation_missing: 'the operation of a step is no longer configured.',
  preparation_failed: 'a step could not be prepared.',
  expired: 'the run made no progress for too long.',
  wait_timeout: 'a condition a step waited for did not hold in time.',
  unconfirmed_write: 'a write of a scheduled run needed no approval, and nobody was there to confirm it.',
};

const STEP_TEXT: Readonly<Record<string, string>> = {
  pending: 'Not reached',
  read_done: 'Read',
  skipped_empty: 'Skipped: nothing to do',
  waiting: 'Waiting for its change-set',
  completed: 'Completed',
  stopped: 'Stopped',
};

/** PRC-11, PRC-12: a wait step waits for something other than a change-set. */
const WAIT_TEXT: Readonly<Record<string, string>> = { time: 'Waiting for the set time', condition: 'Waiting for its condition' };

function stepText(step: { status: string; wait?: string }): string {
  if (step.status === 'waiting' && step.wait !== undefined) return WAIT_TEXT[step.wait] ?? 'Waiting';
  return STEP_TEXT[step.status] ?? step.status;
}

const RUN_TEXT: Readonly<Record<string, string>> = { running: 'Running', completed: 'Completed', cancelled: 'Cancelled' };

function statusLine(run: ProcessRunDetail): string {
  if (run.status !== 'stopped') return RUN_TEXT[run.status] ?? run.status;
  return run.stopCode === undefined ? 'Stopped' : `Stopped: ${STOP_CODE_TEXT[run.stopCode] ?? run.stopCode}`;
}

/**
 * Container of `/app/processes/:id` (UI-8): where a run stands. Read-only: the steps in order, each
 * with its operation and status, and a link to the change-set of a write step when the server said
 * the viewer may open it. Nothing a step read and no input is in the answer (SEC-3).
 */
export function ProcessRunPage({ id }: { id: string }): ReactElement {
  const api = useMemo(() => createApi(), []);
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let live = true;
    api.processRun(id).then(
      (run) => {
        if (live) setState({ kind: 'ready', run });
      },
      (error: unknown) => {
        if (error instanceof Unauthenticated) void toLogin(processRunPath(id), false);
        else if (live) setState(error instanceof NotFound ? { kind: 'not_found' } : { kind: 'error' });
      },
    );
    return () => {
      live = false;
    };
  }, [api, id]);

  if (state.kind === 'loading') return <p>Loading…</p>;
  if (state.kind === 'not_found') return <p>Process run not found.</p>;
  if (state.kind === 'error') return <p role="alert">The page could not be loaded.</p>;
  const { run } = state;
  return (
    <>
      <h1>{run.title}</h1>
      <p className="run-meta">
        <code>{run.processId}</code> · started {new Date(run.startedAt).toLocaleString()}
        {run.trigger === undefined ? null : (
          <span>
            {' '}
            by the trigger <code>{run.trigger}</code>
          </span>
        )}
      </p>
      <p className={`run-status run-status-${run.status}`}>{statusLine(run)}</p>
      <ol className="run-steps">
        {run.steps.map((step, i) => (
          <li key={step.id}>
            <span>{String(i + 1)}</span>
            <strong>{step.id}</strong> {step.operation === '' ? null : <code>{step.operation}</code>} <span>{stepText(step)}</span>
            {step.code === undefined ? null : (
              <>
                {' '}
                <code>{step.code}</code>
              </>
            )}
            {step.changeset === undefined ? null : (
              <>
                {' '}
                {step.changeset.visible ? (
                  <a href={changesetPath(step.changeset.id)}>
                    <StatusBadge status={step.changeset.status} />
                  </a>
                ) : (
                  <StatusBadge status={step.changeset.status} />
                )}
              </>
            )}
          </li>
        ))}
      </ol>
    </>
  );
}
