// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Loads one preset package the way the server loads it (EXT-5): the configuration loader with the
 * OpenAPI adapter's resolver, over a generated configuration that binds the package to one
 * connection. The result is described by this package's own types, so the loader and the adapter
 * stay internal.
 */
import { rmSync } from 'node:fs';
import { mkdtemp, readFile, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createOpenApiAdapter } from '@mandate/adapters';
import { loadConfigurationSources, resolvePreset } from '@mandate/config';
import type { CodeAdapter, CodeOperation, ConnectionSettings, ReadAdapter, RecordWriteAdapter } from '@mandate/connector-sdk';
import { presetConnectionYaml, type ContractBinding } from '../../testing/src/preset-contract.js';
import { profileOperationsOf, type ProfileOperation, type ProfilePaging } from '../../testing/src/tracker-profile.js';
// A line of its own, as in index.ts: the report is compared line by line (NFR-18).
import { type ProfileCursorPaging } from '../../testing/src/tracker-profile.js';

function pagingAndLimit(operation: ProfileOperation | undefined): { paging?: ProfilePaging; cursorPaging?: ProfileCursorPaging; maxItems?: number } {
  return {
    ...(operation?.paging === undefined ? {} : { paging: operation.paging }),
    ...(operation?.cursorPaging === undefined ? {} : { cursorPaging: operation.cursorPaging }),
    ...(operation?.maxItems === undefined ? {} : { maxItems: operation.maxItems }),
  };
}

export interface LoadPresetInput {
  /** The directory of the package: the one that holds its package.json. */
  readonly presetDir: string;
  /** The base URL of the connection, for example the URL of `startFakeUpstream()`. */
  readonly baseUrl: string;
  /** The ID of the connection; `kit` when not given. */
  readonly connectionId?: string;
  readonly operationPrefix?: string;
  /** More configuration YAML, appended to the generated document (roles, overrides). */
  readonly extraYaml?: string;
}

export interface KitIssue {
  readonly file: string;
  readonly path: string;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export interface KitOperation {
  readonly id: string;
  readonly risk: string;
  readonly title?: string;
  readonly description: string;
  /** The write manifest of the operation, as the server holds it. */
  readonly manifest?: Readonly<Record<string, unknown>>;
  /** The staged files the operation takes as arguments. */
  readonly files?: readonly Readonly<Record<string, unknown>>[];
  /** The JSON Schema of the operation's arguments. Always set by `loadPreset`; optional so that the type stays what 1.5.0 accepted. */
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  /** How a read pages, when it declares it (PRC-5). */
  readonly paging?: ProfilePaging;
  /** How a read pages when it declares a cursor; `paging` is then absent (PRC-5). */
  readonly cursorPaging?: ProfileCursorPaging;
  /** The most records one answer may hold (`response.max_items`); absent for a call that returns no records. */
  readonly maxItems?: number;
}

/** The adapter the server calls the upstream with. */
export type KitAdapter = ReadAdapter & RecordWriteAdapter & CodeAdapter;

export interface KitPreset {
  readonly package: string;
  readonly version: string;
  /** The content hash an installation pins (`integrity` of its `presets` entry). */
  readonly integrity?: string;
  /** The package runs code of its own (`mandate.code`). */
  readonly hasCode: boolean;
  /** The enabled operations, sorted by ID. */
  readonly operations: readonly KitOperation[];
  /** The IDs of the processes and reports the package carries. */
  readonly processes: readonly string[];
  readonly reports: readonly string[];
  /** The slots those processes and reports call through; here every slot is bound to the one connection. */
  readonly slots: readonly string[];
  readonly settings: ConnectionSettings;
  readonly adapter: KitAdapter;
  readonly connectionTest?: { readonly operation: string; readonly args: Readonly<Record<string, unknown>> };
  /** The binding of an operation, for `contractRead` and `contractWrite`. Throws for an unknown operation and for one bound to an MCP tool. */
  binding(operationId: string): ContractBinding;
  /** The module operation of a code-bound operation. */
  codeOperation(operationId: string): CodeOperation | undefined;
  /** Whether the arguments are valid input of the operation. */
  validate(operationId: string, args: unknown): boolean;
}

export type LoadPresetResult = { readonly ok: true; readonly preset: KitPreset } | { readonly ok: false; readonly issues: readonly KitIssue[] };

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const linked = new Map<string, string>();
let cleanupRegistered = false;

/**
 * A preset directory that holds the one package and nothing else. The loader finds a package by
 * its name among the directories it is given, so the package's own parent would also offer every
 * sibling of the same name (a copy, a second worktree). The directory is a link, kept until the
 * process ends: what was loaded from it may still be read.
 */
export async function presetDirectoryOf(packageDir: string): Promise<string> {
  const real = await realpath(packageDir);
  const known = linked.get(real);
  if (known !== undefined) return known;
  const root = await mkdtemp(join(tmpdir(), 'mandate-kit-'));
  // A junction on Windows, where a directory link needs no privilege; ignored elsewhere.
  await symlink(real, join(root, 'package'), 'junction');
  linked.set(real, root);
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once('exit', () => {
      for (const dir of linked.values()) rmSync(dir, { recursive: true, force: true });
    });
  }
  return root;
}

export async function loadPreset(input: LoadPresetInput): Promise<LoadPresetResult> {
  const presetDir = resolve(input.presetDir);
  let name: unknown;
  let version: unknown;
  try {
    const pkg: unknown = JSON.parse(await readFile(join(presetDir, 'package.json'), 'utf8'));
    if (typeof pkg === 'object' && pkg !== null) {
      name = 'name' in pkg ? pkg.name : undefined;
      version = 'version' in pkg ? pkg.version : undefined;
    }
  } catch {
    // Reported below.
  }
  if (typeof name !== 'string' || name === '' || typeof version !== 'string') {
    return { ok: false, issues: [{ file: `${basename(presetDir)}/package.json`, path: '', message: 'no readable package.json with a name and a version' }] };
  }

  const connectionId = input.connectionId ?? 'kit';
  const adapter = createOpenApiAdapter();
  // The slots of the processes and reports the package carries (EXT-4) are all bound to the one
  // connection, so they load against the package's own operations. A package that does not
  // resolve is reported by the load below.
  const presetDirs = [await presetDirectoryOf(presetDir)];
  // Only looked at here: the load below is what runs the package's code.
  const resolved = await resolvePreset({ id: 'kit', package: name, version }, presetDirs, undefined, { skipCode: true });
  const slots = resolved.ok ? resolved.preset.content.slots : [];
  const text = presetConnectionYaml({
    presetId: 'kit',
    package: name,
    version,
    connectionId,
    baseUrl: input.baseUrl,
    ...(input.operationPrefix === undefined ? {} : { operationPrefix: input.operationPrefix }),
    ...(slots.length === 0 ? {} : { bind: Object.fromEntries(slots.map((slot) => [slot, connectionId])) }),
    ...(input.extraYaml === undefined ? {} : { extra: input.extraYaml }),
  });
  const result = await loadConfigurationSources([{ file: 'config.yaml', text }], { resolver: adapter.resolver, presetDirs });
  if (!result.ok) {
    return {
      ok: false,
      issues: result.issues.map((issue) => ({
        file: issue.file,
        path: issue.path,
        message: issue.message,
        ...(issue.line === undefined ? {} : { line: issue.line }),
        ...(issue.column === undefined ? {} : { column: issue.column }),
      })),
    };
  }
  const configuration = result.configuration;
  const settings = configuration.connectionSettings.get(connectionId);
  // A configuration that loaded has settings for every connection it declares.
  if (settings === undefined) throw new Error(`the loaded configuration has no settings for connection ${connectionId}`);
  const loaded = configuration.loadedPresets.get('kit');
  const test = configuration.connectionTests.get(connectionId);

  const profile = new Map(profileOperationsOf(configuration, connectionId).map((operation) => [operation.id, operation]));

  const operations: KitOperation[] = configuration.policy.operations
    .filter((operation) => operation.connection === connectionId)
    .map((operation) => ({
      id: operation.id,
      risk: operation.risk,
      ...(operation.title === undefined ? {} : { title: operation.title }),
      description: operation.description,
      // The manifest and the file arguments are plain data; an author reads them as such.
      ...(operation.manifest === undefined ? {} : { manifest: operation.manifest as unknown as Readonly<Record<string, unknown>> }),
      ...(operation.files === undefined ? {} : { files: operation.files as unknown as readonly Readonly<Record<string, unknown>>[] }),
      inputSchema: operation.inputSchema,
      ...pagingAndLimit(profile.get(operation.id)),
    }))
    .sort((a, b) => byCodePoint(a.id, b.id));

  return {
    ok: true,
    preset: {
      package: name,
      version,
      ...(loaded?.integrity === undefined ? {} : { integrity: loaded.integrity }),
      hasCode: loaded?.code === true,
      operations,
      processes: [...configuration.processes.keys()].sort(byCodePoint),
      reports: [...configuration.reports.keys()].sort(byCodePoint),
      slots,
      settings,
      adapter,
      ...(test === undefined ? {} : { connectionTest: { operation: test.operation, args: test.args } }),
      binding(operationId) {
        const binding = configuration.bindings.get(operationId);
        if (binding === undefined) throw new Error(`no operation ${operationId}`);
        if (binding.kind === 'http') return { kind: 'http', mapping: binding.mapping };
        if (binding.kind === 'code') return { kind: 'code', name: binding.name, response: binding.response };
        throw new Error(`operation ${operationId} is bound to an MCP tool; it has no recorded HTTP exchange`);
      },
      codeOperation: (operationId) => configuration.codeOperations.get(operationId),
      validate: (operationId, args) => configuration.validators.get(operationId)?.(args).ok === true,
    },
  };
}

export type BoundContentResult =
  | { readonly ok: true; readonly bound: readonly { readonly slot: string; readonly package: string }[] }
  /** `usage`: the binding itself cannot be made (an unknown slot, a slot left out, no package there). */
  | { readonly ok: false; readonly usage: string }
  | { readonly ok: false; readonly issues: readonly KitIssue[] };

async function nameAndVersion(dir: string): Promise<{ name: string; version: string } | undefined> {
  try {
    const pkg: unknown = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    if (typeof pkg !== 'object' || pkg === null) return undefined;
    const name = 'name' in pkg ? pkg.name : undefined;
    const version = 'version' in pkg ? pkg.version : undefined;
    return typeof name === 'string' && name !== '' && typeof version === 'string' ? { name, version } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Loads a package of processes and reports with each of its slots bound to a preset (EXT-5), the
 * way an installation binds it (EXT-4): the configuration loader over a generated configuration
 * with one connection per slot. What it refuses is what the server would refuse: an operation the
 * preset lacks, arguments its schema does not take, a list from a read without declared paging, a
 * report source that is not a read. Every connection has an operation prefix of its own, so two
 * slots may bind presets that give their operations the same IDs.
 */
export async function loadBoundContent(input: { readonly packageDir: string; readonly with: ReadonlyMap<string, string> }): Promise<BoundContentResult> {
  const packageDir = resolve(input.packageDir);
  const content = await nameAndVersion(packageDir);
  if (content === undefined) return { ok: false, usage: `${packageDir} is not a package: no readable package.json with a name and a version` };
  const contentDirs = await presetDirectoryOf(packageDir);
  const resolved = await resolvePreset({ id: 'kit', package: content.name, version: content.version }, [contentDirs], undefined, { skipCode: true });
  if (!resolved.ok) return { ok: false, issues: resolved.issues };
  const slots = [...resolved.preset.content.slots].sort(byCodePoint);
  for (const slot of input.with.keys()) {
    if (!slots.includes(slot)) return { ok: false, usage: `${content.name} has no slot "${slot}"; its slots: ${slots.join(', ')}` };
  }
  for (const slot of slots) {
    if (!input.with.has(slot)) return { ok: false, usage: `slot "${slot}" is not bound: give --with ${slot}=<preset dir>` };
  }

  const presetDirs = [contentDirs];
  const presets: string[] = [];
  const connections: string[] = [];
  /** The ID an operation has on its generated connection → the ID the package names it by. */
  const named = new Map<string, string>();
  const bound: { slot: string; package: string }[] = [];
  for (const [index, slot] of slots.entries()) {
    // Checked above: every slot has a directory.
    const dir = resolve(input.with.get(slot) ?? '');
    const preset = await nameAndVersion(dir);
    if (preset === undefined) return { ok: false, usage: `${dir} is not a preset package: no readable package.json with a name and a version` };
    presetDirs.push(await presetDirectoryOf(dir));
    presets.push(`  - { id: with${String(index)}, package: '${preset.name}', version: '${preset.version}' }`);
    connections.push(
      `  - { id: ${slot}, adapter: openapi, base_url: 'https://kit.example.test', credential_ref: ${slot}-token, preset: with${String(index)}, operation_prefix: with${String(index)}, allow_private_network: true }`,
    );
    bound.push({ slot, package: preset.name });
    const own = await resolvePreset({ id: `with${String(index)}`, package: preset.name, version: preset.version }, [presetDirs.at(-1) ?? ''], undefined, { skipCode: true });
    if (own.ok) for (const { id } of own.preset.operations) named.set(`with${String(index)}.${id.slice(id.indexOf('.') + 1)}`, id);
  }
  // The prefix is this function's own device: a finding names the operation as the package does.
  const plain = (message: string): string => message.replace(/\bwith\d+\.[a-z0-9_.]+/g, (id) => named.get(id) ?? id);
  const text = [
    'version: 1',
    'presets:',
    ...presets,
    `  - { id: kit, package: '${content.name}', version: '${content.version}', bind: { ${slots.map((slot) => `${slot}: ${slot}`).join(', ')} } }`,
    'connections:',
    ...connections,
    '',
  ].join('\n');
  const result = await loadConfigurationSources([{ file: 'config.yaml', text }], { resolver: createOpenApiAdapter().resolver, presetDirs });
  const kitIssue = (issue: { file: string; path: string; message: string; line?: number; column?: number }): KitIssue => ({
    file: issue.file,
    path: issue.path,
    message: plain(issue.message),
    ...(issue.line === undefined ? {} : { line: issue.line }),
    ...(issue.column === undefined ? {} : { column: issue.column }),
  });
  if (result.ok) {
    // What an installation is only warned about (ADR 0085) the author is told as a finding: a
    // requirement that never holds, an argument that is not sent. Warnings about the generated
    // configuration are not the package's.
    const own = result.warnings.filter((warning) => warning.file !== 'config.yaml').map(kitIssue);
    return own.length === 0 ? { ok: true, bound } : { ok: false, issues: own };
  }
  // One call of an operation the preset lacks is refused twice by the loader, once without the
  // slot; the line that names the slot is the one an author can act on.
  const slotted = new Set(result.issues.filter((issue) => issue.message.includes('which slot "')).map((issue) => `${issue.file} ${issue.path}`));
  return {
    ok: false,
    issues: result.issues
      .filter((issue) => !(issue.message === 'names an operation that is not defined' && slotted.has(`${issue.file} ${issue.path}`)))
      .map(kitIssue),
  };
}
