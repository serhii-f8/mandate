// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// What a tracker sandbox itself says, read through the tracker's own API and not through Mandate:
// the numbers scripts/acceptance/trackers.sh compares a report with, and the labels it checks a
// process run against and puts back.
// Usage: TRACKER_TOKEN=<token> node tooling/acceptance/tracker.mjs <gitea|gitlab|openproject|github|jira> <base-url> <command> <scope> [id...]
//   expected  all but openproject: {"open":n,"closed":n,"byLabel":[{label,value}…],"triage":["<id>"…]}
//             openproject (scope is the project's identifier): {"project":"<id>","open":n,"closed":n}
//   labels    {"<id>":[names sorted by code point]…} of the issues named
//   restore   puts the seeded labels bug and triage back on the issues named
// On a failure it prints {"error":"…"} and exits 0, so the caller's comparison fails with the reason.
// The token comes from the environment only (argv shows in `ps`) and is never printed. Jira also
// takes TRACKER_EMAIL, the account of the token. github's scope is owner/repo, jira's the project key.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const [tracker, baseArg, command, scope, ...ids] = process.argv.slice(2);
const token = process.env.TRACKER_TOKEN;
if (!['gitea', 'gitlab', 'openproject', 'github', 'jira'].includes(tracker) || !['expected', 'labels', 'restore'].includes(command) || scope === undefined || !token) {
  console.error('usage: TRACKER_TOKEN=<token> tracker.mjs <gitea|gitlab|openproject|github|jira> <base-url> <expected|labels|restore> <scope> [id...]');
  process.exit(2);
}
const base = baseArg.replace(/\/+$/, '');
const SEEDED = ['bug', 'triage'];
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const AUTH = {
  gitea: { authorization: `Bearer ${token}` },
  gitlab: { 'private-token': token },
  // OpenProject answers only for this host name.
  openproject: { authorization: `Bearer ${token}`, host: 'openproject-sandbox' },
  github: { authorization: `Bearer ${token}`, 'user-agent': 'mandate-acceptance', 'x-github-api-version': '2026-03-10' },
  jira: { authorization: `Basic ${Buffer.from(`${process.env.TRACKER_EMAIL}:${token}`).toString('base64')}` },
};
const ROOT = {
  gitea: `${base}/api/v1/repos/${scope}`,
  gitlab: `${base}/api/v4/projects/${encodeURIComponent(scope)}`,
  openproject: `${base}/api/v3`,
  github: `${base}/repos/${scope}`,
  jira: `${base}/rest/api/3`,
};

/**
 * One request with the Host header OpenProject answers for. `fetch` sends the host of the URL
 * whatever the headers say, so from the host (127.0.0.1) the sandbox would answer 400.
 */
function send(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = (target.protocol === 'https:' ? httpsRequest : httpRequest)(
      {
        method,
        host: target.hostname,
        ...(target.port === '' ? {} : { port: Number(target.port) }),
        path: `${target.pathname}${target.search}`,
        headers: { ...headers, ...(payload === undefined ? {} : { 'content-length': Buffer.byteLength(payload) }) },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function call(method, path, body) {
  const res = await send(method, `${ROOT[tracker]}${path}`, { ...AUTH[tracker], 'content-type': 'application/json' }, body);
  if (res.status < 200 || res.status > 299) throw new Error(`${method} ${path}: HTTP ${res.status}`);
  return res.text === '' ? undefined : JSON.parse(res.text);
}

/** Every issue of the scope as { id, open, labels }, read page by page until an empty page. */
async function issues() {
  if (tracker === 'jira') return jiraIssues();
  const all = [];
  for (let page = 1; ; page += 1) {
    const batch = await call(
      'GET',
      {
        gitea: `/issues?type=issues&state=all&limit=50&page=${page}`,
        gitlab: `/issues?scope=all&per_page=100&page=${page}`,
        github: `/issues?state=all&per_page=100&page=${page}`,
      }[tracker],
    );
    if (batch.length === 0) return all;
    for (const issue of batch) {
      // GitHub lists pull requests among the issues.
      if (issue.pull_request !== undefined && tracker === 'github') continue;
      all.push(
        tracker === 'gitea' || tracker === 'github'
          ? { id: String(issue.number), open: issue.state === 'open', labels: issue.labels.map((l) => l.name) }
          : { id: String(issue.iid), open: issue.state === 'opened', labels: issue.labels },
      );
    }
  }
}

/** Jira's search, page by page until the page that says it is the last. */
async function jiraIssues() {
  const all = [];
  const query = new URLSearchParams({ jql: `project = "${scope}" ORDER BY created DESC`, fields: 'labels,status', maxResults: '100' });
  for (;;) {
    const page = await call('GET', `/search/jql?${query}`);
    for (const { key, fields } of page.issues) all.push({ id: key, open: fields.status.statusCategory.key !== 'done', labels: fields.labels });
    if (page.isLast === true || page.nextPageToken === undefined) return all;
    query.set('nextPageToken', page.nextPageToken);
  }
}

/** The number of an issue: the id itself, or what follows the project key. */
const numberOf = (id) => Number(id.slice(id.lastIndexOf('-') + 1));

async function expected() {
  if (tracker === 'openproject') {
    const project = await call('GET', `/projects/${encodeURIComponent(scope)}`);
    const total = async (operator) => {
      const filters = encodeURIComponent(JSON.stringify([{ status: { operator, values: [] } }]));
      return (await call('GET', `/projects/${project.id}/work_packages?filters=${filters}&pageSize=1`)).total;
    };
    return { project: String(project.id), open: await total('o'), closed: await total('c') };
  }
  const all = await issues();
  const open = all.filter((i) => i.open);
  const counts = new Map();
  for (const issue of open) {
    for (const name of issue.labels.length === 0 ? ['(none)'] : new Set(issue.labels)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const byLabel = [...counts].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value || byCodePoint(a.label, b.label));
  const triage = open
    .filter((i) => i.labels.includes('triage'))
    .map((i) => i.id)
    .sort((a, b) => numberOf(a) - numberOf(b));
  return { open: open.length, closed: all.length - open.length, byLabel, triage };
}

async function labels() {
  const out = {};
  for (const id of ids) {
    const issue = await call('GET', tracker === 'jira' ? `/issue/${id}?fields=labels` : `/issues/${id}`);
    const names = { gitea: () => issue.labels.map((l) => l.name), github: () => issue.labels.map((l) => l.name), gitlab: () => issue.labels, jira: () => issue.fields.labels };
    out[id] = names[tracker]().sort(byCodePoint);
  }
  return out;
}

async function restore() {
  if (tracker === 'github' || tracker === 'jira') {
    for (const id of ids) {
      if (tracker === 'github') await call('PUT', `/issues/${id}/labels`, { labels: SEEDED });
      else await call('PUT', `/issue/${id}`, { fields: { labels: SEEDED } });
    }
    return { restored: ids.length };
  }
  if (tracker === 'gitlab') {
    for (const id of ids) await call('PUT', `/issues/${id}`, { labels: SEEDED.join(',') });
    return { restored: ids.length };
  }
  const known = await call('GET', '/labels?limit=50');
  const labelIds = SEEDED.map((name) => known.find((l) => l.name === name)?.id);
  if (labelIds.some((id) => id === undefined)) throw new Error('labels bug and triage not found');
  for (const id of ids) await call('PUT', `/issues/${id}/labels`, { labels: labelIds });
  return { restored: ids.length };
}

try {
  if (tracker === 'openproject' && command !== 'expected') throw new Error('openproject has no labels');
  const prefix = tracker === 'jira' ? `${scope}-` : '';
  if (ids.some((id) => !id.startsWith(prefix) || !/^[1-9][0-9]{0,9}$/.test(id.slice(prefix.length)))) {
    throw new Error(tracker === 'jira' ? 'an id is not an issue key of the project' : 'an id is not a number');
  }
  console.log(JSON.stringify(await { expected, labels, restore }[command]()));
} catch (e) {
  console.log(JSON.stringify({ error: String(e instanceof Error ? e.message : e) }));
}
