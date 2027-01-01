#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Reduces GitHub's published OpenAPI description to the operations this preset uses (PSET-2):
//   pnpm --filter @mandate/github-issues run spec <path of api.github.com.<version>.json>
// The file comes from the repository github/rest-api-description (MIT), directory
// descriptions/api.github.com, and its version is the one src/request.ts sends. The script reads
// that file and writes spec/github.openapi.json: the operations of KEEP and the components they
// reference, without servers, examples, vendor extensions or links. It makes no request.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The preset's endpoints: path -> methods kept. */
const KEEP = {
  '/repos/{owner}/{repo}/issues': ['get'],
  '/repos/{owner}/{repo}/issues/{issue_number}': ['get', 'patch'],
  '/repos/{owner}/{repo}/issues/{issue_number}/labels': ['put'],
  '/repos/{owner}/{repo}/labels': ['get'],
  '/repos/{owner}/{repo}/issues/{issue_number}/comments': ['post'],
  '/repos/{owner}/{repo}/milestones': ['get'],
  '/repos/{owner}/{repo}/milestones/{milestone_number}': ['get', 'patch'],
};
const DROPPED = new Set(['example', 'examples', 'externalDocs', 'servers', 'links']);

/** A description without links: a Markdown link keeps its text, a bare address is removed. */
function withoutLinks(text) {
  return text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/[^\s"`)]+/g, '(link removed)');
}

/** The node without the dropped keys; under `properties` and the component maps a key is a name and stays. */
function cleaned(node, names = false) {
  if (Array.isArray(node)) return node.map((n) => cleaned(n));
  if (node === null || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (!names && (DROPPED.has(k) || k.startsWith('x-'))) continue;
    out[k] = !names && k === 'description' && typeof v === 'string' ? withoutLinks(v) : cleaned(v, !names && k === 'properties');
  }
  return out;
}

function refsOf(node, out) {
  if (Array.isArray(node)) node.forEach((n) => refsOf(n, out));
  else if (node !== null && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string') out.push(v);
      else refsOf(v, out);
    }
  }
  return out;
}

export function reduced(spec) {
  const paths = {};
  for (const [path, methods] of Object.entries(KEEP)) {
    paths[path] = {};
    for (const method of methods) {
      const operation = spec.paths?.[path]?.[method];
      if (operation === undefined) throw new Error(`the description has no ${method} ${path}`);
      paths[path][method] = cleaned(operation);
    }
  }
  const components = {};
  const pending = refsOf(paths, []);
  while (pending.length > 0) {
    const ref = pending.pop();
    const [, section, name] = /^#\/components\/([^/]+)\/([^/]+)$/.exec(ref) ?? [];
    if (section === undefined || name === undefined) throw new Error(`unsupported $ref ${ref}`);
    if (components[section]?.[name] !== undefined) continue;
    const target = spec.components?.[section]?.[name];
    if (target === undefined) throw new Error(`unresolved $ref ${ref}`);
    components[section] ??= {};
    components[section][name] = cleaned(target);
    refsOf(components[section][name], pending);
  }
  for (const section of Object.keys(components)) components[section] = Object.fromEntries(Object.entries(components[section]).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { openapi: spec.openapi, info: { title: spec.info.title, version: spec.info.version, license: { name: spec.info.license.name } }, paths, components };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = process.argv[2];
  if (source === undefined) {
    console.error('usage: reduce-spec.mjs <api.github.com.<version>.json>');
    process.exit(2);
  }
  const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'spec', 'github.openapi.json');
  await writeFile(target, `${JSON.stringify(reduced(JSON.parse(await readFile(source, 'utf8'))), null, 2)}\n`);
  console.log('spec/github.openapi.json written');
}
