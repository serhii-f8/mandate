// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const SEED = join(root, 'deploy/demo/seed.mjs');
/** The sandbox's own seed, unchanged: the demo runs it as it is. */
const GITEA_SEED = join(root, 'deploy/sandbox/gitea/seed.mjs');

const USER = 'made-up-admin';
const PASSWORD = 'made-up-password-for-this-test';
const SEED_TOKEN = 'mandate-demo-seed';
const DEMO_TOKEN = 'mandate-demo';
/** What a person types to start the demo from nothing: the sandbox's `down.sh -v` is for the sandbox. */
const WAY_OUT = 'docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml down -v';
const HEX40 = /[0-9a-f]{40}/g;

interface Token {
  name: string;
  sha1: string;
  scopes: string[];
}
interface Issue {
  number: number;
  title: string;
  state: string;
  milestone: { id: number } | null;
}
interface Named {
  id: number;
  name?: string;
  title?: string;
  state?: string;
}
interface Repo {
  labels: Named[];
  issues: Issue[];
  milestones: Named[];
}
interface Answer {
  status: number;
  body?: unknown;
}

/** Gitea's token routes and the routes the sandbox's seed calls, as 28.3.0 answers them. */
class FakeGitea {
  readonly tokens: Token[] = [];
  /** Every token that was ever issued, by name. */
  readonly issued: Token[] = [];
  readonly repos = new Map<string, Repo>();
  /** `METHOD path` prefix that answers 500 with a body that must not be shown. */
  failing: string | undefined;
  private org = false;
  private server: Server | undefined;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      void this.answer(request).then(({ status, body }) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(body === undefined ? undefined : JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server?.close(resolve));
  }

  issue(name: string, scopes: string[]): Token {
    const token = { name, sha1: randomBytes(20).toString('hex'), scopes };
    this.tokens.push(token);
    this.issued.push(token);
    return token;
  }

  private async answer(request: IncomingMessage): Promise<Answer> {
    const url = new URL(request.url ?? '/', 'http://gitea.test');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const raw = await text(request);
    const body = (raw === '' ? {} : JSON.parse(raw)) as Record<string, unknown>;
    const method = request.method ?? '';
    if (this.failing !== undefined && `${method} ${path}`.startsWith(this.failing)) {
      return { status: 500, body: { message: 'response body that must not be shown' } };
    }
    const authorization = request.headers.authorization;
    const tokensPath = `/users/${USER}/tokens`;
    if (path === tokensPath || path.startsWith(`${tokensPath}/`)) {
      if (authorization !== `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`) return { status: 401 };
      return this.tokenRoute(method, path.slice(tokensPath.length + 1), url, body);
    }
    const token = this.tokens.find((candidate) => authorization === `token ${candidate.sha1}`);
    if (!['write:organization', 'write:repository', 'write:issue'].every((scope) => token?.scopes.includes(scope))) return { status: 403 };
    return this.seedRoute(method, path, url, body);
  }

  private tokenRoute(method: string, name: string, url: URL, body: Record<string, unknown>): Answer {
    if (method === 'GET') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const limit = Number(url.searchParams.get('limit') ?? '30');
      const shown = this.tokens.slice((page - 1) * limit, page * limit);
      return { status: 200, body: shown.map((token) => ({ name: token.name, sha1: '', token_last_eight: token.sha1.slice(-8) })) };
    }
    if (method === 'POST') {
      if (this.tokens.some((token) => token.name === body.name)) return { status: 400, body: { message: 'access token name has been used already' } };
      return { status: 201, body: this.issue(String(body.name), body.scopes as string[]) };
    }
    const at = this.tokens.findIndex((token) => token.name === name);
    if (at < 0) return { status: 404 };
    this.tokens.splice(at, 1);
    return { status: 204 };
  }

  private seedRoute(method: string, path: string, url: URL, body: Record<string, unknown>): Answer {
    if (path === '/orgs') {
      if (this.org) return { status: 422 };
      this.org = true;
      return { status: 201, body: {} };
    }
    if (path === '/orgs/acme') return { status: 200, body: {} };
    if (path === '/orgs/acme/repos') {
      const name = String(body.name);
      if (this.repos.has(name)) return { status: 409 };
      this.repos.set(name, { labels: [], issues: [], milestones: [] });
      return { status: 201, body: {} };
    }
    const [, name = '', rest = ''] = /^\/repos\/acme\/([^/]+)\/?(.*)$/.exec(path) ?? [];
    const repo = this.repos.get(name);
    if (repo === undefined) return { status: 404 };
    if (rest === '') return { status: 200, body: {} };
    const [kind = '', id, part] = rest.split('/');
    if (kind === 'labels' || kind === 'milestones') {
      const list = repo[kind];
      if (method === 'POST') {
        const made: Named = { id: list.length + 1, state: 'open', ...body };
        list.push(made);
        return { status: 201, body: made };
      }
      const title = url.searchParams.get('name');
      return { status: 200, body: list.filter((entry) => title === null || entry.title === title) };
    }
    if (method === 'POST') {
      const made: Issue = { number: repo.issues.length + 1, title: String(body.title), state: 'open', milestone: null };
      repo.issues.push(made);
      return { status: 201, body: made };
    }
    const issue = repo.issues.find((entry) => entry.number === Number(id));
    if (issue === undefined) return { status: 404 };
    if (part === 'labels') return { status: 200, body: [] };
    if (method === 'PATCH') {
      if (typeof body.title === 'string') issue.title = body.title;
      if (typeof body.state === 'string') issue.state = body.state;
      if (typeof body.milestone === 'number') issue.milestone = { id: body.milestone };
      return { status: 201, body: issue };
    }
    return { status: 200, body: issue };
  }
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  lines: string[];
}

describe('NFR-21 the demo seed', () => {
  let gitea: FakeGitea;
  let address: string;

  beforeEach(async () => {
    gitea = new FakeGitea();
    address = await gitea.start();
  });
  afterEach(() => gitea.stop());

  async function run(extra: Record<string, string> = {}): Promise<Run> {
    const child = spawn(process.execPath, [SEED, GITEA_SEED], {
      env: { GITEA_URL: address, GITEA_USER: USER, GITEA_PASSWORD: PASSWORD, ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const [code, stdout, stderr] = await Promise.all([
      new Promise<number | null>((resolve) => child.on('close', resolve)),
      text(child.stdout),
      text(child.stderr),
    ]);
    return { code, stdout, stderr, lines: stdout.trimEnd().split('\n') };
  }
  const named = (name: string): Token[] => gitea.issued.filter((token) => token.name === name);

  it('NFR-21 a first run seeds, deletes its seed token and prints the token as its last line, labelled', async () => {
    const first = await run();
    expect(first.stderr).toBe('');
    expect(first.code).toBe(0);
    expect(gitea.repos.get('website')?.issues).toHaveLength(30);
    expect(gitea.repos.get('internal')?.issues).toHaveLength(3);
    expect(gitea.repos.get('website')?.milestones.map((milestone) => milestone.title)).toEqual(['1.0', '1.1']);
    expect(named(SEED_TOKEN)).toHaveLength(1);
    expect(gitea.tokens.map(({ name, scopes }) => ({ name, scopes }))).toEqual([{ name: DEMO_TOKEN, scopes: ['write:issue'] }]);
    expect(first.lines.at(-1)).toBe(`DEMO TOKEN: ${gitea.tokens[0]?.sha1}`);
  });

  it('NFR-21 a second run issues no token and says where the first one is', async () => {
    await run();
    const second = await run();
    expect(second.code).toBe(0);
    expect(second.lines.at(-1)).toBe('DEMO READY: the token was printed at the first start');
    expect(second.stdout.match(HEX40)).toBeNull();
    expect(named(DEMO_TOKEN)).toHaveLength(1);
    expect(gitea.tokens.map((token) => token.name)).toEqual([DEMO_TOKEN]);
  });

  it('NFR-21 a later run leaves alone what people changed in Gitea, and still exits 0', async () => {
    await run();
    const issues = gitea.repos.get('website')?.issues ?? [];
    // Issue 1 is one the sandbox's seed resets, issue 11 one it refuses to find changed.
    for (const issue of issues.filter(({ number }) => number === 1 || number === 11)) issue.title = 'Changed by a person';
    const later = await run();
    expect(later.stderr).toBe('');
    expect(later.code).toBe(0);
    expect(issues.filter((issue) => issue.title === 'Changed by a person')).toHaveLength(2);
    expect(named(SEED_TOKEN)).toHaveLength(1);
  });

  it('NFR-21 the token is found behind a page of other tokens', async () => {
    for (let n = 0; n < 60; n += 1) gitea.issue(`other-${n}`, []);
    await run();
    expect((await run()).lines.at(-1)).toMatch(/^DEMO READY: /);
  });

  it('NFR-21 a run after a failed one (seed token left, no demo token) finishes the work', async () => {
    const left = gitea.issue(SEED_TOKEN, ['write:issue']);
    const result = await run();
    expect(result.code).toBe(0);
    expect(gitea.tokens).not.toContain(left);
    expect(gitea.tokens.map((token) => token.name)).toEqual([DEMO_TOKEN]);
    expect(result.lines.at(-1)).toMatch(/^DEMO TOKEN: [0-9a-f]{40}$/);
  });

  it('NFR-21 DEMO_NEW_TOKEN=1 replaces the token', async () => {
    await run();
    const [old] = gitea.tokens;
    const result = await run({ DEMO_NEW_TOKEN: '1' });
    expect(result.code).toBe(0);
    expect(gitea.tokens).toHaveLength(1);
    expect(gitea.tokens[0]?.sha1).not.toBe(old?.sha1);
    expect(result.lines.at(-1)).toBe(`DEMO TOKEN: ${gitea.tokens[0]?.sha1}`);
  });

  it('NFR-21 SEC-3 the output holds one 40-hex value at most and never the password or the seed token', async () => {
    gitea.failing = 'POST /orgs';
    const runs = [await run()];
    gitea.failing = undefined;
    runs.push(await run(), await run(), await run({ DEMO_NEW_TOKEN: '1' }));
    expect(runs.map((result) => result.code)).toEqual([1, 0, 0, 0]);
    const seedTokens = named(SEED_TOKEN);
    expect(seedTokens).toHaveLength(2);
    for (const { stdout, stderr } of runs) {
      const output = stdout + stderr;
      // Compared as booleans, so a failure does not print the value either.
      expect((output.match(HEX40) ?? []).length <= 1).toBe(true);
      expect(output.includes(PASSWORD)).toBe(false);
      expect(seedTokens.some((token) => output.includes(token.sha1))).toBe(false);
    }
  });

  it('NFR-21 a failed call exits 1 and names the call and the status only', async () => {
    const tokens = `/users/${USER}/tokens`;
    for (const [failing, message] of [
      [`DELETE ${tokens}/${SEED_TOKEN}`, 'delete token mandate-demo-seed failed with HTTP 500\n'],
      [`POST ${tokens}`, 'create token mandate-demo-seed failed with HTTP 500\n'],
      [`GET ${tokens}`, 'token list failed with HTTP 500\n'],
    ] as const) {
      gitea.failing = failing;
      const result = await run();
      expect(result.code, failing).toBe(1);
      expect(result.stderr, failing).toBe(message);
      expect(result.stdout, failing).not.toContain('DEMO ');
    }
  });

  it('NFR-21 a failed call of the seed fails the run, and its token is deleted all the same', async () => {
    gitea.failing = 'POST /orgs';
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^org acme failed with HTTP 500\n/);
    expect(result.stderr.trimEnd().split('\n').at(-1)).toBe(WAY_OUT);
    expect(result.stderr).not.toContain('response body');
    expect(result.stdout).toBe('');
    expect(named(SEED_TOKEN)).toHaveLength(1);
    expect(gitea.tokens).toEqual([]);
  });

  it("NFR-21 a seed that finds the demo's data changed ends with the demo's own way out", async () => {
    await run();
    const changed = gitea.repos.get('website')?.issues.find(({ number }) => number === 11);
    if (changed !== undefined) changed.title = 'Changed by a person';
    // Without the demo's token the seed runs again, and refuses what it finds.
    gitea.tokens.length = 0;
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('sandbox state unexpected');
    expect(result.stderr.trimEnd().split('\n').at(-1)).toBe(WAY_OUT);
    expect(result.stdout).not.toContain('DEMO ');
  });

  it('NFR-21 a missing setting is named, and nothing is called', async () => {
    const result = await run({ GITEA_PASSWORD: '' });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe('GITEA_URL, GITEA_USER and GITEA_PASSWORD are required\n');
    expect(gitea.issued).toEqual([]);
  });
});
