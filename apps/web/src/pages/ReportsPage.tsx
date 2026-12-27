// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { createApi, toLogin, Unauthenticated, type ReportDescription } from '../api.js';
import { reportPath } from '../routes.js';

type State = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; reports: ReportDescription[] };

/** Container of `/app/reports` (UI-9): the reports a role of the viewer lists. The api decides which (SEC-1). */
export function ReportsPage(): ReactElement {
  const api = useMemo(() => createApi(), []);
  const [state, setState] = useState<State>({ kind: 'loading' });
  useEffect(() => {
    let live = true;
    api.reports().then(
      (reports) => {
        if (live) setState({ kind: 'ready', reports });
      },
      (error: unknown) => {
        if (error instanceof Unauthenticated) void toLogin('/app/reports', false);
        else if (live) setState({ kind: 'error' });
      },
    );
    return () => {
      live = false;
    };
  }, [api]);

  return (
    <>
      <h1>Reports</h1>
      {state.kind === 'loading' ? <p>Loading…</p> : null}
      {state.kind === 'error' ? <p role="alert">The page could not be loaded.</p> : null}
      {state.kind === 'ready' && state.reports.length === 0 ? <p>No report is available to you.</p> : null}
      {state.kind === 'ready' && state.reports.length > 0 ? (
        <ul className="destinations">
          {state.reports.map((report) => (
            <li key={report.id}>
              <a href={reportPath(report.id)}>{report.title}</a>
              {report.description === undefined ? null : <p>{report.description}</p>}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
