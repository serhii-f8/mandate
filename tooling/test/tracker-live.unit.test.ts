// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// The live run of scripts/acceptance/trackers.sh against GitHub and Jira (PSET-14) cannot run
// without accounts. What can be proven without them: the skip, that no variable's value is printed,
// and the requests of the helpers against a local fake.
import { execFile, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = `${root}scripts/acceptance/trackers.sh`;
const TRACKER = `${root}tooling/acceptance/tracker.mjs`;
const REDACT = `${root}tooling/acceptance/redact.mjs`;
const PAGE_API = `${root}tooling/acceptance/page-api.mjs`;

const VARIABLES = {
  github: ['GITHUB_SANDBOX_REPO', 'GITHUB_SANDBOX_TOKEN'],
  jira: ['JIRA_SANDBOX_URL', 'JIRA_SANDBOX_PROJECT', 'JIRA_SANDBOX_EMAIL', 'JIRA_SANDBOX_TOKEN'],
} as const;

interface Result {
  code: number;
  output: string;
}

/** Writes a child's stdin. A child may exit without reading it: that write fails with EPIPE. */
function feed(stdin: Writable, data: string, fail: (error: Error) => void): void {
  stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') fail(error);
  });
  stdin.end(data);
}

function run(file: string, args: string[], env: Record<string, string>, stdin = ''): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: { PATH: process.env.PATH ?? '', ...env } });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: code ?? -1, output });
    });
    feed(child.stdin, stdin, reject);
  });
}

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

/** A server that answers what `answer` says and records every request. */
async function withFake<T>(
  answer: (method: string, url: URL) => [number, unknown?],
  use: (base: string, seen: Seen[]) => Promise<T>,
): Promise<T> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: text === '' ? undefined : JSON.parse(text) });
      const [status, body] = answer(req.method ?? '', new URL(req.url ?? '/', 'http://fake'));
      res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await use(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen);
  } finally {
    server.close();
  }
}

describe('PSET-14 the helper of these tests', () => {
  // The skip line is printed and the script is gone before its stdin is closed. More than a pipe
  // holds makes that certain.
  it('PSET-14 answers for a child that exits without reading its stdin', async () => {
    expect(await run('true', [], {}, 'x'.repeat(4 * 1024 * 1024))).toEqual({ code: 0, output: '' });
  });
});

describe('PSET-14 SEC-3 trackers.sh with a live sandbox', () => {
  for (const tracker of ['github', 'jira'] as const) {
    it(`PSET-14 ${tracker}: without the variables it says it skips and exits 0`, async () => {
      const result = await run('bash', [SCRIPT, tracker], {});
      expect(result).toEqual({ code: 0, output: `skipped: no ${tracker} sandbox configured\n` });
    });

    it(`PSET-14 SEC-3 ${tracker}: with any one variable missing it skips and prints none of the others`, async () => {
      for (const missing of VARIABLES[tracker]) {
        const env = Object.fromEntries(VARIABLES[tracker].filter((n) => n !== missing).map((n) => [n, `secret-value-of-${n}`]));
        const result = await run('bash', [SCRIPT, tracker], env);
        expect(result, missing).toEqual({ code: 0, output: `skipped: no ${tracker} sandbox configured\n` });
      }
    });
  }

  it('SEC-3 a malformed variable is refused by its name, without its value', async () => {
    const good = {
      JIRA_SANDBOX_URL: 'https://jira.example.test',
      JIRA_SANDBOX_PROJECT: 'WEB',
      JIRA_SANDBOX_EMAIL: 'person@example.test',
      JIRA_SANDBOX_TOKEN: 'fake-jira-token-0000000000',
    };
    // Plain http would send the token in the clear.
    for (const [name, value] of [
      ['JIRA_SANDBOX_URL', 'http://plain.example.test'],
      ['JIRA_SANDBOX_PROJECT', "web' }"],
      ['JIRA_SANDBOX_EMAIL', 'no address'],
      ['JIRA_SANDBOX_TOKEN', 'has a space in it 000000000'],
    ] as const) {
      const result = await run('bash', [SCRIPT, 'jira'], { ...good, [name]: value });
      expect(result.code, name).toBe(2);
      expect(result.output, name).toContain(`invalid ${name}`);
      expect(result.output, name).not.toContain(value);
    }
    const github = await run('bash', [SCRIPT, 'github'], { GITHUB_SANDBOX_REPO: 'a/b/c-leak', GITHUB_SANDBOX_TOKEN: 'fake-github-token-000000' });
    expect(github.code).toBe(2);
    expect(github.output).not.toContain('a/b/c-leak');
  });

  it('SEC-3 the script never prints a variable of a sandbox, and does not trace its commands', () => {
    const text = readFileSync(SCRIPT, 'utf8');
    expect(text).not.toMatch(/set\s+-[a-wyz]*x|set\s+-o\s+xtrace|bash\s+-x/);
    const printing = text.split('\n').filter((line) => /(^|[;&|{(]\s*)(echo|printf|pass|fail)\s/.test(line));
    expect(printing.length).toBeGreaterThan(10);
    for (const line of printing) expect(line).not.toMatch(/\$\{?!?(GITHUB_SANDBOX|JIRA_SANDBOX|TTOKEN)/);
    // Everything a live run prints, and the logs it keeps, go through the mask.
    expect(text).toContain('| node "$REPO/tooling/acceptance/redact.mjs"');
  });

  it('SEC-3 redact.mjs masks every value of the named variables, and the forms they travel in', async () => {
    const env = {
      JIRA_SANDBOX_URL: 'https://jira.example.test',
      JIRA_SANDBOX_PROJECT: 'ZED',
      JIRA_SANDBOX_EMAIL: 'person@example.test',
      JIRA_SANDBOX_TOKEN: 'fake+token=0000',
    };
    const basic = Buffer.from('person@example.test:fake+token=0000').toString('base64');
    const input = `GET https://jira.example.test/x jira.example.test ZED-12 person@example.test person%40example.test fake+token=0000 Basic ${basic}\n`;
    const result = await run(process.execPath, [REDACT, ...VARIABLES.jira], env, input);
    expect(result.code).toBe(0);
    for (const secret of ['jira.example.test', 'ZED', 'person', 'fake+token', basic]) expect(result.output).not.toContain(secret);
    expect(result.output).toContain('***-12');
  });
});

describe('PSET-14 trackers.sh binds each preset at its own major version', () => {
  const text = readFileSync(SCRIPT, 'utf8');

  it('PSET-14 the major of every tracker is the one of its preset package', () => {
    const [before = '', after = ''] = text.split('# What differs between the trackers');
    const byDefault = /^PRESET_MAJOR=(\d+)/m.exec(after)?.[1];
    const branches = [...(after.split('\nesac')[0] ?? '').matchAll(/^ {2}(\w+)\)(.*?);;/gms)];
    expect(before).not.toBe('');
    expect(branches.map((b) => b[1])).toEqual(['gitea', 'gitlab', 'openproject', 'github', 'jira']);
    for (const [, tracker, body = ''] of branches) {
      const preset = /PRESET=([a-z-]+);/.exec(body)?.[1] ?? '';
      const { version } = JSON.parse(readFileSync(`${root}presets/${preset}/package.json`, 'utf8')) as { version: string };
      expect(/PRESET_MAJOR=(\d+)/.exec(body)?.[1] ?? byDefault, tracker).toBe(version.split('.')[0]);
    }
  });

  it('PSET-14 the binding and the check of what was bound name no literal major', () => {
    expect(text).toContain("version: '^$PRESET_MAJOR.0.0'");
    expect(text).toContain('$PRESET_PACKAGE $PRESET_MAJOR\\.[0-9.]+, code');
    expect(text).not.toMatch(/\$PRESET_PACKAGE \d/);
  });
});

// The script up to where it would start the stack, with no stack: `node` sends tracker.mjs to a fake
// and `docker` fails. The site is a name that resolves nowhere.
describe('PSET-14 trackers.sh looks at a live project before it writes', () => {
  const issue = (number: number, category: string, labels: string[]) => ({
    key: `WEB-${String(number)}`,
    fields: { labels, status: { statusCategory: { key: category } } },
  });
  const triage = (count: number) => Array.from({ length: count }, (_, i) => issue(i + 2, 'new', ['bug', 'triage']));

  async function live(open: ReturnType<typeof issue>[]) {
    const all = [issue(1, 'done', []), ...open];
    const bin = mkdtempSync(join(tmpdir(), 'trackers-'));
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub('docker', '[[ " $* " != *" up "* ]] || exit 1');
    stub(
      'node',
      `[[ "\${1:-}" != */tracker.mjs ]] || exec '${process.execPath}' "$1" "$2" "$FAKE" "\${@:4}"\nexec '${process.execPath}' "$@"`,
    );
    try {
      return await withFake(
        (_method, url) => {
          if (url.pathname.endsWith('/search/jql')) return [200, { issues: all, isLast: true }];
          return [200, all.find((i) => url.pathname.endsWith(`/${i.key}`))];
        },
        async (base, seen) => {
          const result = await run('bash', [SCRIPT, 'jira'], {
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            FAKE: base,
            JIRA_SANDBOX_URL: 'https://jira.example.test',
            JIRA_SANDBOX_PROJECT: 'WEB',
            JIRA_SANDBOX_EMAIL: 'person@example.test',
            JIRA_SANDBOX_TOKEN: 'fake-jira-token-0000000000',
          });
          return { ...result, methods: new Set(seen.map((s) => s.method)) };
        },
      );
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }
  const refused = async (open: ReturnType<typeof issue>[], reason: string) => {
    const result = await live(open);
    expect(result.output).toContain(`FAIL sandbox-ready — ${reason}; nothing was changed`);
    expect(result.output).not.toContain('stack-healthy');
    expect(result.code).toBe(1);
    expect(result.methods).toEqual(new Set(['GET']));
  };

  it('PSET-14 a prepared project, with 10 triage issues at most, goes on to the stack', { timeout: 30_000 }, async () => {
    expect((await live(triage(10))).output).toContain('FAIL stack-healthy');
  });

  it('PSET-14 an open issue labelled wontfix stops the run', { timeout: 30_000 }, async () => {
    await refused([...triage(1), issue(9, 'new', ['wontfix'])], 'no open issue may be labelled wontfix');
  });

  it('PSET-14 more than 10 triage issues stop the run', { timeout: 30_000 }, async () => {
    await refused(triage(11), 'at most 10 open issues may be labelled triage');
  });

  it('PSET-14 a triage issue with other labels stops the run', { timeout: 30_000 }, async () => {
    await refused([issue(2, 'new', ['triage', 'docs'])], 'the open issues labelled triage must exist and carry exactly bug and triage');
  });
});

describe('PSET-14 tracker.mjs against GitHub', () => {
  const env = { TRACKER_TOKEN: 'fake-github-token' };
  const issue = (number: number, state: string, labels: string[], extra: object = {}) => ({
    number,
    state,
    labels: labels.map((name) => ({ name })),
    ...extra,
  });
  const github =
    (issues: object[]) =>
    (method: string, url: URL): [number, unknown?] => {
      const path = url.pathname.replace('/repos/acme/web.site', '');
      if (method === 'GET' && path === '/issues') return [200, url.searchParams.get('page') === '1' ? issues : []];
      if (method === 'PUT') return [200, []];
      return [200, issue(Number(path.split('/')[2]), 'open', ['triage', 'bug'])];
    };
  const helper = (base: string, ...args: string[]) => run(process.execPath, [TRACKER, 'github', base, ...args], env);

  it('PSET-14 expected counts issues and not pull requests, and sends the headers GitHub asks for', async () => {
    const issues = [issue(2, 'open', ['triage', 'bug']), issue(3, 'open', ['triage'], { pull_request: {} }), issue(4, 'closed', [])];
    await withFake(github(issues), async (base, seen) => {
      expect(JSON.parse((await helper(base, 'expected', 'acme/web.site')).output)).toEqual({
        open: 1,
        closed: 1,
        byLabel: [
          { label: 'bug', value: 1 },
          { label: 'triage', value: 1 },
        ],
        triage: ['2'],
      });
      expect(seen[0]?.url).toBe('/repos/acme/web.site/issues?state=all&per_page=100&page=1');
      expect(seen[0]?.headers).toMatchObject({ authorization: 'Bearer fake-github-token', 'x-github-api-version': '2026-03-10' });
      expect(seen[0]?.headers['user-agent']).toBeTruthy();
    });
  });

  it('PSET-14 reads the labels of the issues named and puts the seeded ones back', async () => {
    await withFake(github([]), async (base, seen) => {
      expect(JSON.parse((await helper(base, 'labels', 'acme/web.site', '41')).output)).toEqual({ '41': ['bug', 'triage'] });
      expect(JSON.parse((await helper(base, 'restore', 'acme/web.site', '41', '42')).output)).toEqual({ restored: 2 });
      expect(seen.slice(1).map((s) => [s.method, s.url, s.body])).toEqual([
        ['PUT', '/repos/acme/web.site/issues/41/labels', { labels: ['bug', 'triage'] }],
        ['PUT', '/repos/acme/web.site/issues/42/labels', { labels: ['bug', 'triage'] }],
      ]);
    });
  });

  it('PSET-14 SEC-3 a refused request is answered as an error without the token', async () => {
    await withFake(
      () => [401, {}],
      async (base) => {
        const result = await helper(base, 'expected', 'acme/web.site');
        expect(JSON.parse(result.output)).toEqual({ error: expect.stringContaining('HTTP 401') as string });
        expect(result.output).not.toContain('fake-github-token');
      },
    );
  });
});

describe('PSET-14 tracker.mjs against Jira', () => {
  const env = { TRACKER_TOKEN: 'fake-jira-token', TRACKER_EMAIL: 'person@example.test' };
  const issue = (key: string, category: string, labels: string[]) => ({ key, fields: { labels, status: { statusCategory: { key: category } } } });
  const jira = (method: string, url: URL): [number, unknown?] => {
    if (url.pathname === '/rest/api/3/search/jql') {
      return url.searchParams.get('nextPageToken') === null
        ? [200, { issues: [issue('WEB-10', 'new', ['triage', 'bug'])], isLast: false, nextPageToken: 'p2' }]
        : [200, { issues: [issue('WEB-9', 'indeterminate', ['triage']), issue('WEB-1', 'done', [])], isLast: true }];
    }
    if (method === 'PUT') return [204];
    return [200, issue('WEB-9', 'new', ['triage', 'bug'])];
  };
  const helper = (base: string, ...args: string[]) => run(process.execPath, [TRACKER, 'jira', base, ...args], env);

  it('PSET-14 expected follows the page token to the last page and sorts keys by their number', async () => {
    await withFake(jira, async (base, seen) => {
      expect(JSON.parse((await helper(base, 'expected', 'WEB')).output)).toMatchObject({ open: 2, closed: 1, triage: ['WEB-9', 'WEB-10'] });
      expect(seen).toHaveLength(2);
      expect(new URL(seen[0]?.url ?? '', base).searchParams.get('jql')).toBe('project = "WEB" ORDER BY created DESC');
      expect(seen[0]?.headers.authorization).toBe(`Basic ${Buffer.from('person@example.test:fake-jira-token').toString('base64')}`);
    });
  });

  it('PSET-14 reads the labels of the issues named and puts the seeded ones back', async () => {
    await withFake(jira, async (base, seen) => {
      expect(JSON.parse((await helper(base, 'labels', 'WEB', 'WEB-9')).output)).toEqual({ 'WEB-9': ['bug', 'triage'] });
      expect(JSON.parse((await helper(base, 'restore', 'WEB', 'WEB-9')).output)).toEqual({ restored: 1 });
      expect(seen.at(-1)).toMatchObject({ method: 'PUT', url: '/rest/api/3/issue/WEB-9', body: { fields: { labels: ['bug', 'triage'] } } });
    });
  });

  it('PSET-14 an id that is no issue key of the project sends nothing', async () => {
    await withFake(jira, async (base, seen) => {
      for (const id of ['../project/WEB', '9', 'OTHER-9']) {
        expect(JSON.parse((await helper(base, 'restore', 'WEB', id)).output), id).toHaveProperty('error');
      }
      expect(seen).toHaveLength(0);
    });
  });
});

describe('PSET-14 SEC-3 page-api.mjs stores a basic credential', () => {
  it('SEC-3 takes user name and password as two lines of stdin, never argv', async () => {
    await withFake(
      (method) => (method === 'PUT' ? [204] : [200, { csrfToken: 'csrf' }]),
      async (base, seen) => {
        const result = await new Promise<string>((resolve, reject) => {
          const child = execFile(
            process.execPath,
            [PAGE_API, base, 'put-credential', 'tracker-integration', 'basic'],
            { env: { PATH: process.env.PATH ?? '', MANDATE_PAGE_COOKIE: 'c=1' } },
            (_error, stdout) => {
              resolve(stdout);
            },
          );
          if (child.stdin === null) reject(new Error('no stdin'));
          else feed(child.stdin, 'person@example.test\nfake-jira-token\n', reject);
        });
        expect(JSON.parse(result)).toEqual({ status: 204 });
        expect(seen.at(-1)?.body).toEqual({ username: 'person@example.test', password: 'fake-jira-token' });
      },
    );
  });
});
