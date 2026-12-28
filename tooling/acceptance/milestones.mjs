// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// What a tracker sandbox itself says of one milestone (Gitea) or version (OpenProject), read
// through the tracker's own API and not through Mandate: what scripts/acceptance/release.sh
// compares the release package with, and how it opens a milestone again.
// Usage: TRACKER_TOKEN=<token> node tooling/acceptance/milestones.mjs <gitea|openproject> <base-url> <command> <scope> <title> [<new title>]
//   state   {"scope":"<the scope Mandate takes>","id":"<id>","title":"<title>","open":true|false,"openItems":n,"closedItems":n}
//           scope is owner/repo (Gitea) or the project's identifier (OpenProject; answered as its ID)
//   reopen  opens the milestone or version again; then as state
//   open-issue    (gitea) opens the milestone's closed issue with the lowest number, as somebody
//                 who finds the work unfinished; then as state
//   rename  (gitea) gives the milestone the new title; then as state
//   close-issues  (gitea) closes every open issue of the milestone; then as state
// On a failure it prints {"error":"…"} and exits 0, so the caller's comparison fails with the reason.
// The token comes from the environment only (argv shows in `ps`) and is never printed.
import { request } from 'node:http';

const [tracker, baseArg, command, scope, title, newTitle] = process.argv.slice(2);
const token = process.env.TRACKER_TOKEN;
const COMMANDS = { gitea: ['state', 'reopen', 'open-issue', 'close-issues', 'rename'], openproject: ['state', 'reopen'] };
if (!Object.hasOwn(COMMANDS, tracker ?? '') || !COMMANDS[tracker].includes(command) || scope === undefined || title === undefined || (command === 'rename') !== (newTitle !== undefined) || !token) {
  console.error('usage: TRACKER_TOKEN=<token> milestones.mjs <gitea|openproject> <base-url> <state|reopen|open-issue|close-issues|rename> <scope> <title> [<new title, for rename>]');
  process.exit(2);
}
const base = baseArg.replace(/\/+$/, '');
// OpenProject answers only for this host name.
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(tracker === 'openproject' ? { host: 'openproject-sandbox' } : {}) };

/** One request with the Host header given: `fetch` would send the host of the URL. */
function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${base}${path}`);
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
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) > 299) reject(new Error(`${method} ${path}: HTTP ${res.statusCode}`));
          else resolve(text === '' ? {} : JSON.parse(text));
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function gitea(command) {
  const repo = `/api/v1/repos/${scope}`;
  const read = async () => {
    const found = (await call('GET', `${repo}/milestones?state=all&name=${encodeURIComponent(title)}&limit=50`)).filter((m) => m.title === title);
    if (found.length !== 1) throw new Error(`${found.length} milestones have the title`);
    return found[0];
  };
  let milestone = await read();
  if (command === 'open-issue' || command === 'close-issues') {
    const from = command === 'open-issue' ? 'closed' : 'open';
    const issues = (await call('GET', `${repo}/issues?type=issues&state=${from}&milestones=${encodeURIComponent(title)}&limit=50`))
      .filter((issue) => issue.milestone?.id === milestone.id && issue.state === from)
      .sort((a, b) => a.number - b.number);
    if (command === 'open-issue' && issues.length === 0) throw new Error('the milestone has no closed issue');
    for (const issue of command === 'open-issue' ? issues.slice(0, 1) : issues) {
      await call('PATCH', `${repo}/issues/${issue.number}`, { state: from === 'closed' ? 'open' : 'closed' });
    }
    milestone = await read(); // the milestone counts its issues
  }
  if (command === 'reopen' && milestone.state !== 'open') milestone = await call('PATCH', `${repo}/milestones/${milestone.id}`, { state: 'open' });
  if (command === 'rename') milestone = await call('PATCH', `${repo}/milestones/${milestone.id}`, { title: newTitle });
  return { scope, id: String(milestone.id), title: milestone.title, open: milestone.state === 'open', openItems: milestone.open_issues, closedItems: milestone.closed_issues };
}

async function openproject(command) {
  const project = await call('GET', `/api/v3/projects/${encodeURIComponent(scope)}`);
  const found = ((await call('GET', `/api/v3/projects/${project.id}/versions`))._embedded?.elements ?? []).filter((v) => v.name === title);
  if (found.length !== 1) throw new Error(`${found.length} versions have the title`);
  let version = found[0];
  if (command === 'reopen' && version.status !== 'open') version = await call('PATCH', `/api/v3/versions/${version.id}`, { status: 'open' });
  const total = async (operator) => {
    const filters = encodeURIComponent(JSON.stringify([{ version: { operator: '=', values: [String(version.id)] } }, { status: { operator, values: [] } }]));
    return (await call('GET', `/api/v3/projects/${project.id}/work_packages?filters=${filters}&pageSize=1`)).total;
  };
  // A locked version takes no new item but is not closed: the preset reads it as open.
  return { scope: String(project.id), id: String(version.id), title: version.name, open: version.status !== 'closed', openItems: await total('o'), closedItems: await total('c') };
}

try {
  console.log(JSON.stringify(await (tracker === 'gitea' ? gitea : openproject)(command)));
} catch (e) {
  console.log(JSON.stringify({ error: String(e instanceof Error ? e.message : e) }));
}
