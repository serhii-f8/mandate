// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { formatDateTime } from '@mandate/widgets';
import { BadQuery, createApi, toLogin, Unauthenticated, type ProcessRunRow, type StartableProcess } from '../api.js';
import { PROCESSES_PATH, processRunPath } from '../routes.js';
import { STOP_CODE_TEXT } from './ProcessRunPage.js';

const STATUSES = ['running', 'stopped', 'completed', 'cancelled'] as const;
type Status = (typeof STATUSES)[number];
const STATUS_TEXT: Readonly<Record<Status, string>> = { running: 'Running', stopped: 'Stopped', completed: 'Completed', cancelled: 'Cancelled' };
/** A status this page does not know, as a newer api may answer, is shown as it is. */
const statusText = (status: string): string => (STATUS_TEXT as Readonly<Record<string, string>>)[status] ?? status;

type State =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; status?: Status; runs: ProcessRunRow[]; next?: string; processes: StartableProcess[]; moreFailed?: true };

/** The status the address asks for; anything that is not one is no filter. */
function statusOf(search: string): Status | undefined {
  const asked = new URLSearchParams(search).get('status');
  return STATUSES.find((status) => status === asked);
}

const filterPath = (status?: Status): string => (status === undefined ? PROCESSES_PATH : `${PROCESSES_PATH}?status=${status}`);

function statusLine(run: ProcessRunRow): string {
  if (run.status !== 'stopped') return statusText(run.status);
  return run.stopCode === undefined ? 'Stopped' : `Stopped: ${STOP_CODE_TEXT[run.stopCode] ?? run.stopCode}`;
}

/** Who started a run: the viewer, a schedule, or (for a viewer of the audit log) the starter the api named. */
function startedBy(run: ProcessRunRow): string {
  if (run.mine) return 'You';
  if (run.trigger !== undefined) return `Schedule ${run.trigger}`;
  return run.starter ?? 'Someone else';
}

/** The inputs a process cannot start without, as its schema names them. */
function needs(process: StartableProcess): string[] {
  const required = process.inputSchema.required;
  return Array.isArray(required) ? required.filter((name): name is string => typeof name === 'string') : [];
}

/**
 * Container of `/app/processes` (UI-11): the runs the viewer may see, newest first, and the
 * processes the viewer can start. Read-only: a run is started from an AI client or by a schedule,
 * and cancelled with a tool. The api decides what is listed (SEC-1); a row holds no input (SEC-3).
 */
export function ProcessesPage(): ReactElement {
  const api = useMemo(() => createApi(), []);
  const [state, setState] = useState<State>({ kind: 'loading' });
  /** The cursor a "Show more" is out for. */
  const asking = useRef<string | undefined>(undefined);

  useEffect(() => {
    let live = true;
    const asked = statusOf(window.location.search);
    const fail = (error: unknown): void => {
      if (error instanceof Unauthenticated) void toLogin(filterPath(asked), false);
      else if (live) setState({ kind: 'error' });
    };
    const load = (status: Status | undefined): void => {
      Promise.all([api.processRuns(status === undefined ? {} : { status }), api.processes()]).then(
        ([page, processes]) => {
          if (live) setState({ kind: 'ready', ...(status === undefined ? {} : { status }), runs: page.runs, ...(page.nextCursor === undefined ? {} : { next: page.nextCursor }), processes });
        },
        (error: unknown) => {
          // A filter the api refuses is dropped: every run is better than none.
          if (error instanceof BadQuery && status !== undefined) load(undefined);
          else fail(error);
        },
      );
    };
    load(asked);
    return () => {
      live = false;
    };
  }, [api]);

  if (state.kind === 'loading') return <p>Loading…</p>;
  if (state.kind === 'error') return <p role="alert">The page could not be loaded.</p>;
  const { status, runs, next, processes } = state;

  const more = (): void => {
    // One request per cursor: a second press before the answer would add the same runs twice.
    if (next === undefined || asking.current === next) return;
    const asked = next;
    asking.current = asked;
    const done = (): void => {
      if (asking.current === asked) asking.current = undefined;
    };
    api.processRuns({ ...(status === undefined ? {} : { status }), cursor: asked }).then(
      (page) => {
        done();
        setState((s) => {
          if (s.kind !== 'ready' || s.next !== asked) return s;
          const { next: _asked, moreFailed: _cleared, ...kept } = s; // eslint-disable-line @typescript-eslint/no-unused-vars -- replaced by the page's
          return { ...kept, runs: [...s.runs, ...page.runs], ...(page.nextCursor === undefined ? {} : { next: page.nextCursor }) };
        });
      },
      (error: unknown) => {
        done();
        if (error instanceof Unauthenticated) void toLogin(filterPath(status), false);
        // What is listed stays; the button can be pressed again.
        else setState((s) => (s.kind === 'ready' ? { ...s, moreFailed: true } : s));
      },
    );
  };

  return (
    <>
      <h1>Processes</h1>
      <nav className="run-filter" aria-label="Status">
        {[undefined, ...STATUSES].map((option) => (
          <a key={option ?? 'all'} href={filterPath(option)} {...(option === status ? { 'aria-current': 'page' as const } : {})}>
            {option === undefined ? 'All' : STATUS_TEXT[option]}
          </a>
        ))}
      </nav>
      {runs.length === 0 ? (
        <p className="empty">{status === undefined ? 'No process run yet.' : `No run is ${status}.`}</p>
      ) : (
        <table className="runs">
          <thead>
            <tr>
              <th scope="col">Process</th>
              <th scope="col">Status</th>
              <th scope="col">Started</th>
              <th scope="col">Last moved</th>
              <th scope="col">Started by</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id} data-status={run.status}>
                <td>
                  <a href={processRunPath(run.id)}>{run.title}</a>
                </td>
                <td className="run-row-status">{statusLine(run)}</td>
                <td>
                  <time dateTime={run.startedAt}>{formatDateTime(run.startedAt)}</time>
                </td>
                <td>
                  <time dateTime={run.progressedAt}>{formatDateTime(run.progressedAt)}</time>
                </td>
                <td>{startedBy(run)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next === undefined ? null : (
        <p>
          <button type="button" onClick={more}>
            Show more
          </button>
        </p>
      )}
      {state.moreFailed === true ? <p role="alert">More runs could not be loaded. Try again.</p> : null}
      <section className="startable" aria-labelledby="startable-heading">
        <h2 id="startable-heading">Processes you can start</h2>
        {processes.length === 0 ? (
          <p>No process is available for you to start.</p>
        ) : (
          <>
            <p>Start one from your AI client: ask it to run the process, and it will ask you for what the process needs. This page shows where a run stands.</p>
            <ul className="destinations">
              {processes.map((process) => {
                const required = needs(process);
                return (
                  <li key={process.id}>
                    <strong>{process.title}</strong> <code>{process.id}</code>
                    {process.description === undefined ? null : <p>{process.description}</p>}
                    {required.length === 0 ? null : <p>Needs {required.join(', ')}</p>}
                    {process.triggers.map((trigger) => (
                      <p key={trigger.id}>
                        Started by the schedule {trigger.id}: <code>{trigger.schedule}</code> ({trigger.timeZone})
                      </p>
                    ))}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </section>
    </>
  );
}
