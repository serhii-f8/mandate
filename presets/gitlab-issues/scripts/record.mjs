#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Records the contract-test exchanges from the GitLab sandbox (NFR-17, deploy/sandbox/gitlab).
// Needs GITLAB_SANDBOX_URL (the root of the installation, without /api/v4) and
// GITLAB_SANDBOX_TOKEN (bash deploy/sandbox/gitlab/token.sh), against the seeded state
// (node deploy/sandbox/gitlab/seed.mjs <url>).
//   pnpm --filter @mandate/gitlab-issues record
// Writes test/recordings/<case>.json from test/cases.json (reads: the requests of the case, in
// order), test/recordings/write/<case>.json from test/write-cases.json (writes: the steps in
// order, with the reads between them) and test/recordings/observed/<case>.json from
// test/observation-cases.json: requests the preset never sends, kept as the evidence of what
// GitLab does with them. The contract test replays the first two directories and reads the third.
// Each file is { "exchanges": [ { request: {method, path, query?, body?}, response: {status, body?} } ] },
// the type RecordedExchange of @mandate/testing, with the path as the preset sends it (from
// /api/v4 on). A recording of a case that no longer exists is removed.
//
// A step may name `$milestone_id` and `$milestone_iid` in its path or in a query value: the ID and
// the number of the milestone that an earlier step of the same case created. GitLab assigns both,
// and a new one on every run, so the case file cannot hold them; the recording holds the numbers.
//
// The requests are sent the way the preset sends them: the token alone in PRIVATE-TOKEN, a JSON
// body on a write. No request or response header is ever written and the token is never printed.
// Two things are changed in what GitLab answered. Every `avatar_url` becomes null: it is a link to
// an outside avatar service built from a hash of the user's email address, so it names a real
// host and identifies a mailbox (PSET-7). And of the answer to `GET /api/v4/projects/{id}` only
// `id` and `path_with_namespace` are kept, the two fields the preset reads: the rest is some
// hundred settings of the project, among them clone addresses in the user@host form. A recording
// that still holds the token, a loopback host or an `@` is refused and not written.
//
// After each write or observation case the script puts back what the case changed: an issue that
// a PUT or a new comment addressed gets the title, state, labels and milestone read before the
// case; a milestone that a PUT addressed gets its state back; a created comment, issue,
// milestone or group label is deleted; a label that the project did not have before the case is
// deleted.
// Deleting an issue needs the Owner role or an administrator; when GitLab refuses, the script says
// so and the issue stays. What stays in any case: the entries in the issues' history, the
// `updated_at` times, and the numbers of deleted issues and milestones, which GitLab does not give
// out again, so a created issue or milestone has a higher number on every run.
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

/** A project in a path: its ID, or its path with the slashes percent-encoded. */
const PROJECT_SEGMENT = '(?:[1-9][0-9]*|[A-Za-z0-9_.-]+(?:%2F[A-Za-z0-9_.-]+)+)';
const PROJECT = new RegExp(`^(/api/v4/projects/${PROJECT_SEGMENT})$`);
const ISSUES = new RegExp(`^(/api/v4/projects/${PROJECT_SEGMENT})/issues$`);
const ISSUE = new RegExp(`^(/api/v4/projects/${PROJECT_SEGMENT})/issues/[1-9][0-9]*$`);
const NOTES = new RegExp(`^(/api/v4/projects/${PROJECT_SEGMENT})/issues/[1-9][0-9]*/notes$`);
const MILESTONES = new RegExp(`^(/api/v4/projects/${PROJECT_SEGMENT})/milestones$`);
const MILESTONE = new RegExp(`^(/api/v4/projects/${PROJECT_SEGMENT})/milestones/[1-9][0-9]*$`);
/** The labels of a group, which an observation case adds to. */
const GROUP_LABELS = /^\/api\/v4\/groups\/[A-Za-z0-9_.-]+\/labels$/;
const ANY_PROJECT = new RegExp(`^(/api/v4/projects/${PROJECT_SEGMENT})(?:/|$)`);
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

/** What is written of an answer (see the header of this file). */
function recordedBody(step, status, body) {
  if (step.method === 'GET' && PROJECT.test(step.path) && status === 200 && body !== null && typeof body === 'object') {
    return { id: body.id, path_with_namespace: body.path_with_namespace };
  }
  return withoutAvatars(body);
}

async function exchange(step) {
  const response = await call(step.method, step.path, step.query, step.body);
  const request = { method: step.method, path: step.path, ...(step.query === undefined ? {} : { query: step.query }), ...(step.body === undefined ? {} : { body: step.body }) };
  return { request, response: response.body === undefined ? { status: response.status } : { status: response.status, body: recordedBody(step, response.status, response.body) }, raw: response.body };
}

/** Fails loudly instead of writing anything that looks like a credential, a loopback host or an email address. */
function assertClean(text, what) {
  const lower = text.toLowerCase();
  if (lower.includes(token.toLowerCase())) throw new Error(`${what} contains the token; not written`);
  const found = FORBIDDEN.find((x) => lower.includes(x));
  if (found !== undefined) throw new Error(`${what} contains "${found}"; not written`);
}

async function save(dir, name, exchanges) {
  const text = `${JSON.stringify({ exchanges: exchanges.map(({ request, response }) => ({ request, response })) }, null, 2)}\n`;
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

/** The names of every label the project can use. */
async function labelNames(project) {
  const names = [];
  for (let page = 1; ; page += 1) {
    const res = await call('GET', `${project}/labels`, { page: String(page), per_page: '100' });
    if (res.status !== 200 || !Array.isArray(res.body)) throw new Error(`GET ${project}/labels: HTTP ${res.status}`);
    names.push(...res.body.map((l) => l.name));
    if (res.body.length < 100) return names;
  }
}

/** What the case can change, read before it: issues, milestones and the label lists of the projects it names. */
async function before(steps) {
  const issues = new Map();
  const milestones = new Map();
  const labels = new Map();
  for (const step of steps) {
    const project = ANY_PROJECT.exec(step.path)?.[1];
    if (project !== undefined && step.method !== 'GET' && !labels.has(project)) labels.set(project, await labelNames(project));
    const issue = changedIssue(step);
    if (issue !== undefined && !issues.has(issue)) {
      const now = await call('GET', issue);
      if (now.status === 200) issues.set(issue, { title: now.body.title, state: now.body.state, labels: now.body.labels, milestone_id: now.body.milestone?.id ?? null });
    }
    if (step.method === 'PUT' && MILESTONE.test(step.path) && !milestones.has(step.path)) {
      const now = await call('GET', step.path);
      if (now.status === 200) milestones.set(step.path, now.body.state);
    }
  }
  return { issues, milestones, labels };
}

/** Puts back what a case changed; returns what could not be put back. */
async function restore(was, created) {
  const left = [];
  for (const path of [...created.notes, ...created.issues, ...created.milestones, ...created.groupLabels]) {
    const res = await call('DELETE', path);
    if (res.status !== 204) left.push(`${path} (HTTP ${res.status})`);
  }
  for (const [path, issue] of was.issues) {
    const now = await call('GET', path);
    if (now.status !== 200) continue;
    const body = { title: issue.title, labels: issue.labels, milestone_id: issue.milestone_id, ...(now.body.state === issue.state ? {} : { state_event: issue.state === 'closed' ? 'close' : 'reopen' }) };
    const res = await call('PUT', path, undefined, body);
    if (res.status !== 200 || res.body?.state !== issue.state || res.body?.title !== issue.title) left.push(`issue ${path} (HTTP ${res.status})`);
  }
  for (const [path, state] of was.milestones) {
    const res = await call('PUT', path, undefined, { state_event: state === 'closed' ? 'close' : 'activate' });
    if (res.status !== 200 || res.body?.state !== state) left.push(`state of ${path} (HTTP ${res.status})`);
  }
  for (const [project, names] of was.labels) {
    for (const name of await labelNames(project)) {
      if (names.includes(name)) continue;
      const res = await call('DELETE', `${project}/labels/${encodeURIComponent(name)}`);
      if (res.status !== 204) left.push(`label ${name} (HTTP ${res.status})`);
    }
  }
  return left;
}

/** The step with `$milestone_id` and `$milestone_iid` replaced in its path and its query values. */
function resolved(step, values) {
  const fill = (text) => text.replaceAll('$milestone_id', values.milestone_id ?? '$milestone_id').replaceAll('$milestone_iid', values.milestone_iid ?? '$milestone_iid');
  return { ...step, path: fill(step.path), ...(step.query === undefined ? {} : { query: Object.fromEntries(Object.entries(step.query).map(([k, v]) => [k, fill(v)])) }) };
}

/** Records the cases of `file`, each a list of steps, into `dir`, and puts back what each one changed. */
async function recordSteps(file, dir) {
  const cases = JSON.parse(await readFile(join(root, 'test', file), 'utf8'));
  await removeStale(dir, cases.map((c) => c.name));
  for (const c of cases) {
    const exchanges = [];
    const created = { issues: [], notes: [], milestones: [], groupLabels: [] };
    const values = {};
    const was = await before(c.steps.filter((s) => !s.path.includes('$')));
    let left;
    try {
      for (const raw of c.steps) {
        const step = resolved(raw, values);
        const ex = await exchange(step);
        exchanges.push(ex);
        if (step.method !== 'POST' || ex.response.status !== 201) continue;
        // Identifiers GitLab assigned; they are used to fill later steps and to remove what the case created.
        if (ISSUES.test(step.path) && Number.isSafeInteger(ex.raw?.iid)) created.issues.push(`${step.path}/${String(ex.raw.iid)}`);
        if (NOTES.test(step.path) && Number.isSafeInteger(ex.raw?.id)) created.notes.push(`${step.path}/${String(ex.raw.id)}`);
        if (GROUP_LABELS.test(step.path) && typeof ex.raw?.name === 'string') created.groupLabels.push(`${step.path}/${encodeURIComponent(ex.raw.name)}`);
        if (MILESTONES.test(step.path) && Number.isSafeInteger(ex.raw?.id) && Number.isSafeInteger(ex.raw?.iid)) {
          created.milestones.push(`${step.path}/${String(ex.raw.id)}`);
          values.milestone_id = String(ex.raw.id);
          values.milestone_iid = String(ex.raw.iid);
        }
      }
    } finally {
      left = await restore(was, created);
    }
    await save(dir, c.name, exchanges);
    for (const what of left) console.log(`  not put back, stays in the sandbox: ${what}`);
  }
}

async function main() {
  const readDir = join(root, 'test', 'recordings');
  const cases = JSON.parse(await readFile(join(root, 'test', 'cases.json'), 'utf8'));
  await removeStale(readDir, cases.map((c) => c.name));
  for (const c of cases) {
    const exchanges = [];
    for (const request of c.requests) exchanges.push(await exchange(request));
    await save(readDir, c.name, exchanges);
  }
  await recordSteps('write-cases.json', join(readDir, 'write'));
  await recordSteps('observation-cases.json', join(readDir, 'observed'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'record failed');
  process.exit(1);
});
