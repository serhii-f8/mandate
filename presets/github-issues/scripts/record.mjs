#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Records the contract-test responses from a repository of a GitHub sandbox organization (NFR-17).
// NOT RUN YET: the committed recordings were written from GitHub's OpenAPI description and
// documentation, and this script is how they are replaced once a sandbox exists.
// Needs GITHUB_SANDBOX_REPO (owner/repo) and GITHUB_SANDBOX_TOKEN, a fine-grained personal access
// token for that repository only, with the repository permission "Issues" (read and write).
//   pnpm --filter @mandate/github-issues record
// Writes test/recordings/<case>.json from test/cases.json and test/recordings/write/<case>.json
// from test/write-cases.json. Each file is { "exchanges": [ { request: {method, path, query?, body?},
// response: {status, body} } ] }, the type RecordedExchange of @mandate/testing. No header is
// written and the token is never printed. What GitHub answered is scrubbed (createScrubber) and a
// recording that still looks like it holds a token or an address is not written (PSET-7).
//
// The cases name numbers, and GitHub numbers issues and pull requests together in the order they
// are created, so the repository must be a new one, set up by hand in this order:
//   labels      exactly bug, docs, feature, triage
//   milestones  1.0 (closed, due 2026-12-15), 1.1 (open, no due date)
//   1 pull request [docs]; 2 issue, closed [bug, triage] 1.0; 3 pull request; 4 issue [docs], no text;
//   5 issue, closed [bug] 1.1; 6 and 7 pull requests; 8 issue [docs]; 9 issue [bug, triage] 1.1, one assignee
// All pull requests and every issue not called closed are open; the titles are "Website issue <n>"
// and "Website pull request <n>". The script checks this first and stops when it differs. The write
// cases change issue 4 and the two milestones only; after each of them title, state, milestone and
// labels are put back and the comment is deleted.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_ROOT = 'https://api.github.com';
const HEADERS = { accept: 'application/json', 'user-agent': 'mandate-github-issues', 'x-github-api-version': '2026-03-10' };
/** What the recordings call the repository. */
const RECORDED_REPO = 'acme/website';
const HOSTS = { api: 'github-api.example.test', avatars: 'avatars.example.test', page: 'github.example.test', other: 'other.example.test' };
const PAGE_KEYS = new Set(['html_url', 'diff_url', 'patch_url']);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** GitHub's token prefixes, and anything sent as a bearer token. */
const TOKEN_LIKE = /\bgh[a-z]_[A-Za-z0-9_]{16,}|\bgithub_pat_[A-Za-z0-9_]{16,}|\bbearer\s+[A-Za-z0-9._~+/-]{12,}/i;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const quoted = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The name as a whole login, in any case, with or without the @ of a mention. */
const asLogin = (name) => new RegExp(`(?<![A-Za-z0-9-])@?${quoted(name)}(?![A-Za-z0-9-])`, 'gi');

/**
 * The scrub rule, with the names of one run: what it answers names no account, no e-mail address and
 * no host of GitHub. Every account (an object with `login`) becomes user-<n>, in all texts; the
 * repository becomes acme/website; the host of every address becomes an example host; opaque node
 * IDs, which encode account IDs, and the app that acted are emptied. Throws on a token-like value.
 */
export function createScrubber({ repo, token }) {
  const [owner = ''] = repo.split('/');
  /** Login in lower case -> its number, in order of appearance. */
  const accounts = new Map();

  function collect(value) {
    if (Array.isArray(value)) value.forEach(collect);
    else if (isObject(value)) {
      if (typeof value.login === 'string' && value.login.toLowerCase() !== owner.toLowerCase() && !accounts.has(value.login.toLowerCase())) accounts.set(value.login.toLowerCase(), accounts.size + 1);
      Object.values(value).forEach(collect);
    }
  }

  function hostFor(host, key) {
    if (/^api\./i.test(host)) return HOSTS.api;
    if (/^avatars/i.test(host)) return HOSTS.avatars;
    return PAGE_KEYS.has(key) ? HOSTS.page : HOSTS.other;
  }

  function text(value, key) {
    let out = value.replace(EMAIL, '(address removed)').replace(/(https?:\/\/)([^/\s"'<>)\]\\]+)/gi, (_all, scheme, host) => `${scheme}${hostFor(host, key)}`);
    out = out.replace(new RegExp(quoted(repo), 'gi'), RECORDED_REPO).replace(asLogin(owner), 'acme');
    for (const [login, n] of accounts) out = out.replace(asLogin(login), `user-${n}`);
    return out;
  }

  function scrubbed(value, key) {
    if (typeof value === 'string') return key === 'node_id' || key === 'gravatar_id' || key === 'email' ? '' : text(value, key);
    if (Array.isArray(value)) return value.map((entry) => scrubbed(entry, key));
    if (!isObject(value)) return value;
    if (key === 'performed_via_github_app') return null;
    const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubbed(v, k)]));
    if (typeof value.login === 'string') {
      // 0 is the owner of the repository.
      const n = accounts.get(value.login.toLowerCase()) ?? 0;
      if ('id' in out) out.id = n;
      if ('avatar_url' in out) out.avatar_url = `https://${HOSTS.avatars}/u/${n}`;
    }
    return out;
  }

  return (value) => {
    const raw = JSON.stringify(value) ?? '';
    if (TOKEN_LIKE.test(raw) || (token !== '' && raw.includes(token))) throw new Error('the answer holds a token-like value; not recorded');
    collect(value);
    return scrubbed(value, '');
  };
}

async function main(repo, token) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const scrub = createScrubber({ repo, token });
  /** A path of the cases, which name acme/website, as a path of the sandbox. */
  const real = (path) => path.replace(`/repos/${RECORDED_REPO}`, `/repos/${repo}`);

  async function call(method, path, query, json) {
    const qs = query === undefined ? '' : `?${new URLSearchParams(query).toString()}`;
    const headers = { ...HEADERS, authorization: `Bearer ${token}`, ...(json === undefined ? {} : { 'content-type': 'application/json' }) };
    const res = await fetch(`${API_ROOT}${real(path)}${qs}`, { method, headers, redirect: 'manual', ...(json === undefined ? {} : { body: JSON.stringify(json) }) });
    const answered = await res.text();
    try {
      return { status: res.status, body: answered === '' ? undefined : JSON.parse(answered) };
    } catch {
      throw new Error(`${method} ${path}: HTTP ${res.status}, not JSON`);
    }
  }

  /** The script's own call, never recorded; anything but a 2xx stops the run. */
  async function must(method, path, query, json) {
    const res = await call(method, `/repos/${RECORDED_REPO}${path}`, query, json);
    if (res.status < 200 || res.status > 299) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    return res.body;
  }

  async function assertSeeded() {
    const all = { state: 'all', per_page: '100', page: '1' };
    const names = (list) => list.map((l) => l.name).sort().join(' ');
    const found = [
      names(await must('GET', '/labels', { per_page: '100', page: '1' })),
      ...(await must('GET', '/milestones', all)).map((m) => `${m.number} ${m.title} ${m.state}`).sort(),
      ...(await must('GET', '/issues', all)).map((i) => `${i.number} ${i.pull_request ? 'pull' : 'issue'} ${i.state} [${names(i.labels)}] ${i.milestone?.title ?? '-'}`),
    ];
    const wanted = [
      'bug docs feature triage',
      '1 1.0 closed',
      '2 1.1 open',
      '9 issue open [bug triage] 1.1',
      '8 issue open [docs] -',
      '7 pull open [] -',
      '6 pull open [] -',
      '5 issue closed [bug] 1.1',
      '4 issue open [docs] -',
      '3 pull open [] -',
      '2 issue closed [bug triage] 1.0',
      '1 pull open [docs] -',
    ];
    const wrong = wanted.findIndex((line, i) => found[i] !== line);
    if (wrong >= 0 || found.length !== wanted.length) throw new Error(`the repository is not set up as the head of this script says; expected "${wanted[wrong] ?? 'nothing more'}"`);
  }

  async function record(steps) {
    const exchanges = [];
    for (const step of steps) {
      const answered = await call(step.method, step.path, step.query, step.body);
      exchanges.push({ request: step, response: answered.body === undefined ? { status: answered.status } : answered });
    }
    return exchanges;
  }

  async function save(dir, name, exchanges) {
    const clean = exchanges.map((e) => ({ request: e.request, response: scrub(e.response) }));
    const out = `${JSON.stringify({ exchanges: clean }, null, 2)}\n`;
    if (out.includes('@') || /authorization/i.test(out)) throw new Error(`recording ${name} holds an @ or names a credential header; not written`);
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, `${name}.json`), out);
    console.log(`${dir}/${name}.json written (${clean.map((e) => e.response.status).join(',')})`);
  }

  async function restore(comments) {
    await must('PATCH', '/issues/4', undefined, { title: 'Website issue 4', state: 'open', milestone: null });
    await must('PUT', '/issues/4/labels', undefined, { labels: ['docs'] });
    await must('PATCH', '/milestones/1', undefined, { state: 'closed' });
    await must('PATCH', '/milestones/2', undefined, { state: 'open' });
    for (const id of comments) await must('DELETE', `/issues/comments/${id}`);
  }

  const cases = async (file) => JSON.parse(await readFile(join(root, 'test', file), 'utf8'));
  await assertSeeded();
  for (const c of await cases('cases.json')) await save('test/recordings', c.name, await record(c.exchanges));
  for (const c of await cases('write-cases.json')) {
    const comments = [];
    let exchanges;
    try {
      exchanges = await record(c.steps);
      for (const e of exchanges) if (e.request.method === 'POST' && typeof e.response.body?.id === 'number') comments.push(e.response.body.id);
    } finally {
      await restore(comments);
    }
    await save('test/recordings/write', c.name, exchanges);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = (process.env.GITHUB_SANDBOX_REPO ?? '').trim();
  const token = (process.env.GITHUB_SANDBOX_TOKEN ?? '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || token === '') {
    console.error('set GITHUB_SANDBOX_REPO (owner/repo) and GITHUB_SANDBOX_TOKEN');
    process.exit(2);
  }
  main(repo, token).catch((err) => {
    console.error(err instanceof Error ? err.message : 'record failed');
    process.exit(1);
  });
}
