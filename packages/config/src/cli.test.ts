// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCli } from './cli.js';

const VALID_DIR = fileURLToPath(new URL('../test/fixtures/valid', import.meta.url));
const DERIVED_DIR = fileURLToPath(new URL('../test/fixtures/derived', import.meta.url));
const WITH_PRESET_DIR = fileURLToPath(new URL('../test/fixtures/with-preset', import.meta.url));
const PRESET_DIR = fileURLToPath(new URL('../test/fixtures/preset-dir', import.meta.url));

const SPEC_SKIPPED = 'Spec checks skipped: run "mandate validate" in the api for the full check';
const PRESET_SKIPPED = 'Preset checks skipped: set MANDATE_PRESET_DIRS or pass --preset-dir for the full check';

async function run(argv: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runCli(argv, (line) => lines.push(line), env);
  return { code, lines };
}

describe('CFG-3 validate command', () => {
  it('exits 0 with a summary for a valid directory', async () => {
    expect(await run(['validate', VALID_DIR])).toEqual({ code: 0, lines: ['Configuration valid: 1 connections, 2 operations, 2 roles'] });
  });

  it('says when spec checks were skipped', async () => {
    expect(await run(['validate', DERIVED_DIR])).toEqual({
      code: 0,
      // MCP-12: the fixture configures no title.
      lines: [
        'warning: config.yaml:8:5 operations[0].id: operation_without_title: no title is configured; "Shop list items" is served',
        'warning: config.yaml:13:5 operations[1].id: operation_without_title: no title is configured; "Shop get item" is served',
        'Configuration valid: 1 connections, 2 operations, 0 roles',
        'Spec checks skipped: run "mandate validate" in the api for the full check',
      ],
    });
  });

  it('loads presets from --preset-dir, repeatable', async () => {
    expect(await run(['validate', WITH_PRESET_DIR, '--preset-dir', '/nonexistent/presets', '--preset-dir', PRESET_DIR])).toEqual({
      code: 0,
      lines: ['Configuration valid: 1 connections, 2 operations, 2 roles', SPEC_SKIPPED],
    });
  });

  it('loads presets from MANDATE_PRESET_DIRS (colon-separated)', async () => {
    expect(await run(['validate', WITH_PRESET_DIR], { MANDATE_PRESET_DIRS: `/nonexistent/presets:${PRESET_DIR}` })).toEqual({
      code: 0,
      lines: ['Configuration valid: 1 connections, 2 operations, 2 roles', SPEC_SKIPPED],
    });
  });

  it('skips preset checks without preset directories and says the configuration is not fully checked', async () => {
    expect(await run(['validate', WITH_PRESET_DIR])).toEqual({
      code: 0,
      lines: ['Configuration valid: 1 connections, 0 operations, 2 roles', PRESET_SKIPPED],
    });
  });

  it('exits 1 with one located line per issue for an invalid directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mandate-cli-'));
    try {
      await cp(VALID_DIR, dir, { recursive: true });
      await writeFile(join(dir, 'roles.yaml'), 'version: 1\nroles:\n  - id: content_manager\n    grants:\n      - operation: catalog.nope\n');
      const { code, lines } = await run(['validate', dir]);
      expect(code).toBe(1);
      expect(lines).toContain('roles.yaml:5:9 roles[0].grants[0].operation: names an operation that is not defined');
      expect(lines.at(-1)).toMatch(/^Configuration invalid: \d+ issues?$/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it.each([[[]], [['validate']], [['explain', 'x']], [['validate', 'x', '--preset-dir']], [['validate', 'x', '--other', 'y']]])('exits 2 with usage for %j', async (argv) => {
    const { code, lines } = await run(argv);
    expect(code).toBe(2);
    expect(lines[0]).toMatch(/^usage: mandate-config validate <dir>/);
  });
});

const WARNING_YAML = `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: issues.search
    connection: tracker
    risk: read
    description: Search issues.
    upstream: { method: GET, path: /issues, query: { page: { arg: page } } }
    input_schema: { type: object, properties: { page: { type: integer } } }
    paging: { page_arg: page, page_size_arg: page }
    title: Search issues
`;
const WARNING_LINE = 'warning: config.yaml:11:31 operations[0].paging.page_size_arg: names the same argument as page_arg: a read of this operation cannot be paged';

describe('CFG-3 ADR 0085 validate and warnings', () => {
  const withWarning = async <T>(body: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(join(tmpdir(), 'mandate-cli-warn-'));
    try {
      await writeFile(join(dir, 'config.yaml'), WARNING_YAML);
      return await body(dir);
    } finally {
      await rm(dir, { recursive: true });
    }
  };

  it('CFG-3 validate prints a warning and still exits 0', async () => {
    const { code, lines } = await withWarning((dir) => run(['validate', dir]));
    expect(lines[0]).toBe(WARNING_LINE);
    expect(lines[1]).toMatch(/^Configuration valid: /);
    expect(code).toBe(0);
  });

  it('CFG-3 validate --strict exits 1 when there is a warning', async () => {
    const { code, lines } = await withWarning((dir) => run(['validate', dir, '--strict']));
    expect(lines).toEqual([WARNING_LINE, 'Configuration has 1 warning (--strict)']);
    expect(code).toBe(1);
  });

  it('CFG-3 validate --strict exits 0 when there is none', async () => {
    const { code } = await run(['validate', VALID_DIR, '--strict']);
    expect(code).toBe(0);
  });
});
