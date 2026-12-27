#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Records the contract-test exchanges from the OpenProject sandbox (NFR-17, deploy/sandbox/openproject).
// Needs OPENPROJECT_SANDBOX_URL (the root of the installation, without /api/v3) and
// OPENPROJECT_SANDBOX_TOKEN (bash deploy/sandbox/openproject/token.sh), against the seeded state
// (node deploy/sandbox/openproject/seed.mjs <url>).
//   pnpm --filter @mandate/openproject-work-packages record
// Writes test/recordings/<case>.json from test/cases.json (reads: the requests of one call, in
// order), test/recordings/write/<case>.json from test/write-cases.json (writes: the steps in
// order) and test/recordings/observed/<case>.json from test/observation-cases.json: requests the
// preset never sends, kept as the evidence of what OpenProject does with them. The contract test
// replays the first two directories and reads the third. Each file is
// { "exchanges": [ { request: {method, path, query?, body?}, response: {status, body?} } ] }, the
// type RecordedExchange of @mandate/testing, with the path as the preset sends it (from /api/v3 on).
// A recording of a case that no longer exists is removed.
//   pnpm --filter @mandate/openproject-work-packages record -- <case> [<case> ...]
// records only the named cases, of whichever of the three files, and removes nothing. The
// recordings of the other cases stay as they are; that is how a recording made against an earlier
// state of the sandbox is kept.
//
// The requests are sent the way the preset sends them: the token as a bearer token, a JSON body on
// a write. No request or response header is written and the token is never printed. A body value
// "$lockVersion" in a step is replaced by the lock version OpenProject answered to the last GET of
// the same work package in that case, as the writer does; the recording holds the number.
// Two values are changed in what OpenProject answered: every `email` and every `avatar` becomes
// null. A work package read on its own embeds its author, with the mailbox and a link to an
// outside avatar service built from it (PSET-7). A recording that still holds the token, a
// loopback host or an `@` is refused and not written.
//
// After each write or observation case the script puts back what the case changed: the subject,
// the status and the target versions of every work package a PATCH addressed are set to what was
// read before the case, and so is the status of every version a PATCH addressed. What stays in any case: a comment (OpenProject 17.9 has no call that
// removes one, and refuses to empty it), the entries in the work packages' activity, their
// `updatedAt` times and their lock versions.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const baseUrl = (process.env.OPENPROJECT_SANDBOX_URL ?? '').replace(/\/+$/, '');
const token = (process.env.OPENPROJECT_SANDBOX_TOKEN ?? '').trim();
if (baseUrl === '' || token === '') {
  console.error('set OPENPROJECT_SANDBOX_URL and OPENPROJECT_SANDBOX_TOKEN');
  process.exit(2);
}

const WORK_PACKAGE = /^\/api\/v3\/work_packages\/[1-9][0-9]*$/;
const VERSION = /^\/api\/v3\/versions\/[1-9][0-9]*$/;
/** The cases named on the command line; none means every case. */
const ONLY = process.argv.slice(2).filter((a) => a !== '--');
const wanted = (c) => ONLY.length === 0 || ONLY.includes(c.name);
const ACTIVITIES = /^(\/api\/v3\/work_packages\/[1-9][0-9]*)\/activities$/;
const LOCK = '$lockVersion';
/** What no recording may hold, compared in lower case. The token itself is checked as well. */
const FORBIDDEN = ['opapi-', '"authorization"', 'bearer ', '127.0.0.1', 'localhost', '@'];
/** Keys whose value is replaced with null wherever they occur (see the header of this file). */
const REMOVED = ['email', 'avatar'];

/** One request, sent as the preset sends it. Throws without the token: only the method, path and status are named. */
async function call(method, path, query, json) {
  const qs = query === undefined ? '' : `?${new URLSearchParams(query).toString()}`;
  const headers = { accept: 'application/json', authorization: `Bearer ${token}` };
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

/** The value with every `email` and `avatar` set to null. */
function withoutMailboxes(value) {
  if (Array.isArray(value)) return value.map(withoutMailboxes);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, REMOVED.includes(k) ? null : withoutMailboxes(v)]));
  }
  return value;
}

/** The step's body with "$lockVersion" replaced by the lock version last read for the step's work package. */
function bodyOf(step, locks) {
  if (step.body === undefined || step.body.lockVersion !== LOCK) return step.body;
  const lock = locks.get(step.path);
  if (lock === undefined) throw new Error(`${step.method} ${step.path}: no GET of the work package before it in the case`);
  return { ...step.body, lockVersion: lock };
}

async function exchange(step, locks = new Map()) {
  const body = bodyOf(step, locks);
  const response = await call(step.method, step.path, step.query, body);
  if (step.method === 'GET' && WORK_PACKAGE.test(step.path) && Number.isSafeInteger(response.body?.lockVersion)) locks.set(step.path, response.body.lockVersion);
  const request = { method: step.method, path: step.path, ...(step.query === undefined ? {} : { query: step.query }), ...(body === undefined ? {} : { body }) };
  return { request, response: response.body === undefined ? { status: response.status } : { status: response.status, body: withoutMailboxes(response.body) } };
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

const hrefs = (links) => (Array.isArray(links) ? links.map((l) => l?.href).filter((h) => typeof h === 'string') : []);

/**
 * The subject, status and target versions of a work package as OpenProject has them now, or the
 * status of a version; undefined when it has none.
 */
async function stateOf(path) {
  const now = await call('GET', path);
  if (VERSION.test(path)) return now.status === 200 && typeof now.body?.status === 'string' ? { version: now.body.status } : undefined;
  if (now.status !== 200 || typeof now.body?.subject !== 'string') return undefined;
  return { lockVersion: now.body.lockVersion, subject: now.body.subject, status: now.body._links?.status?.href, versions: hrefs(now.body._links?.targetVersions) };
}

const same = (a, b) => a.version === b.version && a.subject === b.subject && a.status === b.status && JSON.stringify(a.versions) === JSON.stringify(b.versions);

/** The state of each existing work package or version that a PATCH of the case addresses, by path. */
async function statesBefore(steps) {
  const states = new Map();
  for (const step of steps) {
    if (step.method !== 'PATCH' || !(WORK_PACKAGE.test(step.path) || VERSION.test(step.path)) || states.has(step.path)) continue;
    const state = await stateOf(step.path);
    if (state !== undefined) states.set(step.path, state);
  }
  return states;
}

/** Puts back what a case changed; returns what could not be put back. */
async function restore(states, comments) {
  const left = comments.map((path) => `a comment on ${path} (OpenProject offers no call that removes one)`);
  for (const [path, before] of states) {
    const now = await stateOf(path);
    if (now === undefined) {
      left.push(`state of ${path} (not readable)`);
      continue;
    }
    if (same(now, before)) continue;
    // A version has no lock version: its status is written as it is.
    const body =
      before.version === undefined
        ? { lockVersion: now.lockVersion, subject: before.subject, _links: { status: { href: before.status }, targetVersions: before.versions.map((href) => ({ href })) } }
        : { status: before.version };
    const res = await call('PATCH', path, undefined, body);
    const after = res.status === 200 ? await stateOf(path) : undefined;
    if (after === undefined || !same(after, before)) left.push(`state of ${path} (HTTP ${res.status})`);
  }
  return left;
}

/** Records the cases of `file`, each a list of steps, into `dir`, and puts back what each one changed. */
async function recordSteps(file, dir) {
  const cases = JSON.parse(await readFile(join(root, 'test', file), 'utf8'));
  if (ONLY.length === 0) await removeStale(dir, cases.map((c) => c.name));
  for (const c of cases.filter(wanted)) {
    const exchanges = [];
    const comments = [];
    const locks = new Map();
    const states = await statesBefore(c.steps);
    let left;
    try {
      for (const step of c.steps) {
        const ex = await exchange(step, locks);
        exchanges.push(ex);
        const commented = step.method === 'POST' && ex.response.status === 201 ? ACTIVITIES.exec(step.path)?.[1] : undefined;
        if (commented !== undefined) comments.push(commented);
      }
    } finally {
      left = await restore(states, comments);
    }
    await save(dir, c.name, exchanges);
    for (const what of left) console.log(`  not put back, stays in the sandbox: ${what}`);
  }
}

async function main() {
  const readDir = join(root, 'test', 'recordings');
  const cases = JSON.parse(await readFile(join(root, 'test', 'cases.json'), 'utf8'));
  const steps = ['write-cases.json', 'observation-cases.json'];
  const known = [...cases, ...(await Promise.all(steps.map(async (file) => JSON.parse(await readFile(join(root, 'test', file), 'utf8'))))).flat()].map((c) => c.name);
  const unknown = ONLY.filter((name) => !known.includes(name));
  if (unknown.length > 0) throw new Error(`no such case: ${unknown.join(', ')}`);
  if (ONLY.length === 0) await removeStale(readDir, cases.map((c) => c.name));
  for (const c of cases.filter(wanted)) {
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
