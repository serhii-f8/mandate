// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `mandate-kit check` (EXT-5): accepts a preset package in a repository of its own, or names what
 * refuses it. The mechanical rules are the ones of the repository's `pnpm preset:check`, without
 * the rule about the repository's git history: outside it, the rule is that the package ships
 * everything its manifest names.
 */
import { readFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { bindPackagedContent, packageIntegrity, pathToString, resolvePreset } from '@mandate/config';
import { parse } from 'yaml';
import { schemaFindings } from '../../../tooling/extension-kit/check-lib.mjs';
import { loadPreset, presetDirectoryOf } from './load-preset.js';

export interface CheckDeps {
  readonly out: (line: string) => void;
  /** Runs a script of the package in its directory and answers its exit status. */
  readonly run: (script: string) => number | Promise<number>;
}

const SCRIPTS = ['typecheck', 'lint', 'test'] as const;
const CONTRACT_TEST = 'test/contract.unit.test.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const posix = (path: string): string => normalize(path).split(sep).join('/').replace(/^\.\//, '');

/** What the package.json of an extension lacks. A `test` script is required; `typecheck` and `lint` run when present. */
export function packageFindings(pkg: unknown): string[] {
  if (!isRecord(pkg)) return ['package.json: must be an object (PSET-1)'];
  const out: string[] = [];
  if (typeof pkg.name !== 'string' || pkg.name === '') out.push('package.json: "name" is missing (PSET-1)');
  if (typeof pkg.version !== 'string' || pkg.version === '') out.push('package.json: "version" is missing (PSET-1)');
  const sdk = isRecord(pkg.mandate) ? pkg.mandate.sdk : undefined;
  if (typeof sdk !== 'string' || sdk.trim() === '') out.push('package.json: "mandate.sdk" must be a semver range (PSET-1)');
  if (!isRecord(pkg.scripts) || typeof pkg.scripts.test !== 'string') out.push('package.json: script "test" is missing (PSET-1)');
  return out;
}

/** The files the manifest and the preset name that `files` does not ship. Without `files` everything ships. */
export function unshippedFiles(pkg: Record<string, unknown>, named: readonly string[]): string[] {
  if (!Array.isArray(pkg.files)) return [];
  const shipped = pkg.files.filter((f): f is string => typeof f === 'string').map((f) => posix(f).replace(/\/+$/, ''));
  return named
    .map(posix)
    .filter((path) => !shipped.some((entry) => path === entry || path.startsWith(`${entry}/`)))
    .map((path) => `package.json "files" does not ship ${path}`);
}

/** 0: accepted; 1: a finding or a failed step; 2: nothing could be checked. */
export async function checkPackage(dir: string, deps: CheckDeps): Promise<0 | 1 | 2> {
  const { out } = deps;
  let packageJson: string;
  let pkg: unknown;
  try {
    packageJson = await readFile(join(dir, 'package.json'), 'utf8');
    pkg = JSON.parse(packageJson);
  } catch {
    out(`${dir} is not a preset package: no readable package.json`);
    return 2;
  }
  // An object, so that the steps below see what `report` recorded.
  const state = { failed: false };
  const report = (step: string, findings: readonly string[]): void => {
    if (findings.length === 0) {
      out(`ok ${step}`);
      return;
    }
    state.failed = true;
    for (const finding of findings) out(`FAIL ${step}: ${finding}`);
  };


  const mandate = isRecord(pkg) && isRecord(pkg.mandate) ? pkg.mandate : {};
  const text = (key: string): string | undefined => (typeof mandate[key] === 'string' ? mandate[key] : undefined);
  const carriesContent = text('processes') !== undefined || text('reports') !== undefined;
  const presetFile = text('preset') ?? 'preset.yaml';
  let preset: unknown;
  let presetRead = true;
  try {
    preset = parse(await readFile(join(dir, presetFile), 'utf8'));
  } catch {
    presetRead = false;
  }
  // A package of processes or reports only has no preset file (EXT-4).
  const contentOnly = !presetRead && carriesContent && text('preset') === undefined;
  report('package', [
    ...packageFindings(pkg),
    ...(contentOnly && text('code') !== undefined ? ['package.json: mandate.code is set but the package has no preset file, so nothing loads the code (EXT-4)'] : []),
  ]);
  if (contentOnly) out('ok schemas');
  else report('schemas', presetRead ? schemaFindings(preset) : [`${presetFile}: cannot be read as YAML (PSET-4)`]);

  // The test step passes with no test file at all, so the contract test's presence is checked here.
  let contract = contentOnly;
  if (!contract) {
    try {
      await readFile(join(dir, CONTRACT_TEST), 'utf8');
      contract = true;
    } catch {
      contract = false;
    }
  }
  report('contract', contract ? [] : [`${CONTRACT_TEST} is missing (PSET-9)`]);

  const spec = isRecord(preset) && typeof preset.spec === 'string' ? preset.spec : undefined;
  const named = [...(contentOnly ? [] : [presetFile]), ...(spec === undefined ? [] : [spec]), ...['processes', 'reports'].flatMap((key) => text(key) ?? []),
    // The whole directory of the code: a pin must cover every file the module can import from it (EXT-2).
    ...(text('code') === undefined ? [] : [posix(text('code') ?? '').split('/').slice(0, -1).join('/')]),
  ];
  report('files', isRecord(pkg) ? unshippedFiles(pkg, named) : []);

  // A content-only package binds to no connection: its files are read and checked when an installation binds its slots.
  let hasCode = text('code') !== undefined;
  let content: { processes: readonly string[]; reports: readonly string[]; slots: readonly string[] } | undefined;
  const located = (issue: { file: string; path: string; message: string }): string => `${issue.file}${issue.path === '' ? '' : ` ${issue.path}`}: ${issue.message}`;
  if (contentOnly) {
    // No operations of its own to bind: the files are read and checked for their form, with every
    // slot standing for a connection. What an operation accepts is checked where the package is installed.
    const name = isRecord(pkg) && typeof pkg.name === 'string' ? pkg.name : '';
    const version = isRecord(pkg) && typeof pkg.version === 'string' ? pkg.version : '';
    const resolved = await resolvePreset({ id: 'kit', package: name, version }, [await presetDirectoryOf(dir)], undefined, { skipCode: true });
    const issues = resolved.ok ? [] : resolved.issues.map(located);
    if (resolved.ok) {
      bindPackagedContent({
        files: resolved.preset.content.files,
        operationOf: (slot, operation) => ({ id: operation, connection: slot }),
        at: (source, path, message) => issues.push(located({ file: source.file, path: pathToString(path), message })),
      });
      content = resolved.preset.content;
    }
    report('load', issues);
  } else {
    const loaded = await loadPreset({ presetDir: dir, baseUrl: 'https://kit.example.test' });
    report('load', loaded.ok ? [] : loaded.issues.map(located));
    if (loaded.ok) {
      hasCode = loaded.preset.hasCode;
      if (carriesContent) content = loaded.preset;
    }
  }

  if (state.failed) {
    out('preset check: FAIL');
    return 1;
  }

  if (content !== undefined) {
    const list = (label: string, ids: readonly string[]): string[] => (ids.length === 0 ? [] : [`${label} ${ids.join(', ')}`]);
    out(`content: ${[...list('processes', content.processes), ...list('reports', content.reports), ...list('slots to bind:', content.slots)].join('; ')}`);
  }
  const integrity = await packageIntegrity(dir, packageJson);
  out(integrity.ok ? `integrity: ${integrity.integrity}` : `integrity: cannot be computed (${integrity.message})`);
  out(hasCode ? 'code: yes (installing this package installs code that runs in the server)' : 'code: no (declarative)');

  const scripts = isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts : {};
  for (const script of SCRIPTS) {
    if (typeof scripts[script] !== 'string') continue;
    if ((await deps.run(script)) === 0) out(`ok ${script}`);
    else {
      state.failed = true;
      out(`FAIL ${script}`);
    }
  }
  out(state.failed ? 'preset check: FAIL' : 'preset check: PASS');
  return state.failed ? 1 : 0;
}
