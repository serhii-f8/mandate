#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Seeds the demo's Gitea and issues the token a person enters on the credential page (NFR-21, ADR 0098).
// Run by the service `demo-seed` of compose.demo.yaml on every start:
//   GITEA_URL=... GITEA_USER=... GITEA_PASSWORD=... node deploy/demo/seed.mjs <path of deploy/sandbox/gitea/seed.mjs>
// At the first start it runs that seed with a token of its own, which it deletes again; a later start
// leaves Gitea's data alone. The last line of its output is
//   DEMO TOKEN: <40 hex>      at the first start, the only time the token is shown
//   DEMO READY: ...           at every later one
// A token whose log is gone is replaced, and the credential then entered again, with
//   docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml run --rm -e DEMO_NEW_TOKEN=1 demo-seed
// Nothing else it prints is secret: not its own token, not the password, no response body.

import { spawn } from 'node:child_process';

const SEED_TOKEN = 'mandate-demo-seed';
const SEED_SCOPES = ['write:organization', 'write:repository', 'write:issue'];
const DEMO_TOKEN = 'mandate-demo';
// All that presets/gitea-issues needs (its README, "Credential").
const DEMO_SCOPES = ['write:issue'];
const PAGE = 50;
// The sandbox's seed names `down.sh -v` of the sandbox, which does not touch the demo.
const WAY_OUT = `To start the demo again without its data, run this and then \`up\`:
docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml down -v`;

class Failure extends Error {}

const { GITEA_URL, GITEA_USER, GITEA_PASSWORD, DEMO_NEW_TOKEN } = process.env;
const [giteaSeed] = process.argv.slice(2);

/** A call of Gitea's token routes, which take basic authentication only. Answers the body, if `ok` has the status. */
async function call(what, ok, method, path, body) {
  let response;
  try {
    response = await fetch(`${GITEA_URL}/api/v1/users/${encodeURIComponent(GITEA_USER)}/tokens${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${GITEA_USER}:${GITEA_PASSWORD}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new Failure(`${what} failed: no answer from Gitea`);
  }
  if (!ok.includes(response.status)) throw new Failure(`${what} failed with HTTP ${response.status}`);
  if (response.status === 204 || response.status === 404) return undefined;
  try {
    return await response.json();
  } catch {
    // The parser's own message would quote the body.
    throw new Failure(`${what} failed: the answer is not JSON`);
  }
}

/** A token that is not there counts as deleted. */
const deleteToken = (name) => call(`delete token ${name}`, [204, 404], 'DELETE', `/${name}`);

async function createToken(name, scopes) {
  const { sha1 } = await call(`create token ${name}`, [201], 'POST', '', { name, scopes });
  if (!/^[0-9a-f]{40}$/.test(sha1)) throw new Failure(`create token ${name} failed: no token in the answer`);
  return sha1;
}

async function tokenExists(name) {
  for (let page = 1; ; page += 1) {
    const tokens = await call('token list', [200], 'GET', `?page=${page}&limit=${PAGE}`);
    if (tokens.some((token) => token.name === name)) return true;
    if (tokens.length < PAGE) return false;
  }
}

/** The sandbox's seed gets its token in the environment, never as an argument, and no password. */
function runGiteaSeed(token) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [giteaSeed, GITEA_URL], { env: { GITEA_SANDBOX_TOKEN: token }, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', resolve);
  });
}

async function main() {
  if (!GITEA_URL || !GITEA_USER || !GITEA_PASSWORD) throw new Failure('GITEA_URL, GITEA_USER and GITEA_PASSWORD are required');
  if (!giteaSeed) throw new Failure('the path of the Gitea seed is required');

  // Left over when a run was stopped halfway.
  await deleteToken(SEED_TOKEN);
  const issued = await tokenExists(DEMO_TOKEN);
  // The demo's token is issued after a complete seed only. Once it exists the seed does not run again: it
  // would undo changes people made in the demo, or refuse them and so fail the start.
  if (!issued) {
    const code = await runGiteaSeed(await createToken(SEED_TOKEN, SEED_SCOPES));
    await deleteToken(SEED_TOKEN);
    if (code !== 0) {
      // The seed has said what failed.
      console.error(WAY_OUT);
      process.exitCode = 1;
      return;
    }
  }

  if (issued && DEMO_NEW_TOKEN !== '1') {
    console.log('DEMO READY: the token was printed at the first start');
    return;
  }
  if (issued) await deleteToken(DEMO_TOKEN);
  console.log(`DEMO TOKEN: ${await createToken(DEMO_TOKEN, DEMO_SCOPES)}`);
}

try {
  await main();
} catch (error) {
  if (!(error instanceof Failure)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
