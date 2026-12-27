// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Loads one preset package the way the server loads it (EXT-5): the configuration loader with the
 * OpenAPI adapter's resolver, over a generated configuration that binds the package to one
 * connection. The result is described by this package's own types, so the loader and the adapter
 * stay internal.
 */
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createOpenApiAdapter } from '@mandate/adapters';
import { loadConfigurationSources, resolvePreset } from '@mandate/config';
import type { CodeAdapter, CodeOperation, ConnectionSettings, ReadAdapter, RecordWriteAdapter } from '@mandate/connector-sdk';
import { presetConnectionYaml, type ContractBinding } from '../../testing/src/preset-contract.js';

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
  const resolved = await resolvePreset({ id: 'kit', package: name, version }, [dirname(presetDir)]);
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
  // The package is found by name in the directory that holds it, as in a preset directory.
  const result = await loadConfigurationSources([{ file: 'config.yaml', text }], { resolver: adapter.resolver, presetDirs: [dirname(presetDir)] });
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
