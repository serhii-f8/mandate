// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** The scrub rule of scripts/record.mjs (PSET-7). The script itself has not been run. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createScrubber } from '../scripts/record.mjs';

const TOKEN = 'sandbox-token-value';
const scrubber = (): ((value: unknown) => unknown) => createScrubber({ repo: 'Real-Org/Real.Repo', token: TOKEN });
const user = (login: string, id: number): Record<string, unknown> => ({
  login,
  id,
  node_id: 'MDQ6VXNlcjE=',
  gravatar_id: 'abc',
  email: `${login}@mail.example.test`,
  avatar_url: `https://avatars.vendor.example.test/u/${String(id)}?v=4`,
  html_url: `https://vendor.example.test/${login}`,
  url: `https://api.vendor.example.test/users/${login}`,
});

describe('PSET-7 record script scrub', () => {
  it('PSET-7 replaces account names, e-mail addresses, and the hosts of avatars and pages', () => {
    const scrub = scrubber();
    const out = scrub({
      url: 'https://api.vendor.example.test/repos/Real-Org/Real.Repo/issues/4',
      html_url: 'https://vendor.example.test/real-org/real.repo/issues/4',
      title: 'Ask jane-doe, not jane-doe-2',
      body: 'Mail jane.doe@mail.example.test or see https://intranet.example.test:8443/x?y=1 (@jane-doe)',
      user: user('jane-doe', 4711),
      assignees: [user('bob', 4712)],
      performed_via_github_app: { id: 1, name: 'Private app' },
      number: 4,
      milestone: null,
    });
    expect(out).toEqual({
      url: 'https://github-api.example.test/repos/acme/website/issues/4',
      html_url: 'https://github.example.test/acme/website/issues/4',
      title: 'Ask user-1, not jane-doe-2',
      body: 'Mail (address removed) or see https://other.example.test/x?y=1 (user-1)',
      user: { login: 'user-1', id: 1, node_id: '', gravatar_id: '', email: '', avatar_url: 'https://avatars.example.test/u/1', html_url: 'https://github.example.test/user-1', url: 'https://github-api.example.test/users/user-1' },
      assignees: [{ login: 'user-2', id: 2, node_id: '', gravatar_id: '', email: '', avatar_url: 'https://avatars.example.test/u/2', html_url: 'https://github.example.test/user-2', url: 'https://github-api.example.test/users/user-2' }],
      performed_via_github_app: null,
      number: 4,
      milestone: null,
    });
    // The same account keeps its name over the whole run.
    expect(scrub(user('bob', 4712))).toMatchObject({ login: 'user-2', id: 2 });
  });

  it('PSET-7 refuses a token-like value, and the token it was called with', () => {
    const fakes = [`ghp_${'A'.repeat(36)}`, `gho_${'b'.repeat(36)}`, `github_pat_${'A1'.repeat(20)}`, 'Bearer abcdefghijklmnop', TOKEN];
    for (const value of fakes) expect(() => scrubber()({ body: `see ${value}` }), value.slice(0, 8)).toThrow('token-like');
  });

  it('PSET-7 the script exits 2 without its repository or token and sends nothing', () => {
    const script = fileURLToPath(new URL('../scripts/record.mjs', import.meta.url));
    for (const env of [{}, { GITHUB_SANDBOX_REPO: 'acme/website' }, { GITHUB_SANDBOX_TOKEN: TOKEN }]) {
      const run = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain('GITHUB_SANDBOX_REPO');
    }
  });
});
