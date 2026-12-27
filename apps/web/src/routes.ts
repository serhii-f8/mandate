// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
export type Route = { kind: 'index' } | { kind: 'credentials' } | { kind: 'approvals' } | { kind: 'audit' } | { kind: 'files' } | { kind: 'changeset'; id: string } | { kind: 'processes' } | { kind: 'process'; id: string } | { kind: 'reports' } | { kind: 'report'; id: string } | { kind: 'not_found' };

/** UI-9: the shape of a report ID, as the configuration takes it. */
const REPORT_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** UI-11: the list of process runs. */
export const PROCESSES_PATH = '/app/processes';

/** Maps a path under `/app` to a page; any other path or a malformed change-set id is `not_found` (UI-2). */
export function route(pathname: string): Route {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/app') return { kind: 'index' };
  if (path === '/app/credentials') return { kind: 'credentials' };
  if (path === '/app/approvals') return { kind: 'approvals' };
  if (path === '/app/audit') return { kind: 'audit' };
  if (path === '/app/files') return { kind: 'files' };
  const m = /^\/app\/changesets\/([^/]+)$/.exec(path);
  if (m?.[1] !== undefined && UUID.test(m[1])) return { kind: 'changeset', id: m[1] };
  if (path === PROCESSES_PATH) return { kind: 'processes' };
  const p = /^\/app\/processes\/([^/]+)$/.exec(path);
  if (p?.[1] !== undefined && UUID.test(p[1])) return { kind: 'process', id: p[1] };
  if (path === '/app/reports') return { kind: 'reports' };
  const r = /^\/app\/reports\/([^/]+)$/.exec(path);
  if (r?.[1] !== undefined && r[1].length <= 128 && REPORT_ID.test(r[1])) return { kind: 'report', id: r[1] };
  return { kind: 'not_found' };
}

export const changesetPath = (id: string): string => `/app/changesets/${id}`;

/** UI-8: the page of a process run. */
export const processRunPath = (id: string): string => `/app/processes/${id}`;

/** UI-9: the page of a report. */
export const reportPath = (id: string): string => `/app/reports/${id}`;
