// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { formatDateTime, StatusBadge, usePolling } from '@mandate/widgets';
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

type Step = ProcessRunDetail['steps'][number];

function stepText(step: Pick<Step, 'status' | 'wait'>): string {
  if (step.status === 'waiting' && step.wait !== undefined) return WAIT_TEXT[step.wait] ?? 'Waiting';
  return STEP_TEXT[step.status] ?? step.status;
}

/** "45 seconds", "2 minutes", "3 hours": the pause between two looks, in the largest unit that is whole. */
function pause(seconds: number): string {
  const [n, unit] = seconds % 3600 === 0 ? [seconds / 3600, 'hour'] : seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second'];
  return `${String(n)} ${unit}${n === 1 ? '' : 's'}`;
}

/** PRC-14: while a step waits for a time or a condition, until when; otherwise the status in words. */
function StepStatus({ step }: { step: Step }): ReactElement {
  if (step.status !== 'waiting' || step.wait === undefined || step.until === undefined) return <>{stepText(step)}</>;
  const until = <time dateTime={step.until}>{formatDateTime(step.until)}</time>;
  if (step.wait === 'time') return <>Waiting until {until}</>;
  return step.every === undefined ? <>Waiting for its condition, gives up {until}</> : <>Checks every {pause(step.every)}, gives up {until}</>;
}

const RUN_TEXT: Readonly<Record<string, string>> = { running: 'Running', completed: 'Completed', cancelled: 'Cancelled' };

function statusLine(run: ProcessRunDetail): string {
  if (run.status !== 'stopped') return RUN_TEXT[run.status] ?? run.status;
  return run.stopCode === undefined ? 'Stopped' : `Stopped: ${STOP_CODE_TEXT[run.stopCode] ?? run.stopCode}`;
}

/** Where a step stands, for the mark beside it: the words stay in `stepText`. */
const STEP_STATE: Readonly<Record<string, string>> = {
  pending: 'pending',
  read_done: 'done',
  completed: 'done',
  skipped_empty: 'skipped',
  waiting: 'current',
  stopped: 'stopped',
};

const DONE = new Set(['read_done', 'completed', 'skipped_empty']);

/**
 * Container of `/app/processes/:id` (UI-8): where a run stands. Read-only: the steps in order, each
 * with its operation and status, and a link to the change-set of a write step when the server said
 * the viewer may open it. Nothing a step read and no input is in the answer (SEC-3). While the run
 * is running the page reads it again on the schedule of the other live views.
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

  // A refresh that fails keeps what the page shows: the next one may succeed, and a lost session
  // starts the login like the first read does.
  const refresh = useCallback(
    () =>
      api.processRun(id).then(
        (run) => {
          setState({ kind: 'ready', run });
        },
        (error: unknown) => {
          if (error instanceof Unauthenticated) void toLogin(processRunPath(id), false);
        },
      ),
    [api, id],
  );
  const polling = usePolling(state.kind === 'ready' && state.run.status === 'running', refresh);

  if (state.kind === 'loading') return <p>Loading…</p>;
  if (state.kind === 'not_found') return <p>Process run not found.</p>;
  if (state.kind === 'error') return <p role="alert">The page could not be loaded.</p>;
  const { run } = state;
  const done = run.steps.filter((step) => DONE.has(step.status)).length;
  return (
    <>
      <h1>{run.title}</h1>
      <p className="run-meta">
        <code>{run.processId}</code> · started <time dateTime={run.startedAt}>{formatDateTime(run.startedAt)}</time>
        {run.trigger === undefined ? null : (
          <span>
            {' '}
            by the trigger <code>{run.trigger}</code>
          </span>
        )}
        {run.progressedAt === undefined ? null : (
          <span>
            {' '}
            · last moved <time dateTime={run.progressedAt}>{formatDateTime(run.progressedAt)}</time>
          </span>
        )}
      </p>
      <div className="run-sheet">
        <div className="run-state" data-status={run.status}>
          <p className={`run-status run-status-${run.status}`}>{statusLine(run)}</p>
          <p className="run-count">{`${String(done)} of ${String(run.steps.length)} steps done`}</p>
          {run.status === 'running' && polling.stopped ? (
            <button type="button" onClick={polling.restart}>
              Check again
            </button>
          ) : null}
        </div>
        <ol className="run-steps">
          {run.steps.map((step, i) => {
            const state = STEP_STATE[step.status] ?? 'pending';
            return (
              <li key={step.id} data-state={state} {...(state === 'current' ? { 'aria-current': 'step' as const } : {})}>
                <span className="run-step-number">{String(i + 1)}</span>
                <div className="run-step">
                  <strong>{step.id}</strong> {step.operation === '' ? null : <code>{step.operation}</code>} <span className="run-step-status">
                    <StepStatus step={step} />
                  </span>
                  {step.code === undefined ? null : (
                    <>
                      {' '}
                      <code className="run-step-code">{step.code}</code>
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
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </>
  );
}
