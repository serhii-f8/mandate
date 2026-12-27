// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The vendored spec and the sandbox recordings of the Gitea preset (NFR-17). `pnpm record`
 * writes them from the sandbox; these tests pin their shape without a sandbox: every case of
 * test/cases.json and test/write-cases.json has a recording of the same requests, nothing
 * credential-like is stored, and the spec holds exactly the preset endpoints.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';

const root = fileURLToPath(new URL('..', import.meta.url));
const readJson = async (...parts: string[]): Promise<unknown> => JSON.parse(await readFile(join(root, ...parts), 'utf8')) as unknown;

interface ReadCase {
  readonly name: string;
  readonly operation: string;
  readonly exchanges: readonly RecordedExchange['request'][];
  readonly expect: {
    /** The `id` values the preset answers, in order. */
    readonly ids?: readonly string[];
    /** What Gitea answered, where the preset answers less (a milestone filter Gitea did not apply by title). */
    readonly upstream_ids?: readonly string[];
    readonly names?: readonly string[];
    readonly titles?: readonly string[];
    readonly labels?: Readonly<Record<string, readonly string[]>>;
  };
}
interface WriteCase {
  readonly name: string;
  /** Sent before the steps to bring the sandbox into the state the case needs; not recorded. */
  readonly setup?: readonly RecordedExchange['request'][];
  readonly steps: readonly RecordedExchange['request'][];
}
interface Recording {
  readonly exchanges: readonly RecordedExchange[];
}

const readCases = (await readJson('test', 'cases.json')) as ReadCase[];
const writeCases = (await readJson('test', 'write-cases.json')) as WriteCase[];
const recording = async (dir: 'recordings' | 'recordings/write', name: string): Promise<Recording> =>
  (await readJson('test', ...dir.split('/'), `${name}.json`)) as Recording;

/** Replaces `{ "$label": name }` in a write step with the id from the case's own labels listing. */
function resolveLabels(value: unknown, labels: readonly { id: number; name: string }[]): unknown {
  if (Array.isArray(value)) return value.map((v) => resolveLabels(v, labels));
  if (typeof value === 'object' && value !== null) {
    const ref = (value as { $label?: unknown }).$label;
    if (typeof ref === 'string') return labels.find((l) => l.name === ref)?.id;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveLabels(v, labels)]));
  }
  return value;
}

/** The identifiers Gitea answered in one exchange, as strings: issue numbers, or milestone IDs. */
const idsOf = (ex: RecordedExchange, key: 'number' | 'id'): string[] =>
  (Array.isArray(ex.response.body) ? (ex.response.body as Record<string, number>[]) : [ex.response.body as Record<string, number>]).map((i) => String(i[key]));

const HEX40 = /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/;
const TOKEN_WORD = /token\s+[0-9a-f]{20,}/i;

/** Every string below `node` outside keys named like `sha`. */
function strings(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') out.push(node);
  else if (Array.isArray(node)) node.forEach((n) => strings(n, out));
  else if (typeof node === 'object' && node !== null) {
    for (const [k, v] of Object.entries(node)) {
      if (!/sha/i.test(k)) strings(v, out);
    }
  }
  return out;
}

async function recordingFiles(): Promise<string[]> {
  const files: string[] = [];
  for (const dir of ['recordings', 'recordings/write']) {
    for (const f of await readdir(join(root, 'test', dir))) if (f.endsWith('.json')) files.push(join(root, 'test', dir, f));
  }
  return files;
}

describe('NFR-17 Gitea recordings', () => {
  it('NFR-17 every case has a recording whose requests equal the case requests', async () => {
    expect(readCases.length).toBeGreaterThan(0);
    expect(writeCases.length).toBeGreaterThan(0);
    for (const c of readCases) {
      const rec = await recording('recordings', c.name);
      expect(rec.exchanges.map((e) => e.request), c.name).toEqual(c.exchanges);
    }
    for (const c of writeCases) {
      const rec = await recording('recordings/write', c.name);
      let labels: { id: number; name: string }[] = [];
      const wanted: unknown[] = [];
      for (const [i, step] of c.steps.entries()) {
        wanted.push({ ...step, ...(step.body === undefined ? {} : { body: resolveLabels(step.body, labels) }) });
        const body = rec.exchanges[i]?.response.body;
        if (step.method === 'GET' && Array.isArray(body)) labels = body as { id: number; name: string }[];
      }
      expect(rec.exchanges.map((e) => e.request), c.name).toEqual(wanted);
    }
  });

  it('NFR-17 the read recordings hold what each case expects', async () => {
    for (const c of readCases) {
      const rec = await recording('recordings', c.name);
      const answered = rec.exchanges.filter((e) => e.response.status === 200);
      const key = c.operation === 'issues.milestones' ? 'id' : 'number';
      const ids = c.expect.upstream_ids ?? c.expect.ids;
      // A search by milestone looks the title up first; that exchange answers milestones, not issues.
      const records = answered.filter((e) => key === 'id' || e.request.path.includes('/issues'));
      if (ids !== undefined) expect(records.flatMap((e) => idsOf(e, key)), c.name).toEqual(ids);
      if (c.expect.titles !== undefined) expect(answered.flatMap((e) => (Array.isArray(e.response.body) ? e.response.body : [e.response.body]) as { title: string }[]).map((m) => m.title), c.name).toEqual(c.expect.titles);
      if (c.expect.names !== undefined) expect((answered[0]?.response.body as { name: string }[]).map((l) => l.name), c.name).toEqual(c.expect.names);
      for (const [number, names] of Object.entries(c.expect.labels ?? {})) {
        const issue = answered.filter((e) => e.request.path.includes('/issues')).flatMap((e) => (Array.isArray(e.response.body) ? e.response.body : [e.response.body]) as { number: number; labels: { name: string }[] }[]).find((i) => String(i.number) === number);
        expect(issue?.labels.map((l) => l.name).sort(), `${c.name} #${number}`).toEqual([...names].sort());
      }
    }
    const missing = (await recording('recordings', 'get-many-website')).exchanges.at(-1);
    expect(missing?.response.status).toBe(404);
  });

  it('NFR-17 the recordings show what Gitea does with label names: all of them must be on the issue, and a name nobody has is dropped', async () => {
    const labelsOf = async (name: string): Promise<string[][]> =>
      (await recording('recordings', name)).exchanges.flatMap((e) => (e.response.body as { labels: { name: string }[] }[]).map((i) => i.labels.map((l) => l.name).sort()));
    const both = await labelsOf('search-website-bug-and-triage');
    expect(both).toHaveLength(5);
    for (const labels of both) expect(labels).toEqual(['bug', 'triage']);
    // Ten open issues have `bug` (search-website-bug-open); with `triage` beside it five are left.
    expect((await labelsOf('search-website-bug-open')).length).toBe(10);
    // `no-such-label` alone: issues with any labels or none, so the filter was dropped.
    expect(new Set((await labelsOf('search-website-label-unknown')).map((l) => l.join(','))).size).toBeGreaterThan(1);
    // Beside `bug`: issues that have `bug`, with and without `triage`, so only the unknown name was dropped.
    const mixed = await labelsOf('search-website-label-known-and-unknown');
    expect(mixed.every((l) => l.includes('bug'))).toBe(true);
    expect(mixed.some((l) => l.length === 1)).toBe(true);
  });

  it('POL-2 the recordings show Gitea binding a milestone ID to the repository in the path: 404 for the ID of another repository', async () => {
    for (const [dir, name] of [['recordings', 'milestones-website-other-repository'], ['recordings/write', 'close-milestone-other-repository']] as const) {
      const rec = await recording(dir, name);
      expect(rec.exchanges.map((e) => [e.request.method, e.request.path, e.response.status]), name).toEqual([['GET', '/repos/acme/website/milestones/3', 404]]);
    }
  });

  it('PSET-10 set-labels-duplicate-name shows a repository with two labels of one name', async () => {
    const [ex] = (await recording('recordings/write', 'set-labels-duplicate-name')).exchanges;
    const bugs = (ex?.response.body as { id: number; name: string }[]).filter((l) => l.name === 'bug');
    expect(bugs).toHaveLength(2);
    expect(new Set(bugs.map((l) => l.id)).size).toBe(2);
  });

  it('PSET-2 the vendored spec holds no example', async () => {
    const found: string[] = [];
    const walk = (node: unknown, path: string, underProperties: boolean): void => {
      if (Array.isArray(node)) for (const n of node) walk(n, path, false);
      else if (typeof node === 'object' && node !== null) {
        for (const [k, v] of Object.entries(node)) {
          if ((k === 'example' || k === 'examples') && !underProperties) found.push(`${path}/${k}`);
          else walk(v, `${path}/${k}`, k === 'properties');
        }
      }
    };
    walk(await readJson('spec', 'gitea.swagger.json'), '', false);
    expect(found).toEqual([]);
  });

  it('NFR-17 the recordings show both sides of open: open and closed issues, an open and a closed milestone', async () => {
    const states = async (name: string): Promise<string[]> =>
      (await recording('recordings', name)).exchanges.flatMap((e) => (Array.isArray(e.response.body) ? (e.response.body as { state: string }[]).map((i) => i.state) : []));
    expect(new Set(await states('search-website-bug-open'))).toEqual(new Set(['open']));
    expect(new Set(await states('search-website-closed'))).toEqual(new Set(['closed']));
    expect(await states('milestones-website')).toEqual(['closed', 'open']);
    expect(await states('milestones-website-open')).toEqual(['open']);
    expect(await states('milestones-website-closed')).toEqual(['closed']);
  });

  it('NFR-17 PSET-7 no recording names an address of the machine or holds an email address', async () => {
    for (const file of await recordingFiles()) {
      const text = await readFile(file, 'utf8');
      expect(text, file).not.toMatch(/127\.0\.0\.1|localhost|@/i);
      for (const host of [...text.matchAll(/https?:\/\/([^/\s"\\]+)/g)].map((m) => m[1])) expect(host, file).toBe('gitea-sandbox:3000');
    }
  });

  it('NFR-17 no recording or the spec contains a token-like value', async () => {
    const spec = JSON.stringify(await readJson('spec', 'gitea.swagger.json'));
    expect(spec).not.toMatch(HEX40);
    expect(spec).not.toMatch(TOKEN_WORD);
    for (const file of await recordingFiles()) {
      const text = await readFile(file, 'utf8');
      expect(text.toLowerCase(), file).not.toContain('authorization');
      expect(text, file).not.toMatch(TOKEN_WORD);
      for (const s of strings(JSON.parse(text))) expect(s, file).not.toMatch(HEX40);
    }
  });

  it('NFR-17 the vendored spec holds exactly the preset endpoints', async () => {
    const spec = (await readJson('spec', 'gitea.swagger.json')) as {
      swagger: string;
      basePath: string;
      securityDefinitions: Record<string, unknown>;
      paths: Record<string, Record<string, unknown>>;
    };
    expect(spec.swagger).toBe('2.0');
    expect(spec.basePath).toBe('/api/v1');
    expect(spec.securityDefinitions).toHaveProperty('AuthorizationHeaderToken');
    const methods = Object.fromEntries(
      Object.entries(spec.paths).map(([p, item]) => [p, Object.keys(item).filter((k) => k !== 'parameters').sort()]),
    );
    expect(methods).toEqual({
      '/repos/{owner}/{repo}/issues': ['get'],
      '/repos/{owner}/{repo}/issues/{index}': ['get', 'patch'],
      '/repos/{owner}/{repo}/issues/{index}/comments': ['post'],
      '/repos/{owner}/{repo}/issues/{index}/labels': ['put'],
      '/repos/{owner}/{repo}/labels': ['get'],
      '/repos/{owner}/{repo}/milestones': ['get'],
      '/repos/{owner}/{repo}/milestones/{id}': ['get', 'patch'],
    });
    const refs: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (typeof node === 'object' && node !== null) {
        for (const [k, v] of Object.entries(node)) {
          if (k === '$ref' && typeof v === 'string') refs.push(v);
          else walk(v);
        }
      }
    };
    walk(spec);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const m = /^#\/(definitions|parameters|responses)\/(.+)$/.exec(ref);
      expect(m, ref).not.toBeNull();
      const section = (spec as unknown as Record<string, Record<string, unknown> | undefined>)[m?.[1] ?? ''];
      expect(section?.[m?.[2] ?? ''], ref).toBeDefined();
    }
  });

  it('NFR-17 the milestone recordings show a close, a reopening, and a milestone that was closed before and stays closed', async () => {
    const states = async (name: string): Promise<unknown[]> => (await recording('recordings/write', name)).exchanges.map((e) => [e.request.method, e.response.status, (e.response.body as { state: string }).state]);
    expect(await states('close-milestone')).toEqual([['GET', 200, 'open'], ['PATCH', 200, 'closed']]);
    expect(await states('rollback-milestone-open-before')).toEqual([['GET', 200, 'closed'], ['PATCH', 200, 'open']]);
    expect(await states('rollback-milestone-closed-before')).toEqual([['GET', 200, 'closed'], ['PATCH', 200, 'closed']]);
  });

  it('NFR-17 put-names-drops-unknown shows Gitea dropping an unknown name with 200', async () => {
    const rec = await recording('recordings/write', 'put-names-drops-unknown');
    const [ex] = rec.exchanges;
    expect(rec.exchanges).toHaveLength(1);
    expect(ex?.request.body).toEqual({ labels: ['feature', 'no-such-label'] });
    expect(ex?.response.status).toBe(200);
    expect((ex?.response.body as { name: string }[]).map((l) => l.name)).toEqual(['feature']);
  });
});
