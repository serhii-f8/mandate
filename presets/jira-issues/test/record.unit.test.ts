// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** The scrub rule of scripts/record.mjs (PSET-7). The script itself has not been run. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createScrubber } from '../scripts/record.mjs';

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
