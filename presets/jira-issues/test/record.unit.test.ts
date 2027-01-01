// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** The scrub rule of scripts/record.mjs (PSET-7). The script itself has not been run. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createIdNames, createScrubber } from '../scripts/record.mjs';

const TOKEN = 'sandbox-token-value';
const EMAIL = 'owner@mail.example.test';
const scrubber = (): ((value: unknown) => unknown) => createScrubber({ site: 'https://real-site.vendor.example.test', email: EMAIL, token: TOKEN });
const user = (name: string, accountId: string): Record<string, unknown> => ({
  self: `https://real-site.vendor.example.test/rest/api/3/user?accountId=${encodeURIComponent(accountId)}`,
  accountId,
  displayName: name,
  emailAddress: `${accountId.slice(0, 4)}@mail.example.test`,
  avatarUrls: { '48x48': 'https://avatars.vendor.example.test/initials/JD-1.png' },
  timeZone: 'Europe/Somewhere',
  active: true,
});

describe('PSET-7 record script scrub', () => {
  it('PSET-7 replaces the site host, account IDs, display names, e-mail addresses and avatar addresses', () => {
    const scrub = scrubber();
    const out = scrub({
      self: 'https://real-site.vendor.example.test/rest/api/3/issue/10204',
      key: 'WEB-4',
      fields: {
        summary: 'Ask Jane Doe (jane@mail.example.test) at real-site.vendor.example.test',
        description: { type: 'mention', attrs: { id: '557058:aa-bb', text: '@Jane Doe' } },
        assignee: user('Jane Doe', '557058:aa-bb'),
        creator: user('Bob', '5b10a2844c20165700ede21g'),
        project: { key: 'WEB', avatarUrls: { '48x48': 'https://real-site.vendor.example.test/avatar/1' } },
        status: { iconUrl: 'https://cdn.vendor.example.test:8443/icon.png', name: 'To Do' },
      },
      labels: ['docs'],
      count: 4,
    });
    expect(out).toEqual({
      self: 'https://jira.example.test/rest/api/3/issue/10204',
      key: 'WEB-4',
      fields: {
        summary: 'Ask User 1 ((address removed)) at jira.example.test',
        description: { type: 'mention', attrs: { id: 'account-1', text: 'User 1' } },
        assignee: { self: 'https://jira.example.test/rest/api/3/user?accountId=account-1', accountId: 'account-1', displayName: 'User 1', active: true },
        creator: { self: 'https://jira.example.test/rest/api/3/user?accountId=account-2', accountId: 'account-2', displayName: 'User 2', active: true },
        project: { key: 'WEB' },
        status: { iconUrl: 'https://other.example.test/icon.png', name: 'To Do' },
      },
      labels: ['docs'],
      count: 4,
    });
    // The same account keeps its number over the whole run.
    expect(scrub(user('Bob', '5b10a2844c20165700ede21g'))).toMatchObject({ accountId: 'account-2', displayName: 'User 2' });
  });

  it('PSET-7 refuses a token-like value, and the token it was called with, also as basic authentication sends it', () => {
    const basic = Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64');
    for (const value of [`ATATT3x${'A'.repeat(40)}`, `Basic ${'b'.repeat(24)}`, 'Bearer abcdefghijklmnop', TOKEN, basic]) expect(() => scrubber()({ body: `see ${value}` }), value.slice(0, 8)).toThrow('token-like');
  });

  it('PSET-7 the script exits 2 without its three variables or with an address that is no https origin, and sends nothing', () => {
    const script = fileURLToPath(new URL('../scripts/record.mjs', import.meta.url));
    const all = { JIRA_SANDBOX_URL: 'https://jira.example.test', JIRA_SANDBOX_EMAIL: EMAIL, JIRA_SANDBOX_TOKEN: TOKEN };
    for (const env of [{}, { ...all, JIRA_SANDBOX_URL: '' }, { ...all, JIRA_SANDBOX_EMAIL: '' }, { ...all, JIRA_SANDBOX_TOKEN: '' }, { ...all, JIRA_SANDBOX_URL: 'http://jira.example.test' }, { ...all, JIRA_SANDBOX_URL: 'https://jira.example.test/x' }]) {
      const run = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain('JIRA_SANDBOX_URL');
      expect(run.stderr).not.toContain(TOKEN);
    }
  });
});

describe('PSET-7 record script IDs', () => {
  const API = '/rest/api/3';
  // The sandbox's IDs are chosen to collide with those of the written cases, across kinds too.
  const versions = ([['0.9', '10001'], ['1.0', '10101'], ['1.1', '10100'], ['2.0', '11']] as const).map(([name, id]) => ({ name, id }));
  const statuses = ([['To Do', '10001'], ['In Progress', '10000'], ['In Review', '41'], ['Done', '10099']] as const).map(([name, id]) => ({ name, id }));
  const way = (id: string, name: string): Record<string, unknown> => ({ id, to: { self: `https://jira.example.test${API}/status/${id}`, id: statuses.find((s) => s.name === name)?.id, name } });
  const transitionsStep = { method: 'GET', path: `${API}/issue/WEB-4/transitions` };

  it('PSET-7 a request gets the ID of its own kind, in one pass, where the request holds one', () => {
    const ids = createIdNames({ versions, statuses });
    expect(ids.toSandbox({ method: 'PUT', path: `${API}/version/10101`, body: { released: true } })).toEqual({ method: 'PUT', path: `${API}/version/10100`, body: { released: true } });
    expect(ids.toSandbox({ method: 'GET', path: `${API}/search/jql`, query: { jql: 'status in (10001, 10003) AND fixVersion = 10100 AND summary ~ "10101"', maxResults: '100' } }).query).toEqual({ jql: 'status in (10000, 10099) AND fixVersion = 10101 AND summary ~ "10101"', maxResults: '100' });
    expect(ids.toSandbox({ method: 'PUT', path: `${API}/issue/WEB-4`, body: { fields: { summary: '10101', fixVersions: [{ id: '10101' }] } } }).body).toEqual({ fields: { summary: '10101', fixVersions: [{ id: '10100' }] } });
    ids.learn(transitionsStep, { transitions: [way('21', 'In Progress'), way('11', 'Done'), way('41', 'Done')] });
    expect(ids.toSandbox({ method: 'POST', path: transitionsStep.path, body: { transition: { id: '11' } } }).body).toEqual({ transition: { id: '21' } });
  });

  it('PSET-7 an ID nobody knows stops a write and is sent as it is by a read', () => {
    const ids = createIdNames({ versions, statuses });
    expect(ids.toSandbox({ method: 'GET', path: `${API}/version/999` }).path).toBe(`${API}/version/999`);
    expect(() => ids.toSandbox({ method: 'PUT', path: `${API}/version/999`, body: {} })).toThrow('999');
    expect(() => ids.toSandbox({ method: 'POST', path: transitionsStep.path, body: { transition: { id: '11' } } })).toThrow('11');
  });

  it('PSET-7 an answer gets the written IDs by position; a project, a time and a text keep their digits', () => {
    const ids = createIdNames({ versions, statuses });
    const url = (kind: string, id: string): string => `https://jira.example.test${API}/${kind}/${id}`;
    const version = { self: url('version', '10101'), id: '10101', name: '1.0', projectId: 10_101 };
    expect(ids.toRecorded({ method: 'GET', path: `${API}/project/WEB/versions` }, [version])).toEqual([{ ...version, self: url('version', '10100'), id: '10100' }]);
    const fields = { summary: '10101', updated: '2026-12-11T11:41:00.000+0100', project: { id: '10101', key: 'WEB' } };
    const issue = { id: '10101', key: 'WEB-4', fields: { ...fields, status: { self: url('status', '10001'), id: '10001', name: 'To Do' }, fixVersions: [version] } };
    expect(ids.toRecorded({ method: 'GET', path: `${API}/issue/WEB-4` }, issue)).toEqual({ id: '10101', key: 'WEB-4', fields: { ...fields, status: { self: url('status', '10000'), id: '10000', name: 'To Do' }, fixVersions: [{ ...version, self: url('version', '10100'), id: '10100' }] } });
    const answer = ids.toRecorded(transitionsStep, { transitions: [way('11', 'To Do'), way('31', 'In Review'), way('61', 'Done')] }) as { transitions: { id: string; to: { id: string } }[] };
    expect(answer.transitions.map((t) => [t.id, t.to.id])).toEqual([['41', '10000'], ['51', '10002'], ['61', '10003']]);
    expect(() => ids.toRecorded(transitionsStep, { transitions: [way('1', 'Blocked')] })).toThrow('workflow');
  });

  it('PSET-7 page tokens are named by their place in the walk', () => {
    const ids = createIdNames({ versions, statuses });
    const first = { method: 'GET', path: `${API}/search/jql`, query: { jql: 'x' } };
    const second = { ...first, query: { jql: 'x', nextPageToken: 'page-token-2' } };
    ids.learn(first, { nextPageToken: 'real-a', issues: [] });
    expect(ids.toRecorded(first, { nextPageToken: 'real-a', issues: [] })).toEqual({ nextPageToken: 'page-token-2', issues: [] });
    expect(ids.toSandbox(second).query).toEqual({ jql: 'x', nextPageToken: 'real-a' });
    expect(ids.toRecorded(second, { nextPageToken: 'real-b' })).toEqual({ nextPageToken: 'page-token-3' });
  });
});
