#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Records the contract-test responses from a project of a Jira Cloud sandbox site (NFR-17).
// NOT RUN YET: the committed recordings were written from Atlassian's OpenAPI document and
// documentation, and this script is how they are replaced once a sandbox exists.
// Needs JIRA_SANDBOX_URL (the https origin of the site), JIRA_SANDBOX_EMAIL (the account) and
// JIRA_SANDBOX_TOKEN (an API token of that account without scopes: one with scopes needs another
// base URL). The account has to administer the project, because releasing a version needs it.
//   pnpm --filter @mandate/jira-issues record
// Writes test/recordings/<case>.json from test/cases.json and test/recordings/write/<case>.json
// from test/write-cases.json. Each file is { "exchanges": [ { request: {method, path, query?, body?},
// response: {status, body?} } ] }, the type RecordedExchange of @mandate/testing. No header is
// written and the token is never printed. What Jira answered is scrubbed (createScrubber) and a
// recording that still looks like it holds a token or an address is not written (PSET-7).
//
// Use a new project with the key WEB, set up by hand:
//   versions     in this order: 0.9 (released 2026-10-01, archived), 1.0 (released 2026-12-15),
//                1.1 (not released, 2027-02-01), 2.0 (not released, no date)
//   workflow     To Do -> In Progress; To Do -> Done by two transitions; In Progress -> To Do, In
//                Review, Done; In Review -> Done; Done -> In Progress; no transition for "any status"
//   issues       created in this order, titled "Website issue <n>":
//                WEB-1 Done [bug, triage] 1.0; WEB-2 To Do [docs], one assignee; WEB-3 In Progress [bug]
//                1.1; WEB-4 To Do [docs]; WEB-5 Done [bug] 1.1; WEB-6 To Do [bug, triage] 1.1, another assignee
// The script checks the issues and the versions first and stops when they differ. The cases name IDs
// and page tokens as the written recordings have them; the script replaces each by the sandbox's own
// when it sends, and puts the written one back into the recording (createIdNames). The IDs of issues,
// projects, issue types and comments stay the sandbox's. The write cases change WEB-4 and
// the versions 1.0 and 1.1 only; after each of them they are put back and the comment is deleted.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = '/rest/api/3';
const RECORDED_HOST = 'jira.example.test';
const OTHER_HOST = 'other.example.test';
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** Members that say who or where somebody is and that no read of the preset uses. */
const DROPPED = new Set(['emailAddress', 'avatarUrls', 'avatarUrl', 'avatarId', 'timeZone', 'locale', 'applicationRoles', 'groups']);
/** Atlassian's API tokens, and anything sent as a credential. */
const TOKEN_LIKE = /\bAT[A-Z]{2}T3[A-Za-z0-9_=-]{16,}|\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/i;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The scrub rule of one run: what it answers names no account, no person, no e-mail address and no
 * host of the site or of Atlassian. An account (an object with `accountId`, or a mention) becomes
 * account-<n> and its display name User <n>, in all texts. Throws on a token-like value.
 */
export function createScrubber({ site, email, token }) {
  const siteHost = new URL(site).host;
  const secrets = [token, Buffer.from(`${email}:${token}`).toString('base64')].filter((s) => s !== '');
  /** Account ID -> its number, in order of appearance; display name -> the number of its account. */
  const accounts = new Map();
  const names = new Map();

  function know(id, name) {
    if (!accounts.has(id)) accounts.set(id, accounts.size + 1);
    const plain = typeof name === 'string' ? name.replace(/^@/, '') : '';
    if (plain !== '' && !names.has(plain)) names.set(plain, accounts.get(id));
  }

  function collect(value) {
    if (Array.isArray(value)) value.forEach(collect);
    else if (isObject(value)) {
      if (typeof value.accountId === 'string') know(value.accountId, value.displayName);
      if (value.type === 'mention' && typeof value.attrs?.id === 'string') know(value.attrs.id, value.attrs.text);
      Object.values(value).forEach(collect);
    }
  }

  function text(value) {
    let out = value;
    // Longest first, so a name that is part of another does not split it.
    const longest = (map) => [...map].sort(([a], [b]) => b.length - a.length);
    for (const [id, n] of longest(accounts)) out = out.replaceAll(id, `account-${n}`).replaceAll(encodeURIComponent(id), `account-${n}`);
    for (const [name, n] of longest(names)) out = out.replaceAll(`@${name}`, `User ${n}`).replaceAll(name, `User ${n}`);
    out = out.replaceAll(siteHost, RECORDED_HOST).replace(EMAIL, '(address removed)');
    return out.replace(/(https?:\/\/)([^/\s"'<>)\]\\]+)/gi, (_all, _scheme, host) => `https://${host === RECORDED_HOST ? host : OTHER_HOST}`);
  }

  function scrubbed(value) {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(scrubbed);
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !DROPPED.has(key)).map(([key, v]) => [key, scrubbed(v)]));
  }

  return (value) => {
    const raw = JSON.stringify(value) ?? '';
    if (TOKEN_LIKE.test(raw) || secrets.some((s) => raw.includes(s))) throw new Error('the answer holds a token-like value; not recorded');
    collect(value);
    return scrubbed(value);
  };
}

/** The IDs of the written recordings, by the name the sandbox has for the same thing. */
const VERSION_IDS = { '0.9': '10099', '1.0': '10100', '1.1': '10101', '2.0': '10102' };
const STATUS_IDS = { 'To Do': '10000', 'In Progress': '10001', 'In Review': '10002', Done: '10003' };
const IDS_AT = { version: VERSION_IDS, status: STATUS_IDS };
/** Members whose value, or whose entries, are a version or a status. */
const POSITIONS = { fixVersions: 'version', status: 'status', to: 'status', statuses: 'status' };

/** The written IDs of the transitions of one issue, in order; what it is in shows in where it can go. */
function transitionIds(transitions) {
  const targets = transitions.map((t) => t.to.name);
  const from = targets.includes('To Do')
    ? { 'To Do': ['41'], 'In Review': ['51'], Done: ['61'] }
    : targets.includes('In Progress')
      ? { 'In Progress': targets.includes('Done') ? ['11'] : ['71'], Done: ['21', '31'] }
      : { Done: ['61'] };
  return targets.map((name) => {
    const id = from[name]?.shift();
    if (id === undefined) throw new Error('a transition is not one of the workflow at the head of this script');
    return id;
  });
}

/** What the recordings call the token an answer to this step holds: page 1 answers page-token-2. */
const nextToken = (step) => `page-token-${Number(/^page-token-(\d+)$/.exec(step.query?.nextPageToken ?? '')?.[1] ?? 1) + 1}`;

/**
 * Translates between the IDs and page tokens of the written cases and those of the sandbox, each
 * only where a request or an answer holds one and only as its own kind: the same digits can be a
 * version here and a status there. An ID that is not known stops a write.
 */
export function createIdNames({ versions, statuses }) {
  const known = (ids, list) => new Map(Object.entries(ids).flatMap(([name, id]) => list.filter((e) => e.name === name).slice(0, 1).map((e) => [id, e.id])));
  const real = { version: known(VERSION_IDS, versions), status: known(STATUS_IDS, statuses), transition: new Map(), page: new Map() };

  function sandboxId(kind, id, method) {
    const found = real[kind].get(id);
    if (found === undefined && method !== 'GET') throw new Error(`${method}: the sandbox has no ${kind} for ${id}`);
    return found ?? id;
  }

  function toSandbox(step) {
    const { method, query, body } = step;
    const out = { ...step, path: step.path.replace(/(\/version\/)([^/]+)$/, (_all, before, id) => before + sandboxId('version', id, method)) };
    if (query !== undefined) {
      out.query = { ...query };
      if (query.nextPageToken !== undefined) out.query.nextPageToken = sandboxId('page', query.nextPageToken, method);
      if (query.jql !== undefined) {
        out.query.jql = query.jql
          .replace(/(\bfixVersion = )(\d+)/, (_all, before, id) => before + sandboxId('version', id, method))
          .replace(/(\bstatus in \()([\d, ]+)/, (_all, before, ids) => before + ids.split(', ').map((id) => sandboxId('status', id, method)).join(', '));
      }
    }
    if (body?.transition !== undefined) out.body = { ...body, transition: { id: sandboxId('transition', body.transition.id, method) } };
    if (body?.fields?.fixVersions !== undefined) out.body = { ...body, fields: { ...body.fields, fixVersions: body.fields.fixVersions.map(({ id }) => ({ id: sandboxId('version', id, method) })) } };
    return out;
  }

  /** What later steps of the case need from an answer. */
  function learn(step, body) {
    if (typeof body?.nextPageToken === 'string') real.page.set(nextToken(step), body.nextPageToken);
    if (step.method === 'GET' && step.path.endsWith('/transitions') && Array.isArray(body?.transitions)) {
      const ids = transitionIds(body.transitions);
      real.transition = new Map(body.transitions.map((t, i) => [ids[i], t.id]));
    }
  }

  function recorded(value, position) {
    if (Array.isArray(value)) return value.map((entry) => recorded(entry, position));
    if (!isObject(value)) return value;
    const out = Object.fromEntries(Object.entries(value).map(([key, v]) => [key, recorded(v, POSITIONS[key])]));
    if (Array.isArray(value.transitions)) {
      const ids = transitionIds(value.transitions);
      out.transitions = out.transitions.map((t, i) => ({ ...t, id: ids[i] }));
    }
    const id = position === undefined ? undefined : IDS_AT[position][value.name];
    if (id === undefined) return out;
    return { ...out, id, ...(typeof out.self === 'string' ? { self: out.self.replace(/[^/]+$/, id) } : {}) };
  }

  function toRecorded(step, body) {
    const out = recorded(body, /\/versions$|\/version\/[^/]+$/.test(step.path) ? 'version' : undefined);
    return typeof out?.nextPageToken === 'string' ? { ...out, nextPageToken: nextToken(step) } : out;
  }

  return { version: (id) => sandboxId('version', id, 'PUT'), learn, toSandbox, toRecorded };
}

async function main(site, email, token) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const scrub = createScrubber({ site, email, token });
  const authorization = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
  let ids;

  async function call({ method, path, query, body }) {
    const qs = query === undefined ? '' : `?${new URLSearchParams(query).toString()}`;
    const headers = { accept: 'application/json', authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
    const res = await fetch(`${site}${path}${qs}`, { method, headers, redirect: 'manual', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const answered = await res.text();
    try {
      return { status: res.status, ...(answered === '' ? {} : { body: JSON.parse(answered) }) };
    } catch {
      throw new Error(`${method} ${path}: HTTP ${res.status}, not JSON`);
    }
  }

  /** The script's own call, never recorded; anything but a 2xx stops the run. */
  async function must(method, path, body, query) {
    const res = await call({ method, path: `${API}${path}`, query, body });
    if (res.status < 200 || res.status > 299) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    return res.body;
  }

  async function prepare() {
    const versions = await must('GET', '/project/WEB/versions');
    const { issues } = await must('GET', '/search/jql', undefined, { jql: 'project = "WEB" ORDER BY created ASC', fields: 'summary,status,labels,fixVersions', maxResults: '100' });
    const found = [
      ...versions.map((v) => `${v.name} ${v.released ? 'released' : 'unreleased'}${v.archived ? ' archived' : ''}`),
      ...issues.map(({ key, fields: f }) => `${key} ${f.summary}: ${f.status.name} [${[...f.labels].sort().join(' ')}] ${f.fixVersions.map((v) => v.name).join(' ')}`.trim()),
    ];
    const wanted = [
      '0.9 released archived',
      '1.0 released',
      '1.1 unreleased',
      '2.0 unreleased',
      'WEB-1 Website issue 1: Done [bug triage] 1.0',
      'WEB-2 Website issue 2: To Do [docs]',
      'WEB-3 Website issue 3: In Progress [bug] 1.1',
      'WEB-4 Website issue 4: To Do [docs]',
      'WEB-5 Website issue 5: Done [bug] 1.1',
      'WEB-6 Website issue 6: To Do [bug triage] 1.1',
    ];
    const wrong = wanted.findIndex((line, i) => found[i] !== line);
    if (wrong >= 0 || found.length !== wanted.length) throw new Error(`the project is not set up as the head of this script says; expected "${wanted[wrong] ?? 'nothing more'}"`);

    const statuses = (await must('GET', '/project/WEB/statuses')).flatMap((type) => type.statuses);
    const missing = Object.keys(STATUS_IDS).find((name) => !statuses.some((s) => s.name === name));
    if (missing !== undefined) throw new Error(`the project has no status ${missing}`);
    ids = createIdNames({ versions, statuses });
  }

  /** `comments` collects the IDs of the comments made, also when a later step stops the run. */
  async function record(steps, comments = []) {
    const exchanges = [];
    for (const step of steps) {
      const response = await call(ids.toSandbox(step));
      if (step.path.endsWith('/comment') && typeof response.body?.id === 'string') comments.push(response.body.id);
      ids.learn(step, response.body);
      const clean = scrub(response);
      exchanges.push({ request: step, response: clean.body === undefined ? clean : { ...clean, body: ids.toRecorded(step, clean.body) } });
    }
    return exchanges;
  }

  async function save(dir, name, exchanges) {
    const out = `${JSON.stringify({ exchanges }, null, 2)}\n`;
    if (out.includes('@') || /authorization/i.test(out)) throw new Error(`recording ${name} holds an @ or names a credential header; not written`);
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, `${name}.json`), out);
    console.log(`${dir}/${name}.json written (${exchanges.map((e) => e.response.status).join(',')})`);
  }

  /** Brings WEB-4 to a status by the shortest way the workflow above has. */
  async function bring(state) {
    for (let i = 0; i < 4; i += 1) {
      const now = (await must('GET', '/issue/WEB-4', undefined, { fields: 'status' })).fields.status.name;
      if (now === state) return;
      const { transitions } = await must('GET', '/issue/WEB-4/transitions');
      const way = transitions.find((t) => t.to.name === state) ?? transitions.find((t) => t.to.name === 'In Progress') ?? transitions[0];
      if (way === undefined) break;
      await must('POST', '/issue/WEB-4/transitions', { transition: { id: way.id } });
    }
    throw new Error(`WEB-4 cannot be brought to ${state}`);
  }

  async function restore(comments) {
    await bring('To Do');
    await must('PUT', '/issue/WEB-4', { fields: { summary: 'Website issue 4', labels: ['docs'], fixVersions: [] } });
    await must('PUT', `/version/${ids.version('10100')}`, { released: true });
    await must('PUT', `/version/${ids.version('10101')}`, { released: false });
    for (const id of comments) await must('DELETE', `/issue/WEB-4/comment/${id}`);
  }

  const cases = async (file) => JSON.parse(await readFile(join(root, 'test', file), 'utf8'));
  await prepare();
  for (const c of await cases('cases.json')) await save('test/recordings', c.name, await record(c.exchanges));
  for (const c of await cases('write-cases.json')) {
    const comments = [];
    let exchanges;
    try {
      // What the case starts from, when that is not the project as it was set up.
      if (c.before?.state !== undefined) await bring(c.before.state);
      if (c.before?.released !== undefined) await must('PUT', `/version/${ids.version(c.before.released)}`, { released: true });
      exchanges = await record(c.steps, comments);
    } finally {
      await restore(comments);
    }
    await save('test/recordings/write', c.name, exchanges);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [site, email, token] = ['JIRA_SANDBOX_URL', 'JIRA_SANDBOX_EMAIL', 'JIRA_SANDBOX_TOKEN'].map((name) => (process.env[name] ?? '').trim());
  const url = URL.canParse(site) ? new URL(site) : undefined;
  if (url === undefined || url.protocol !== 'https:' || url.href !== `${url.origin}/` || email === '' || token === '') {
    console.error('set JIRA_SANDBOX_URL (the https origin of the site), JIRA_SANDBOX_EMAIL and JIRA_SANDBOX_TOKEN');
    process.exit(2);
  }
  main(url.origin, email, token).catch((err) => {
    console.error(err instanceof Error ? err.message : 'record failed');
    process.exit(1);
  });
}
