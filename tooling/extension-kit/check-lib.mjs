// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Preset check (NFR-19, ADR 0077): the mechanical rules of docs/conventions/presets.md and the
// steps that accept a preset. Pure functions plus `runCheck`, which takes its command runner.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';

const LOCKFILE = 'pnpm-lock.yaml';
const CONTRACT_TEST = 'test/contract.unit.test.ts';
const SCRIPTS = ['typecheck', 'lint', 'test'];
/** Keywords whose value is a list of schemas, a map of schemas, or one schema. */
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];
const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions'];
const SCHEMA_SINGLES = ['not', 'if', 'then', 'else', 'additionalProperties'];

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * `<dir> [--base <ref>]`; the base defaults to `main`.
 * @param {readonly string[]} argv
 * @returns {{ dir: string, base: string } | undefined}
 */
export function parseArgs(argv) {
  const [dir, ...rest] = argv;
  if (dir === undefined || dir === '' || dir.startsWith('--')) return undefined;
  if (rest.length === 0) return { dir, base: 'main' };
  const [flag, base] = rest;
  if (rest.length !== 2 || flag !== '--base' || base === undefined || base === '') return undefined;
  return { dir, base };
}

/**
 * The repository-relative POSIX path of a directory below the repository root.
 * @param {string} dir @param {string} root @returns {string}
 */
export function normalizeDir(dir, root) {
  const rel = relative(resolve(root), isAbsolute(dir) ? resolve(dir) : resolve(root, dir));
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('outside the repository');
  return rel.split(sep).join('/');
}

/**
 * Paths of `git status --porcelain=v1 -z`. A rename or copy entry is followed by its source path.
 * @param {string} text @returns {string[]}
 */
export function parsePorcelainZ(text) {
  const entries = text.split('\0').filter((e) => e !== '');
  /** @type {string[]} */
  const paths = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] ?? '';
    paths.push(entry.slice(3));
    if (/^[RC]/.test(entry) || /^.[RC]/.test(entry)) {
      i += 1;
      const source = entries[i];
      if (source !== undefined) paths.push(source);
    }
  }
  return paths;
}

/**
 * The changed paths that are neither the lockfile nor inside the preset directory (PSET-11).
 * @param {readonly string[]} changed @param {string} presetDir @returns {string[]}
 */
export function scopeViolations(changed, presetDir) {
  const inside = `${presetDir}/`;
  return [...new Set(changed.filter((p) => p !== LOCKFILE && !p.startsWith(inside)))].sort();
}

/**
 * What a preset's package.json lacks (PSET-1).
 * @param {unknown} pkg @returns {string[]}
 */
export function packageFindings(pkg) {
  if (!isObject(pkg)) return ['package.json: must be an object (PSET-1)'];
  /** @type {string[]} */
  const out = [];
  if (typeof pkg.name !== 'string' || pkg.name === '') out.push('package.json: "name" is missing (PSET-1)');
  if (pkg.private !== true) out.push('package.json: "private" must be true (PSET-1)');
  const sdk = isObject(pkg.mandate) ? pkg.mandate.sdk : undefined;
  if (typeof sdk !== 'string' || sdk.trim() === '') out.push('package.json: "mandate.sdk" must be a semver range (PSET-1)');
  const scripts = isObject(pkg.scripts) ? pkg.scripts : {};
  for (const name of SCRIPTS) {
    if (typeof scripts[name] !== 'string') out.push(`package.json: script "${name}" is missing (PSET-1)`);
  }
  return out;
}

/** @param {Record<string, unknown>} node */
const describesObject = (node) =>
  node.type === 'object' || (Array.isArray(node.type) && node.type.includes('object')) || isObject(node.properties);

/** @param {Record<string, unknown>} node */
const describesArray = (node) =>
  node.type === 'array' || (Array.isArray(node.type) && node.type.includes('array')) || node.items !== undefined || node.prefixItems !== undefined;

/** An array is bounded by `maxItems`, or by unique items drawn from an enum. @param {Record<string, unknown>} node */
const boundedArray = (node) =>
  node.maxItems !== undefined || (node.uniqueItems === true && isObject(node.items) && node.items.enum !== undefined);

/**
 * Reports every object schema below `node` that is left open and every array with no bound, wherever a schema can sit.
 * @param {unknown} node @param {string} pointer @param {string} op @param {string[]} out
 */
function walkSchema(node, pointer, op, out) {
  if (!isObject(node)) return;
  const keys = Object.keys(node);
  if (keys.length === 1 && keys[0] === '$param') return;
  if (describesObject(node) && node.additionalProperties !== false) {
    out.push(`${op}: ${pointer} must set additionalProperties: false (PSET-4)`);
  }
  if (describesArray(node) && !boundedArray(node)) {
    out.push(`${op}: ${pointer} must set maxItems, or uniqueItems over an enum (PSET-4)`);
  }
  for (const key of SCHEMA_MAPS) {
    const map = node[key];
    if (isObject(map)) for (const [name, child] of Object.entries(map)) walkSchema(child, `${pointer}/${key}/${name}`, op, out);
  }
  for (const key of SCHEMA_SINGLES) walkSchema(node[key], `${pointer}/${key}`, op, out);
  for (const key of SCHEMA_LISTS) {
    const list = node[key];
    if (Array.isArray(list)) list.forEach((child, n) => walkSchema(child, `${pointer}/${key}/${n}`, op, out));
  }
  if (Array.isArray(node.items)) node.items.forEach((child, n) => walkSchema(child, `${pointer}/items/${n}`, op, out));
  else walkSchema(node.items, `${pointer}/items`, op, out);
}

/**
 * Objects in the operations' input schemas that are left open (PSET-4).
 * @param {unknown} preset @returns {string[]}
 */
export function schemaFindings(preset) {
  if (!isObject(preset) || !Array.isArray(preset.operations)) return ['preset.yaml: "operations" must be a list (PSET-4)'];
  /** @type {string[]} */
  const out = [];
  preset.operations.forEach((operation, i) => {
    const op = isObject(operation) && typeof operation.id === 'string' ? operation.id : `operations[${i}]`;
    const schema = isObject(operation) ? operation.input_schema : undefined;
    if (!isObject(schema)) {
      out.push(`${op}: input_schema is missing (PSET-4)`);
      return;
    }
    if (schema.type !== 'object') out.push(`${op}: input_schema must be an object schema (PSET-4)`);
    walkSchema(schema, 'input_schema', op, out);
  });
  return out;
}

/**
 * A configuration that binds the package to one connection, for `mandate validate`.
 * @param {{ name: string, version: string }} pkg @returns {string}
 */
export function validationConfig(pkg) {
  return [
    'version: 1',
    'presets:',
    `  - { id: kit, package: '${pkg.name}', version: '${pkg.version}' }`,
    'connections:',
    '  - id: kit',
    '    adapter: openapi',
    '    base_url: https://kit.example.test',
    '    credential_ref: kit-token',
    '    preset: kit',
    '',
  ].join('\n');
}

/**
 * @typedef {(cmd: string, args: string[]) => { status: number, stdout: string }} Exec
 */

/**
 * Checks one preset package. 0: accepted; 1: a finding or a failed step; 2: nothing could be checked.
 * @param {{ root: string, dir: string, base: string, exec: Exec, out: (line: string) => void }} opts
 * @returns {0 | 1 | 2}
 */
export function runCheck({ root, dir, base, exec, out }) {
  const abs = join(root, dir);
  /** @type {unknown} */
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(abs, 'package.json'), 'utf8'));
  } catch {
    out(`${dir} is not a preset package: no readable package.json`);
    return 2;
  }
  if (!existsSync(join(root, 'apps/api/dist/cli.js'))) {
    out('run "pnpm build" first');
    return 2;
  }
  const baseCommit = exec('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
  if (baseCommit.status !== 0) {
    out(`unknown base ref: ${base}`);
    return 2;
  }
  // A failed comparison must never read as "nothing changed" (no merge base, a shallow clone).
  // Renames are listed as a deletion and an addition, so a file moved into the package still counts
  // where it was; untracked files are listed whatever the user's git configuration says.
  const diff = exec('git', ['diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`]);
  const status = exec('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (diff.status !== 0 || status.status !== 0) {
    out(`cannot compare with base ${base}: git failed`);
    return 2;
  }
  if (baseCommit.stdout.trim() === exec('git', ['rev-parse', 'HEAD']).stdout.trim()) {
    out(`note: base ${base} is HEAD; only uncommitted changes are checked for scope (PSET-11)`);
  }
  out('note: files ignored by git are not checked for scope (PSET-11)');

  let failed = false;
  /** @param {string} step @param {readonly string[]} findings @param {string} [suffix] */
  const report = (step, findings, suffix = '') => {
    if (findings.length === 0) return out(`ok ${step}`);
    failed = true;
    for (const finding of findings) out(`FAIL ${step}: ${finding}${suffix}`);
  };

  report('package', packageFindings(pkg));

  const mandate = isObject(pkg) && isObject(pkg.mandate) ? pkg.mandate : {};
  const presetFile = typeof mandate.preset === 'string' ? mandate.preset : 'preset.yaml';
  /** @type {string[]} */
  let schemas;
  try {
    schemas = schemaFindings(parse(readFileSync(join(abs, presetFile), 'utf8')));
  } catch {
    schemas = [`${presetFile}: cannot be read as YAML (PSET-4)`];
  }
  report('schemas', schemas);

  // The test step passes with no test file at all, so the contract test's presence is checked here.
  report('contract', existsSync(join(abs, CONTRACT_TEST)) ? [] : [`${dir}/${CONTRACT_TEST} is missing (PSET-9)`]);

  const changed = [...diff.stdout.split('\0').filter((p) => p !== ''), ...parsePorcelainZ(status.stdout)];
  report('scope', scopeViolations(changed, dir), ' (PSET-11)');

  if (failed || !isObject(pkg) || typeof pkg.name !== 'string') {
    out('preset check: FAIL');
    return 1;
  }

  for (const step of SCRIPTS) {
    // By directory: `--filter <name>` exits 0 without running anything when no workspace package matches.
    if (exec('pnpm', ['--dir', abs, 'run', step]).status === 0) out(`ok ${step}`);
    else {
      failed = true;
      out(`FAIL ${step}`);
    }
  }

  // Always the generated binding: a configuration supplied by the package could bind nothing and pass.
  const temporary = mkdtempSync(join(tmpdir(), 'preset-check-'));
  try {
    writeFileSync(join(temporary, 'config.yaml'), validationConfig({ name: pkg.name, version: String(pkg.version ?? '0.0.0') }));
    if (exec('pnpm', ['mandate', 'validate', temporary, '--preset-dir', dirname(abs)]).status === 0) out('ok validate');
    else {
      failed = true;
      out('FAIL validate');
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }

  out(failed ? 'preset check: FAIL' : 'preset check: PASS');
  return failed ? 1 : 0;
}
