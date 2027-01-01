#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Reduces Atlassian's published OpenAPI document to what this preset uses (PSET-2):
//   pnpm --filter @mandate/jira-issues run spec <path of swagger-v3.v3.json>
// The file is the OpenAPI document of the Jira Cloud platform REST API v3, which its reference pages
// offer for download. The script reads that file and writes spec/jira.openapi.json: the operations
// of KEEP with the query parameters the code sends, and of the schemas they reference the properties
// of PROPERTIES. Servers, security, examples, vendor extensions, links and every description except
// the one OpenAPI requires on a response are left out. It makes no request.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = '/rest/api/3';
/** The preset's endpoints: path -> method -> query parameters kept. */
const KEEP = {
  [`${API}/search/jql`]: { get: ['jql', 'nextPageToken', 'maxResults', 'fields'] },
  [`${API}/issue/bulkfetch`]: { post: [] },
  [`${API}/issue/{issueIdOrKey}`]: { get: ['fields'], put: [] },
  [`${API}/issue/{issueIdOrKey}/transitions`]: { get: [], post: [] },
  [`${API}/issue/{issueIdOrKey}/comment`]: { post: [] },
  [`${API}/project/{projectIdOrKey}`]: { get: [] },
  [`${API}/project/{projectIdOrKey}/statuses`]: { get: [] },
  [`${API}/project/{projectIdOrKey}/versions`]: { get: [] },
  [`${API}/version/{id}`]: { get: [], put: [] },
};
/** Of a schema named here only these properties are kept: the others would pull in most of Jira. */
const PROPERTIES = {
  SearchAndReconcileResults: ['isLast', 'issues', 'nextPageToken'],
  IssueBean: ['expand', 'fields', 'id', 'key', 'self', 'transitions'],
  BulkFetchIssueRequestBean: ['expand', 'fields', 'issueIdsOrKeys'],
  IssueTransition: ['hasScreen', 'id', 'isAvailable', 'isConditional', 'isGlobal', 'isInitial', 'looped', 'name', 'to'],
  StatusDetails: ['description', 'iconUrl', 'id', 'name', 'self', 'statusCategory'],
  IssueUpdateDetails: ['fields', 'transition'],
  Comment: ['author', 'body', 'created', 'id', 'jsdPublic', 'self', 'updateAuthor', 'updated'],
  UserDetails: ['accountId', 'accountType', 'active', 'displayName', 'self'],
  Project: ['id', 'key', 'name', 'projectTypeKey', 'self', 'simplified', 'style'],
  Version: ['archived', 'description', 'id', 'name', 'overdue', 'projectId', 'releaseDate', 'released', 'self', 'startDate', 'userReleaseDate', 'userStartDate'],
};
const DROPPED = new Set(['example', 'examples', 'externalDocs', 'servers', 'links', 'security', 'tags', 'xml', 'deprecated', 'description']);

/** The node without the dropped keys; under `properties` a key is a name and stays. */
function cleaned(node, names = false) {
  if (Array.isArray(node)) return node.map((n) => cleaned(n));
  if (node === null || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (!names && (DROPPED.has(k) || k.startsWith('x-'))) continue;
    out[k] = cleaned(v, !names && k === 'properties');
  }
  return out;
}

function operationOf(source, query) {
  const out = cleaned(source);
  const parameters = (source.parameters ?? []).filter((p) => p.in === 'path' || query.includes(p.name));
  if (parameters.length !== (source.parameters ?? []).filter((p) => p.in === 'path').length + query.length) throw new Error(`${source.operationId}: a query parameter is missing`);
  out.parameters = parameters.map((p) => cleaned(p));
  // The only text OpenAPI requires, on one line.
  for (const [status, response] of Object.entries(source.responses)) out.responses[status].description = response.description.replace(/\s*\n[\s*]*/g, ' ').trim();
  return out;
}

function schemaOf(name, source) {
  const out = cleaned(source);
  const kept = PROPERTIES[name];
  if (kept === undefined) return out;
  const missing = kept.filter((p) => source.properties?.[p] === undefined);
  if (missing.length > 0) throw new Error(`schema ${name} has no ${missing.join(', ')}`);
  out.properties = Object.fromEntries(kept.map((p) => [p, out.properties[p]]));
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
    for (const [method, query] of Object.entries(methods)) {
      const operation = spec.paths?.[path]?.[method];
      if (operation === undefined) throw new Error(`the document has no ${method} ${path}`);
      paths[path][method] = operationOf(operation, query);
    }
  }
  const schemas = {};
  const pending = refsOf(paths, []);
  while (pending.length > 0) {
    const ref = pending.pop();
    const name = /^#\/components\/schemas\/([^/]+)$/.exec(ref)?.[1];
    if (name === undefined) throw new Error(`unsupported $ref ${ref}`);
    if (schemas[name] !== undefined) continue;
    const target = spec.components?.schemas?.[name];
    if (target === undefined) throw new Error(`unresolved $ref ${ref}`);
    schemas[name] = schemaOf(name, target);
    refsOf(schemas[name], pending);
  }
  const sorted = Object.fromEntries(Object.entries(schemas).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { openapi: spec.openapi, info: { title: spec.info.title, version: spec.info.version, description: 'Reduced and changed from the published document by scripts/reduce-spec.mjs.', license: { name: spec.info.license.name } }, paths, components: { schemas: sorted } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = process.argv[2];
  if (source === undefined) {
    console.error('usage: reduce-spec.mjs <swagger-v3.v3.json>');
    process.exit(2);
  }
  const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'spec', 'jira.openapi.json');
  await writeFile(target, `${JSON.stringify(reduced(JSON.parse(await readFile(source, 'utf8'))), null, 2)}\n`);
  console.log('spec/jira.openapi.json written');
}
