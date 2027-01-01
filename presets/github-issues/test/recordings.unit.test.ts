// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The vendored spec and the recordings of the GitHub preset (NFR-17, PSET-2, PSET-7). The recordings
 * were written by hand from GitHub's OpenAPI description, so what can be proven about them is that
 * they agree with it: every request is an operation of the vendored spec with parameters it knows,
 * and every answer has the keys and types its response schema requires.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';

type Json = Record<string, unknown>;
interface Case {
  readonly name: string;
  readonly exchanges?: readonly RecordedExchange['request'][];
  readonly steps?: readonly RecordedExchange['request'][];
}

const root = fileURLToPath(new URL('..', import.meta.url));
const readText = (...parts: string[]): Promise<string> => readFile(join(root, ...parts), 'utf8');
const specText = await readText('spec', 'github.openapi.json');
const spec = JSON.parse(specText) as { openapi: string; info: Json; paths: Record<string, Record<string, Json>>; components: Record<string, Record<string, Json>> };
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The node with its `$ref` followed. */
function resolved(node: unknown): Json {
  if (!isObject(node)) throw new Error('not an object of the spec');
  if (typeof node.$ref !== 'string') return node;
  const [, section = '', name = ''] = /^#\/components\/([^/]+)\/([^/]+)$/.exec(node.$ref) ?? [];
  return resolved(spec.components[section]?.[name]);
}

/** Where `value` lacks what `schema` requires: types, enums, required keys and the keys the schema does not know. */
function differences(raw: unknown, value: unknown, at: string): string[] {
  const schema = resolved(raw);
  if (value === null) return schema.nullable === true ? [] : [`${at}: null`];
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const branches = ((schema.oneOf ?? schema.anyOf) as unknown[]).map((branch) => differences(branch, value, at));
    return branches.some((found) => found.length === 0) ? [] : (branches[0] ?? []);
  }
  if (Array.isArray(schema.allOf)) return (schema.allOf as unknown[]).flatMap((part) => differences(part, value, at).filter((d) => !d.endsWith('unknown key')));
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return [`${at}: not in enum`];
  if (schema.type === 'array') return Array.isArray(value) ? value.flatMap((entry, i) => differences(schema.items, entry, `${at}[${String(i)}]`)) : [`${at}: not an array`];
  if (schema.type === 'object') {
    if (!isObject(value)) return [`${at}: not an object`];
    const properties = isObject(schema.properties) ? schema.properties : {};
    const missing = ((schema.required ?? []) as string[]).filter((key) => !(key in value)).map((key) => `${at}.${key}: missing`);
    return [...missing, ...Object.entries(value).flatMap(([key, v]) => (key in properties ? differences(properties[key], v, `${at}.${key}`) : [`${at}.${key}: unknown key`]))];
  }
  if (schema.type === 'integer') return Number.isInteger(value) ? [] : [`${at}: not an integer`];
  return typeof schema.type !== 'string' || typeof value === schema.type ? [] : [`${at}: not a ${schema.type}`];
}

/** The operation of the spec a recorded request calls. */
function operationOf(request: RecordedExchange['request']): Json {
  for (const [template, methods] of Object.entries(spec.paths)) {
    if (new RegExp(`^${template.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(request.path)) {
      const operation = methods[request.method.toLowerCase()];
      if (operation !== undefined) return operation;
    }
  }
  throw new Error(`no operation for ${request.method} ${request.path}`);
}

const jsonSchemaOf = (holder: Json): unknown => ((holder.content as Json)['application/json'] as Json | undefined)?.schema;

async function recordings(): Promise<{ file: string; text: string; exchanges: RecordedExchange[] }[]> {
  const out = [];
  for (const dir of ['recordings', join('recordings', 'write')]) {
    for (const name of (await readdir(join(root, 'test', dir))).filter((f) => f.endsWith('.json')).sort()) {
      const text = await readText('test', dir, name);
      out.push({ file: join(dir, name), text, exchanges: (JSON.parse(text) as { exchanges: RecordedExchange[] }).exchanges });
    }
  }
  return out;
}
const all = await recordings();

describe('NFR-17 GitHub recordings', () => {
  it('NFR-17 every case has a recording of its requests, and there is no other recording', async () => {
    const reads = JSON.parse(await readText('test', 'cases.json')) as Case[];
    const writes = JSON.parse(await readText('test', 'write-cases.json')) as Case[];
    const wanted = new Map([...reads.map((c) => [join('recordings', `${c.name}.json`), c.exchanges] as const), ...writes.map((c) => [join('recordings', 'write', `${c.name}.json`), c.steps] as const)]);
    expect(all.map((r) => r.file).sort()).toEqual([...wanted.keys()].sort());
    for (const r of all) expect(r.exchanges.map((e) => e.request), r.file).toEqual(wanted.get(r.file));
  });

  it('NFR-17 every recorded request and answer agrees with the vendored spec', () => {
    for (const r of all) {
      for (const { request, response } of r.exchanges) {
        const operation = operationOf(request);
        const where = `${r.file} ${request.method} ${request.path}`;
        const known = ((operation.parameters ?? []) as unknown[]).map(resolved).filter((p) => p.in === 'query').map((p) => p.name);
        for (const key of Object.keys(request.query ?? {})) expect(known, where).toContain(key);
        if (request.body !== undefined) expect(differences(jsonSchemaOf(resolved(operation.requestBody)), request.body, 'body'), where).toEqual([]);
        const described = (operation.responses as Json)[String(response.status)];
        // GitHub's description lists no 404 for the milestone update; every other status is described.
        if (described === undefined) expect([request.method, response.status], where).toEqual(['PATCH', 404]);
        else expect(differences(jsonSchemaOf(resolved(described)), response.body, 'answer'), where).toEqual([]);
      }
    }
  });

  it('NFR-17 the comparison is not blind: a missing key, a wrong type and an unknown key are found', () => {
    const schema = { $ref: '#/components/schemas/milestone' };
    const body = all.find((r) => r.file.endsWith('milestones-website.json'))?.exchanges[0]?.response.body as Json[];
    const [milestone] = body;
    expect(differences(schema, milestone, 'm')).toEqual([]);
    expect(differences(schema, { ...milestone, number: '1' }, 'm')).toEqual(['m.number: not an integer']);
    expect(differences(schema, { ...milestone, nonsense: 1 }, 'm')).toEqual(['m.nonsense: unknown key']);
    expect(differences(schema, { title: 'x' }, 'm')).toContain('m.number: missing');
  });

  it('PSET-7 every host of a recording is an example host, and there is no address, account or token', () => {
    for (const { file, text } of all) {
      const hosts = [...text.matchAll(/https?:\/\/([^/\s"\\]+)/g)].map((m) => m[1]);
      for (const host of hosts) expect(host, file).toMatch(/\.example\.test$/);
      expect(text, file).not.toMatch(/@|127\.0\.0\.1|localhost|authorization|bearer|gh[a-z]_|github_pat_/i);
      for (const login of [...text.matchAll(/"login": "([^"]+)"/g)].map((m) => m[1])) expect(login, file).toMatch(/^user-[0-9]+$/);
    }
  });
});

describe('PSET-2 vendored GitHub spec', () => {
  it('PSET-2 holds exactly the operations the preset uses, and every reference resolves', () => {
    expect(spec.openapi).toMatch(/^3\.0\./);
    expect(Object.fromEntries(Object.entries(spec.paths).map(([path, item]) => [path, Object.keys(item).sort()]))).toEqual({
      '/repos/{owner}/{repo}/issues': ['get'],
      '/repos/{owner}/{repo}/issues/{issue_number}': ['get', 'patch'],
      '/repos/{owner}/{repo}/issues/{issue_number}/comments': ['post'],
      '/repos/{owner}/{repo}/issues/{issue_number}/labels': ['put'],
      '/repos/{owner}/{repo}/labels': ['get'],
      '/repos/{owner}/{repo}/milestones': ['get'],
      '/repos/{owner}/{repo}/milestones/{milestone_number}': ['get', 'patch'],
    });
    const refs = [...specText.matchAll(/"\$ref": "([^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const $ref of refs) expect(() => resolved({ $ref }), $ref).not.toThrow();
  });

  it('PSET-2 PSET-7 has no servers, examples, vendor extensions or links, and names its licence', async () => {
    expect(specText).not.toMatch(/https?:|github\.com|"servers"|"externalDocs"|"x-[a-z]/);
    const found: string[] = [];
    const walk = (node: unknown, names: boolean): void => {
      if (Array.isArray(node)) for (const n of node) walk(n, false);
      else if (isObject(node)) {
        for (const [k, v] of Object.entries(node)) {
          if (!names && ['example', 'examples', 'links'].includes(k)) found.push(k);
          walk(v, !names && k === 'properties');
        }
      }
    };
    walk(spec, false);
    expect(found).toEqual([]);
    expect(spec.info.license).toEqual({ name: 'MIT' });
    expect(await readText('spec', 'LICENSE')).toContain('Copyright (c) 2020 GitHub');
  });
});
