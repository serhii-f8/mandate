// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// What a tracker sandbox itself says, read through the tracker's own API and not through Mandate:
// the numbers scripts/acceptance/trackers.sh compares a report with, and the labels it checks a
// process run against and puts back.
// Usage: TRACKER_TOKEN=<token> node tooling/acceptance/tracker.mjs <gitea|gitlab|openproject> <base-url> <command> <scope> [id...]
//   expected  gitea, gitlab: {"open":n,"closed":n,"byLabel":[{label,value}…],"triage":["<id>"…]}
//             openproject (scope is the project's identifier): {"project":"<id>","open":n,"closed":n}
//   labels    {"<id>":[names sorted by code point]…} of the issues named
//   restore   puts the seeded labels bug and triage back on the issues named
// On a failure it prints {"error":"…"} and exits 0, so the caller's comparison fails with the reason.
// The token comes from the environment only (argv shows in `ps`) and is never printed.
import { request } from 'node:http';

const [tracker, baseArg, command, scope, ...ids] = process.argv.slice(2);
const token = process.env.TRACKER_TOKEN;
if (!['gitea', 'gitlab', 'openproject'].includes(tracker) || !['expected', 'labels', 'restore'].includes(command) || scope === undefined || !token) {
  console.error('usage: TRACKER_TOKEN=<token> tracker.mjs <gitea|gitlab|openproject> <base-url> <expected|labels|restore> <scope> [id...]');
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
};
const ROOT = {
  gitea: `${base}/api/v1/repos/${scope}`,
  gitlab: `${base}/api/v4/projects/${encodeURIComponent(scope)}`,
  openproject: `${base}/api/v3`,
};

/**
 * One request with the Host header OpenProject answers for. `fetch` sends the host of the URL
 * whatever the headers say, so from the host (127.0.0.1) the sandbox would answer 400.
 */
function send(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        method,
        host: target.hostname,
        port: target.port === '' ? 80 : Number(target.port),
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
  return JSON.parse(res.text);
}

/** Every issue of the scope as { id, open, labels }, read page by page until an empty page. */
async function issues() {
  const all = [];
  for (let page = 1; ; page += 1) {
    const batch =
      tracker === 'gitea'
        ? await call('GET', `/issues?type=issues&state=all&limit=50&page=${page}`)
        : await call('GET', `/issues?scope=all&per_page=100&page=${page}`);
    if (batch.length === 0) return all;
    for (const issue of batch) {
      all.push(
        tracker === 'gitea'
          ? { id: String(issue.number), open: issue.state === 'open', labels: issue.labels.map((l) => l.name) }
          : { id: String(issue.iid), open: issue.state === 'opened', labels: issue.labels },
      );
    }
  }
}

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
    .sort((a, b) => Number(a) - Number(b));
  return { open: open.length, closed: all.length - open.length, byLabel, triage };
}

async function labels() {
  const out = {};
  for (const id of ids) {
    const issue = await call('GET', `/issues/${id}`);
    out[id] = (tracker === 'gitea' ? issue.labels.map((l) => l.name) : issue.labels).sort(byCodePoint);
  }
  return out;
}

async function restore() {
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
  if (ids.some((id) => !/^[1-9][0-9]{0,9}$/.test(id))) throw new Error('an id is not a number');
  console.log(JSON.stringify(await { expected, labels, restore }[command]()));
} catch (e) {
  console.log(JSON.stringify({ error: String(e instanceof Error ? e.message : e) }));
}
