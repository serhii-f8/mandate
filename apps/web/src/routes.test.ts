// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { changesetPath, PROCESSES_PATH, processRunPath, reportPath, route } from './routes.js';

const ID = '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b';

describe('UI-2 routes', () => {
  it('UI-2 path routing maps /app paths to pages', () => {
    expect(route('/app/')).toEqual({ kind: 'index' });
    expect(route('/app')).toEqual({ kind: 'index' });
    expect(route('/app/credentials')).toEqual({ kind: 'credentials' });
    expect(route('/app/approvals')).toEqual({ kind: 'approvals' });
    expect(route('/app/audit')).toEqual({ kind: 'audit' });
    expect(route('/app/files')).toEqual({ kind: 'files' });
    expect(route('/app/audit/')).toEqual({ kind: 'audit' });
    expect(route(`/app/changesets/${ID}`)).toEqual({ kind: 'changeset', id: ID });
    expect(route(`/app/changesets/${ID}/`)).toEqual({ kind: 'changeset', id: ID });
    expect(route('/app/changesets/x')).toEqual({ kind: 'not_found' });
    expect(route('/app/other')).toEqual({ kind: 'not_found' });
    expect(changesetPath(ID)).toBe(`/app/changesets/${ID}`);
  });

  it('UI-8 a process run has its page; a malformed run ID is not found', () => {
    expect(route(`/app/processes/${ID}`)).toEqual({ kind: 'process', id: ID });
    expect(route(`/app/processes/${ID}/`)).toEqual({ kind: 'process', id: ID });
    expect(route('/app/processes/x')).toEqual({ kind: 'not_found' });
    expect(processRunPath(ID)).toBe(`/app/processes/${ID}`);
  });

  it('UI-11 the list of process runs has its page', () => {
    expect(route('/app/processes')).toEqual({ kind: 'processes' });
    expect(route('/app/processes/')).toEqual({ kind: 'processes' });
    expect(PROCESSES_PATH).toBe('/app/processes');
  });

  it('UI-9 the report list and a report have their pages; a malformed report ID is not found', () => {
    expect(route('/app/reports')).toEqual({ kind: 'reports' });
    expect(route('/app/reports/')).toEqual({ kind: 'reports' });
    expect(route('/app/reports/release.status')).toEqual({ kind: 'report', id: 'release.status' });
    expect(route('/app/reports/Release Status')).toEqual({ kind: 'not_found' });
    expect(route('/app/reports/a/b')).toEqual({ kind: 'not_found' });
    expect(route(`/app/reports/${'x'.repeat(129)}`)).toEqual({ kind: 'not_found' });
    expect(reportPath('release.status')).toBe('/app/reports/release.status');
  });
});
