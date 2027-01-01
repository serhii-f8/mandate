// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// The operation profile for tracker presets (ADR 0078): the document, and what each tracker
// preset's README says about it, compared with the preset's own operations.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROFILE = 'docs/conventions/tracker-profile.md';
const read = (path: string): string => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '');

const OPERATIONS = ['issues.search', 'issues.get_many', 'issues.update_fields', 'issues.set_labels', 'issues.comment', 'issues.milestones', 'issues.close_milestone'] as const;

/** The cells of the table rows of `text` whose first cell is a code span, keyed by that span. */
function rows(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    const id = /^`([^`]+)`$/.exec(cells[0] ?? '')?.[1];
    if (id !== undefined) out.set(id, cells.slice(1));
  }
  return out;
}

const codeSpans = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');

/**
 * The arguments an Operations cell names. `cursor`, the alternative to `page`, is written without a
 * code span: the contract tests of the presets that page by number read the spans as what they take.
 */
const argumentsOf = (cell: string): string[] => [...codeSpans(cell), ...(cell.includes('(or cursor)') ? ['cursor'] : [])];

/** The text of the section of `text` under the heading `## <title>`, up to the next `## `. */
function section(text: string, title: string): string {
  const start = text.indexOf(`\n## ${title}\n`);
  if (start < 0) return '';
  const rest = text.slice(start + title.length + 5);
  const end = rest.indexOf('\n## ');
  return end < 0 ? rest : rest.slice(0, end);
}

interface Operation {
  id: string;
  risk: string;
  input_schema: { properties?: Record<string, unknown> };
}

function operationsOf(preset: string): Operation[] {
  return (parse(read(`presets/${preset}/preset.yaml`)) as { operations: Operation[] }).operations;
}

describe('NFR-19 tracker profile', () => {
  const profile = rows(section(read(PROFILE), 'Operations'));
  const presets = codeSpans(section(read(PROFILE), 'Tracker presets'));

  it('NFR-19 the profile names its seven operations with risk and arguments', () => {
    expect([...profile.keys()]).toEqual([...OPERATIONS]);
    for (const [id, cells] of profile) {
      expect(cells[0], id).toMatch(/^(read|write|write_opaque)$/);
      expect(codeSpans(cells[1] ?? '').length, id).toBeGreaterThan(0);
    }
  });

  it('PSET-14 the profile names cursor as the alternative to page on the two lists that page by argument', () => {
    for (const id of OPERATIONS) {
      const taken = argumentsOf(profile.get(id)?.[1] ?? '');
      expect(taken.includes('cursor'), id).toBe(id === 'issues.search' || id === 'issues.milestones');
      if (taken.includes('cursor')) expect(taken, id).toContain('page');
    }
  });

  it('NFR-19 the profile says what conforms means, with and without a list, and defines its argument values', () => {
    const text = read(PROFILE);
    expect(text).toContain('`conforms, without: <names>`');
    for (const name of ['`milestone`', '`body`', '`url`']) expect(section(text, 'Rules'), name).toContain(name);
    expect(read('docs/conventions/presets.md')).toMatch(/PSET-10[\s\S]*compares the scope/);
  });

  // A binding's `operation_prefix` replaces the first segment of every operation ID (CONN-8), so
  // two operations that differ only in that segment become one ID and the preset no longer loads.
  it('CONN-8 the profile and every listed preset stay loadable under an operation prefix: no two operations share what follows the first segment', () => {
    const rest = (id: string): string => id.slice(id.indexOf('.') + 1);
    expect(new Set(OPERATIONS.map(rest)).size).toBe(OPERATIONS.length);
    expect(new Set(OPERATIONS.map((id) => id.slice(0, id.indexOf('.'))))).toEqual(new Set(['issues']));
    for (const preset of presets) {
      const ids = operationsOf(preset).map((op) => op.id);
      expect(new Set(ids.map(rest)).size, preset).toBe(ids.length);
    }
  });

  it('SEC-3 a sandbox token script never puts a secret value on a command line', () => {
    for (const sandbox of ['gitlab', 'openproject']) {
      const script = read(`deploy/sandbox/${sandbox}/token.sh`);
      expect(script.length, sandbox).toBeGreaterThan(0);
      // `-e NAME=value` shows the value in the process list of the host; `-e NAME` passes it by name.
      expect(script, sandbox).not.toMatch(/-e\s+[A-Z_]+=/);
    }
  });

  it('NFR-19 the profile allows more operations and fields but not more arguments, as conforms is defined', () => {
    expect(section(read(PROFILE), 'Rules')).toContain('more operations and fields');
    expect(section(read(PROFILE), 'Rules')).not.toContain('operations, arguments and fields');
  });

  it('CONN-8 no README of a listed preset shows a prefixed ID that keeps the first segment', () => {
    for (const preset of presets) expect(read(`presets/${preset}/README.md`), preset).not.toMatch(/\b[a-z]+\.issues\.[a-z_]+/);
  });

  it('NFR-19 the profile lists the tracker presets, and each is a shipped preset', () => {
    expect(presets).toContain('gitea-issues');
    for (const preset of presets) expect(existsSync(join(root, 'presets', preset, 'preset.yaml')), preset).toBe(true);
  });

  it('NFR-19 the README of every listed preset says, for each profile operation, conforms, differs or not offered', () => {
    for (const preset of presets) {
      const table = rows(section(read(`presets/${preset}/README.md`), 'Tracker profile'));
      expect([...table.keys()], preset).toEqual([...OPERATIONS]);
      for (const [id, cells] of table) expect(cells[0], `${preset} ${id}`).toMatch(/^(conforms(, without: .+)?|differs: .+|not offered)$/);
    }
  });

  it('PSET-14 a README that says conforms belongs to a preset whose contract test calls the profile suite', () => {
    for (const preset of presets) {
      const table = rows(section(read(`presets/${preset}/README.md`), 'Tracker profile'));
      if (![...table.values()].some((cells) => (cells[0] ?? '').startsWith('conforms'))) continue;
      const test = read(`presets/${preset}/test/contract.unit.test.ts`);
      // Called, not only imported, and over the operations of the loaded preset.
      expect(test, preset).toMatch(/^\s+trackerProfileContract\(/m);
      expect(test, preset).toMatch(/\bprofileOperationsOf\(/);
    }
  });

  it('NFR-19 a row that says conforms or not offered agrees with preset.yaml', () => {
    for (const preset of presets) {
      const operations = new Map(operationsOf(preset).map((op) => [op.id, op]));
      for (const [id, cells] of rows(section(read(`presets/${preset}/README.md`), 'Tracker profile'))) {
        const operation = operations.get(id);
        if (cells[0] === 'not offered') expect(operation, `${preset} ${id}`).toBeUndefined();
        const status = cells[0] ?? '';
        if (!status.startsWith('conforms')) continue;
        expect(operation, `${preset} ${id}`).toBeDefined();
        expect(operation?.risk, `${preset} ${id}`).toBe(profile.get(id)?.[0]);
        const allowed = new Set([...argumentsOf(profile.get(id)?.[1] ?? ''), 'scope']);
        const taken = Object.keys(operation?.input_schema.properties ?? {});
        for (const argument of taken) expect(allowed.has(argument), `${preset} ${id} argument ${argument}`).toBe(true);
        // What a row says it is without is a profile name, and the operation does not take it.
        const known = new Set([...codeSpans(profile.get(id)?.[1] ?? ''), ...codeSpans(profile.get(id)?.[2] ?? ''), ...codeSpans(profile.get('issues.search')?.[2] ?? '')]);
        for (const name of codeSpans(status.slice('conforms'.length))) {
          expect(known.has(name), `${preset} ${id} without ${name}`).toBe(true);
          const fields = (operation?.input_schema.properties?.fields as { items?: { enum?: unknown } } | undefined)?.items?.enum;
          const offered = taken.includes(name) || (Array.isArray(fields) && fields.includes(name));
          expect(offered, `${preset} ${id} offers ${name}`).toBe(false);
        }
      }
    }
  });
});
