#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Records the contract-test exchanges from the GitLab sandbox (NFR-17, deploy/sandbox/gitlab).
// Needs GITLAB_SANDBOX_URL (the root of the installation, without /api/v4) and
// GITLAB_SANDBOX_TOKEN (bash deploy/sandbox/gitlab/token.sh), against the seeded state
// (node deploy/sandbox/gitlab/seed.mjs <url>).
//   pnpm --filter @mandate/gitlab-issues record
// Writes test/recordings/<case>.json from test/cases.json (reads, one request each) and
// test/recordings/write/<case>.json from test/write-cases.json (writes, the steps in order), and
// test/recordings/observed/<case>.json from test/observation-cases.json: requests the preset never
// sends, because its input schemas refuse them, kept as the evidence of what GitLab does with a
// quick action. The contract test replays the first two directories and reads the third. Each
// file is { "exchanges": [ { request: {method, path, query?, body?}, response: {status, body?} } ] },
// the type RecordedExchange of @mandate/testing, with the path as the preset sends it (from
// /api/v4 on). A recording of a case that no longer exists is removed.
//
// The requests are sent the way the preset sends them: the token alone in PRIVATE-TOKEN, a JSON
// body on a write. No request or response header is ever written and the token is never printed.
// One value is changed in what GitLab answered: every `avatar_url` becomes null. It is a link to
// an outside avatar service built from a hash of the user's email address, so it names a real
// host and identifies a mailbox (PSET-7). A recording that still holds the token, a loopback
// host or an `@` is refused and not written.
//
// After each write or observation case the script puts back what the case changed: an issue that
// a PUT or a new comment addressed is closed or reopened to the state read before the case, a
// created comment is deleted and a created issue is deleted. Deleting an issue needs the Owner role or an administrator; when
// GitLab refuses, the script says so and the issue stays. What stays in any case: the state
// changes in the issues' history, the `updated_at` times, and the number of a deleted issue, which
// GitLab does not give out again, so the created issue has a higher number on every run.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const baseUrl = (process.env.GITLAB_SANDBOX_URL ?? '').replace(/\/+$/, '');
const token = (process.env.GITLAB_SANDBOX_TOKEN ?? '').trim();
if (baseUrl === '' || token === '') {
  console.error('set GITLAB_SANDBOX_URL and GITLAB_SANDBOX_TOKEN');
  process.exit(2);
}

const ISSUES = /^(\/api\/v4\/projects\/[1-9][0-9]*\/issues)$/;
const ISSUE = /^(\/api\/v4\/projects\/[1-9][0-9]*\/issues\/[1-9][0-9]*)$/;
const NOTES = /^(\/api\/v4\/projects\/[1-9][0-9]*\/issues\/[1-9][0-9]*\/notes)$/;
/** What no recording may hold, compared in lower case. The token itself is checked as well. */
const FORBIDDEN = ['glpat-', 'gldt-', 'glrt-', 'private-token', 'authorization', 'bearer ', '127.0.0.1', 'localhost', '@'];

/** One request, sent as the preset sends it. Throws without the token: only the method, path and status are named. */
async function call(method, path, query, json) {
  const qs = query === undefined ? '' : `?${new URLSearchParams(query).toString()}`;
  const headers = { accept: 'application/json', 'private-token': token };
  const init = json === undefined ? { method, headers } : { method, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(json) };
  let res;
  try {
    res = await fetch(`${baseUrl}${path}${qs}`, init);
  } catch {
    throw new Error(`${method} ${path}: no answer from the sandbox`);
  }
  const text = await res.text();
  let body;
  if (text !== '') {
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`${method} ${path}: HTTP ${res.status}, not JSON`);
    }
  }
  return { status: res.status, body };
}

/** The value with every `avatar_url` set to null (see the header of this file). */
function withoutAvatars(value) {
  if (Array.isArray(value)) return value.map(withoutAvatars);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'avatar_url' ? null : withoutAvatars(v)]));
  }
  return value;
}

async function exchange(step) {
  const response = await call(step.method, step.path, step.query, step.body);
  const request = { method: step.method, path: step.path, ...(step.query === undefined ? {} : { query: step.query }), ...(step.body === undefined ? {} : { body: step.body }) };
  return { request, response: response.body === undefined ? { status: response.status } : { status: response.status, body: withoutAvatars(response.body) } };
}

/** Fails loudly instead of writing anything that looks like a credential, a loopback host or an email address. */
function assertClean(text, what) {
  const lower = text.toLowerCase();
  if (lower.includes(token.toLowerCase())) throw new Error(`${what} contains the token; not written`);
  const found = FORBIDDEN.find((x) => lower.includes(x));
  if (found !== undefined) throw new Error(`${what} contains "${found}"; not written`);
}

async function save(dir, name, exchanges) {
  const text = `${JSON.stringify({ exchanges }, null, 2)}\n`;
  assertClean(text, `recording ${name}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.json`), text);
  console.log(`${dir.slice(root.length + 1)}/${name}.json written (${exchanges.map((e) => e.response.status).join(',')})`);
}

/** Removes the recordings in `dir` whose case is gone. */
async function removeStale(dir, names) {
  await mkdir(dir, { recursive: true });
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || names.includes(entry.name.slice(0, -5))) continue;
    await rm(join(dir, entry.name));
    console.log(`${dir.slice(root.length + 1)}/${entry.name} removed (no such case)`);
  }
}

/** The path of the issue a step can change: a PUT on the issue, or a POST of a comment (a quick action in it). */
function changedIssue(step) {
  if (step.method === 'PUT' && ISSUE.test(step.path)) return step.path;
  if (step.method === 'POST' && NOTES.test(step.path)) return step.path.slice(0, -'/notes'.length);
  return undefined;
}

/** The state of each existing issue that the case can change, by path. */
async function statesBefore(steps) {
  const states = new Map();
  for (const step of steps) {
    const path = changedIssue(step);
    if (path === undefined || states.has(path)) continue;
    const now = await call('GET', path);
    if (now.status === 200 && (now.body?.state === 'opened' || now.body?.state === 'closed')) states.set(path, now.body.state);
  }
  return states;
}

/** Puts back what a write case changed; returns what could not be put back. */
async function restore(states, created) {
  const left = [];
  for (const path of created.notes) {
    const res = await call('DELETE', path);
    if (res.status !== 204) left.push(`comment ${path} (HTTP ${res.status})`);
  }
  for (const path of created.issues) {
    const res = await call('DELETE', path);
    if (res.status !== 204) left.push(`issue ${path} (HTTP ${res.status})`);
  }
  for (const [path, state] of states) {
    const now = await call('GET', path);
    if (now.status === 200 && now.body?.state === state) continue;
    const res = await call('PUT', path, undefined, { state_event: state === 'closed' ? 'close' : 'reopen' });
    if (res.status !== 200 || res.body?.state !== state) left.push(`state of ${path} (HTTP ${res.status})`);
  }
  return left;
}

/** Records the cases of `file`, each a list of steps, into `dir`, and puts back what each one changed. */
async function recordSteps(file, dir) {
  const cases = JSON.parse(await readFile(join(root, 'test', file), 'utf8'));
  await removeStale(dir, cases.map((c) => c.name));
  for (const c of cases) {
    const exchanges = [];
    const created = { issues: [], notes: [] };
    const states = await statesBefore(c.steps);
    let left;
    try {
      for (const step of c.steps) {
        const ex = await exchange(step);
        exchanges.push(ex);
        if (step.method !== 'POST' || ex.response.status !== 201) continue;
        // Identifiers GitLab assigned; they are used only to remove what the case created.
        if (ISSUES.test(step.path) && Number.isSafeInteger(ex.response.body?.iid)) created.issues.push(`${step.path}/${String(ex.response.body.iid)}`);
        if (NOTES.test(step.path) && Number.isSafeInteger(ex.response.body?.id)) created.notes.push(`${step.path}/${String(ex.response.body.id)}`);
      }
    } finally {
      left = await restore(states, created);
    }
    await save(dir, c.name, exchanges);
    for (const what of left) console.log(`  not put back, stays in the sandbox: ${what}`);
  }
}

async function main() {
  const readDir = join(root, 'test', 'recordings');
  const cases = JSON.parse(await readFile(join(root, 'test', 'cases.json'), 'utf8'));
  await removeStale(readDir, cases.map((c) => c.name));
  for (const c of cases) await save(readDir, c.name, [await exchange(c.request)]);
  await recordSteps('write-cases.json', join(readDir, 'write'));
  await recordSteps('observation-cases.json', join(readDir, 'observed'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'record failed');
  process.exit(1);
});
