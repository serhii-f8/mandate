// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The vendored spec and the recordings of the Jira preset (NFR-17, PSET-2, PSET-7). The recordings
 * were written by hand from Atlassian's OpenAPI document, so what can be proven about them is that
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
const specText = await readText('spec', 'jira.openapi.json');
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
    return [...missing, ...Object.entries(value).flatMap(([key, v]) => {
      if (key in properties) return differences(properties[key], v, `${at}.${key}`);
      // `fields` of an issue: the document says any key, and nothing about the values.
      return isObject(schema.additionalProperties) ? [] : [`${at}.${key}: unknown key`];
    })];
  }
  if (schema.type === 'integer') return Number.isInteger(value) ? [] : [`${at}: not an integer`];
  return typeof schema.type !== 'string' || typeof value === schema.type ? [] : [`${at}: not a ${schema.type}`];
}

/** The operation of the spec a recorded request calls. */
function operationOf(request: RecordedExchange['request']): Json {
  // A literal path wins over a template: `/issue/bulkfetch` is no issue key.
  const literal = spec.paths[request.path]?.[request.method.toLowerCase()];
  if (literal !== undefined) return literal;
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

describe('NFR-17 Jira recordings', () => {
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
        expect(described, where).toBeDefined();
        // Only a 2xx that has a body is described by a schema.
        const answer = resolved(described);
        if (response.body !== undefined && response.status < 300) expect(differences(jsonSchemaOf(answer), response.body, 'answer'), where).toEqual([]);
      }
    }
  });

  it('NFR-17 the comparison is not blind: a missing key, a wrong type and an unknown key are found', () => {
    const body = all.find((r) => r.file.endsWith('milestones-web.json'))?.exchanges[1]?.response.body as Json[];
    const schema = { $ref: '#/components/schemas/Version' };
    expect(differences(schema, body[0], 'v')).toEqual([]);
    expect(differences(schema, { ...body[0], released: 'yes' }, 'v')).toEqual(['v.released: not a boolean']);
    expect(differences(schema, { ...body[0], nonsense: 1 }, 'v')).toEqual(['v.nonsense: unknown key']);
    expect(differences({ $ref: '#/components/schemas/BulkFetchIssueRequestBean' }, { fields: [] }, 'b')).toEqual(['b.issueIdsOrKeys: missing']);
  });

  it('PSET-7 every host of a recording is an example host, and there is no address, account or token', () => {
    for (const { file, text } of all) {
      for (const host of [...text.matchAll(/https?:\/\/([^/\s"\\]+)/g)].map((m) => m[1])) expect(host, file).toMatch(/\.example\.test$/);
      expect(text, file).not.toMatch(/@|127\.0\.0\.1|localhost|authorization|"basic |ATATT|emailAddress|avatar/i);
      for (const id of [...text.matchAll(/"accountId": "([^"]+)"/g)].map((m) => m[1])) expect(id, file).toMatch(/^account-[0-9]+$/);
      for (const name of [...text.matchAll(/"displayName": "([^"]+)"/g)].map((m) => m[1])) expect(name, file).toMatch(/^User [0-9]+$/);
    }
  });
});

describe('PSET-2 vendored Jira spec', () => {
  it('PSET-2 holds exactly the operations the preset uses, and every reference resolves', () => {
    expect(spec.openapi).toMatch(/^3\.0\./);
    expect(Object.fromEntries(Object.entries(spec.paths).map(([path, item]) => [path, Object.keys(item).sort()]))).toEqual({
      '/rest/api/3/search/jql': ['get'],
      '/rest/api/3/issue/bulkfetch': ['post'],
      '/rest/api/3/issue/{issueIdOrKey}': ['get', 'put'],
      '/rest/api/3/issue/{issueIdOrKey}/transitions': ['get', 'post'],
      '/rest/api/3/issue/{issueIdOrKey}/comment': ['post'],
      '/rest/api/3/project/{projectIdOrKey}': ['get'],
      '/rest/api/3/project/{projectIdOrKey}/statuses': ['get'],
      '/rest/api/3/project/{projectIdOrKey}/versions': ['get'],
      '/rest/api/3/version/{id}': ['get', 'put'],
    });
    const refs = [...specText.matchAll(/"\$ref": "([^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const $ref of refs) expect(() => resolved({ $ref }), $ref).not.toThrow();
  });

  it('PSET-2 PSET-7 has no servers, examples, vendor extensions or links, and names its licence', () => {
    expect(specText).not.toMatch(/https?:|atlassian|"servers"|"externalDocs"|"security"|"examples?"|"x-[a-z]/i);
    expect(spec.info.license).toEqual({ name: 'Apache 2.0' });
  });
});
