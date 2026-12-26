// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** The extension kit for AI coding agents (NFR-19, ADR 0077): standards, check command, skills. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  normalizeDir,
  packageFindings,
  parseArgs,
  parsePorcelainZ,
  runCheck,
  schemaFindings,
  scopeViolations,
  validationConfig,
} from '../extension-kit/check-lib.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

describe('NFR-19 preset standards', () => {
  const md = read('docs/conventions/presets.md');
  const ids = [...md.matchAll(/^### (PSET-\d+) /gm)].map((m) => m[1]);

  it('NFR-19 the standards carry rules PSET-1 to PSET-13, each once and in order', () => {
    expect(ids).toEqual(Array.from({ length: 13 }, (_, i) => `PSET-${i + 1}`));
  });

  it('NFR-19 every relative link of the standards resolves', () => {
    for (const match of md.matchAll(/\]\((?!https?:)([^)#]+)/g)) {
      const target = match[1] ?? '';
      expect(existsSync(join(root, 'docs/conventions', target)), target).toBe(true);
    }
  });

  it('NFR-19 the specification states the requirement and the index lists ADR 0077', () => {
    expect(read('docs/SPEC.md')).toMatch(/^- \*\*NFR-19\*\* /m);
    expect(read('docs/decisions/README.md')).toContain('0077-extension-kit-for-ai-coding-agents.md');
  });
});

describe('NFR-19 preset check', () => {
  it('NFR-19 parseArgs takes a directory and an optional base', () => {
    expect(parseArgs(['presets/x'])).toEqual({ dir: 'presets/x', base: 'main' });
    expect(parseArgs(['presets/x', '--base', 'HEAD~1'])).toEqual({ dir: 'presets/x', base: 'HEAD~1' });
    for (const bad of [[], ['--base', 'main'], ['presets/x', '--base'], ['presets/x', '--other', 'y']]) expect(parseArgs(bad)).toBeUndefined();
  });

  it('NFR-19 normalizeDir accepts ./, a trailing slash and an absolute path inside the repository', () => {
    for (const d of ['presets/x', './presets/x/', '/repo/presets/x']) expect(normalizeDir(d, '/repo')).toBe('presets/x');
    for (const d of ['..', '/elsewhere/x', 'presets/../../x', '.']) expect(() => normalizeDir(d, '/repo')).toThrow('outside the repository');
  });

  it('NFR-19 parsePorcelainZ returns both paths of a rename', () => {
    expect(parsePorcelainZ('?? presets/x/a.yaml\0R  packages/core/new.ts\0packages/core/old.ts\0 D docs/gone.md\0')).toEqual([
      'presets/x/a.yaml',
      'packages/core/new.ts',
      'packages/core/old.ts',
      'docs/gone.md',
    ]);
    expect(parsePorcelainZ('')).toEqual([]);
  });

  it('NFR-19 PSET-11 scopeViolations allows the package and the lockfile only', () => {
    expect(scopeViolations(['presets/x/preset.yaml', 'pnpm-lock.yaml'], 'presets/x')).toEqual([]);
    expect(scopeViolations(['presets/x-extra/a', 'presets/x', 'packages/core/src/a.ts', 'packages/core/src/a.ts'], 'presets/x')).toEqual([
      'packages/core/src/a.ts',
      'presets/x',
      'presets/x-extra/a',
    ]);
  });

  it('NFR-19 PSET-1 packageFindings names what is missing', () => {
    const ok = { name: '@mandate/x', private: true, mandate: { sdk: '^1.0.0' }, scripts: { typecheck: 't', lint: 'l', test: 'v' } };
    expect(packageFindings(ok)).toEqual([]);
    expect(packageFindings({ ...ok, private: false, mandate: {}, scripts: { test: 'v' } })).toEqual([
      'package.json: "private" must be true (PSET-1)',
      'package.json: "mandate.sdk" must be a semver range (PSET-1)',
      'package.json: script "typecheck" is missing (PSET-1)',
      'package.json: script "lint" is missing (PSET-1)',
    ]);
    expect(packageFindings(null)).toEqual(['package.json: must be an object (PSET-1)']);
  });

  it('NFR-19 PSET-4 schemaFindings reports every open object and skips $param nodes', () => {
    const closed = {
      type: 'object',
      additionalProperties: false,
      properties: { fields: { type: 'array', items: { type: 'string', enum: { $param: 'f' } } } },
    };
    expect(schemaFindings({ operations: [{ id: 'a.read', input_schema: closed }] })).toEqual([]);
    expect(
      schemaFindings({
        operations: [
          { id: 'a.open', input_schema: { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: {} } } } } },
          { id: 'a.none' },
        ],
      }),
    ).toEqual([
      'a.open: input_schema must set additionalProperties: false (PSET-4)',
      'a.open: input_schema/properties/rows/items must set additionalProperties: false (PSET-4)',
      'a.none: input_schema is missing (PSET-4)',
    ]);
    expect(schemaFindings({})).toEqual(['preset.yaml: "operations" must be a list (PSET-4)']);
  });

  it('NFR-19 validationConfig binds the package to one connection', () => {
    expect(validationConfig({ name: '@mandate/x', version: '1.2.0' })).toBe(
      [
        'version: 1',
        'presets:',
        "  - { id: kit, package: '@mandate/x', version: '1.2.0' }",
        'connections:',
        '  - id: kit',
        '    adapter: openapi',
        '    base_url: https://kit.example.test',
        '    credential_ref: kit-token',
        '    preset: kit',
        '',
      ].join('\n'),
    );
  });
});

describe('NFR-19 preset check run', () => {
  type Call = [string, string[]];
  const PKG = { name: '@mandate/x', version: '1.0.0', private: true, mandate: { sdk: '^1.0.0' }, scripts: { typecheck: 't', lint: 'l', test: 'v' } };
  const PRESET = 'version: 1\noperations:\n  - id: x.read\n    input_schema: { type: object, additionalProperties: false }\n';

  /** A temporary repository root with one preset package and, unless `built` is false, the api command line. */
  function repo(options: { pkg?: unknown; preset?: string; built?: boolean; ownConfig?: boolean } = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'kit-'));
    mkdirSync(join(dir, 'presets/x'), { recursive: true });
    if (options.pkg !== null) writeFileSync(join(dir, 'presets/x/package.json'), JSON.stringify(options.pkg ?? PKG));
    writeFileSync(join(dir, 'presets/x/preset.yaml'), options.preset ?? PRESET);
    if (options.built !== false) {
      mkdirSync(join(dir, 'apps/api/dist'), { recursive: true });
      writeFileSync(join(dir, 'apps/api/dist/cli.js'), '');
    }
    if (options.ownConfig === true) {
      mkdirSync(join(dir, 'presets/x/test/config'), { recursive: true });
      writeFileSync(join(dir, 'presets/x/test/config/config.yaml'), 'version: 1\n');
    }
    return dir;
  }

  /** Runs the check with a fake `exec`: git answers come from `git`, a pnpm step fails when its last word is in `failing`. */
  function run(root: string, git: { base?: number; diff?: string; status?: string } = {}, failing: string[] = []): { code: number; out: string[]; calls: Call[] } {
    const out: string[] = [];
    const calls: Call[] = [];
    const exec = (cmd: string, args: string[]): { status: number; stdout: string } => {
      calls.push([cmd, args]);
      if (cmd === 'git' && args[0] === 'rev-parse') return { status: git.base ?? 0, stdout: '' };
      if (cmd === 'git' && args[0] === 'diff') return { status: 0, stdout: git.diff ?? '' };
      if (cmd === 'git' && args[0] === 'status') return { status: 0, stdout: git.status ?? '' };
      const step = args.includes('validate') ? 'validate' : (args.at(-1) ?? '');
      return { status: failing.includes(step) ? 1 : 0, stdout: '' };
    };
    const code = runCheck({ root, dir: 'presets/x', base: 'main', exec, out: (line) => out.push(line) });
    return { code, out, calls };
  }
  const pnpmCalls = (calls: Call[]): Call[] => calls.filter(([cmd]) => cmd === 'pnpm');

  it('NFR-19 runCheck answers 2 and runs nothing for a directory without package.json', () => {
    const r = run(repo({ pkg: null }));
    expect(r.code).toBe(2);
    expect(r.out.join('\n')).toContain('presets/x is not a preset package');
    expect(r.calls).toEqual([]);
  });

  it('NFR-19 runCheck answers 2 for an unknown base ref and never passes', () => {
    const r = run(repo(), { base: 128 });
    expect(r.code).toBe(2);
    expect(r.out).toContain('unknown base ref: main');
    expect(r.out.join('\n')).not.toContain('PASS');
    expect(pnpmCalls(r.calls)).toEqual([]);
  });

  it('NFR-19 runCheck answers 2 when the api command line is not built', () => {
    const r = run(repo({ built: false }));
    expect(r.code).toBe(2);
    expect(r.out).toContain('run "pnpm build" first');
  });

  it('NFR-19 PSET-11 runCheck answers 1 and skips the pnpm steps on a change outside the package', () => {
    const r = run(repo(), { diff: 'presets/x/preset.yaml\npackages/core/src/a.ts\n', status: '?? docs/new.md\0' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL scope: docs/new.md (PSET-11)');
    expect(r.out).toContain('FAIL scope: packages/core/src/a.ts (PSET-11)');
    expect(r.out.at(-1)).toBe('preset check: FAIL');
    expect(pnpmCalls(r.calls)).toEqual([]);
  });

  it('NFR-19 PSET-4 runCheck answers 1 and skips the pnpm steps on a static finding', () => {
    const r = run(repo({ preset: 'version: 1\noperations:\n  - id: x.read\n    input_schema: { type: object }\n' }));
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL schemas: x.read: input_schema must set additionalProperties: false (PSET-4)');
    expect(pnpmCalls(r.calls)).toEqual([]);
  });

  it('NFR-19 runCheck runs typecheck, lint, test and validate in that order and answers 0 when all pass', () => {
    const root = repo();
    const r = run(root, { diff: 'presets/x/preset.yaml\npnpm-lock.yaml\n' });
    expect(r.code).toBe(0);
    const steps = pnpmCalls(r.calls);
    expect(steps.slice(0, 3)).toEqual([
      ['pnpm', ['--filter', '@mandate/x', 'typecheck']],
      ['pnpm', ['--filter', '@mandate/x', 'lint']],
      ['pnpm', ['--filter', '@mandate/x', 'test']],
    ]);
    const validate = steps[3]?.[1] ?? [];
    expect(validate.slice(0, 2)).toEqual(['mandate', 'validate']);
    expect(validate.slice(3)).toEqual(['--preset-dir', join(root, 'presets')]);
    expect(validate[2]).not.toContain(root);
    expect(existsSync(validate[2] ?? '')).toBe(false);
    expect(r.out).toEqual(['ok package', 'ok schemas', 'ok scope', 'ok typecheck', 'ok lint', 'ok test', 'ok validate', 'preset check: PASS']);
  });

  it('NFR-19 runCheck answers 1, names the failed step and still runs the later steps', () => {
    const r = run(repo(), {}, ['test']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL test');
    expect(r.out).toContain('ok validate');
    expect(r.out.at(-1)).toBe('preset check: FAIL');
  });

  it('NFR-19 runCheck validates with test/config of the package when it exists', () => {
    const root = repo({ ownConfig: true });
    const r = run(root);
    expect(pnpmCalls(r.calls)[3]?.[1]).toEqual(['mandate', 'validate', join(root, 'presets/x/test/config'), '--preset-dir', join(root, 'presets')]);
  });
});

describe('NFR-19 agent skills', () => {
  const rules = new Set([...read('docs/conventions/presets.md').matchAll(/^### (PSET-\d+) /gm)].map((m) => m[1]));
  const skill = (name: string): string => (existsSync(join(root, `.claude/skills/${name}/SKILL.md`)) ? read(`.claude/skills/${name}/SKILL.md`) : '');

  for (const name of ['write-preset', 'review-preset']) {
    it(`NFR-19 ${name} has front matter with its name and a description of at most 1024 characters`, () => {
      const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(skill(name))?.[1] ?? '';
      expect(frontMatter).toMatch(new RegExp(`^name: ${name}$`, 'm'));
      const description = /^description: (.+)$/m.exec(frontMatter)?.[1] ?? '';
      expect(description.length).toBeGreaterThan(20);
      expect(description.length).toBeLessThanOrEqual(1024);
    });

    it(`NFR-19 ${name} names only repository paths and rules that exist`, () => {
      const md = skill(name);
      for (const match of md.matchAll(/`((?:docs|examples|presets|packages|tooling)\/[^`\s*<]+)`/g)) {
        const path = match[1] ?? '';
        expect(existsSync(join(root, path)), path).toBe(true);
      }
      for (const match of md.matchAll(/PSET-\d+/g)) expect(rules.has(match[0]), match[0]).toBe(true);
    });

    it(`NFR-19 ${name} ends on the check command`, () => {
      expect(skill(name)).toContain('pnpm preset:check');
    });
  }

  it('NFR-19 review-preset covers every rule', () => {
    const md = skill('review-preset');
    expect(rules.size).toBe(13);
    for (const id of rules) expect(md, id).toMatch(new RegExp(`${id}\\b`));
  });
});

describe('NFR-19 where the kit is found', () => {
  it('NFR-19 the guide page, the contributor files and the changelog name the kit', () => {
    expect(read('docs/guide/README.md')).toContain('(extending-with-agents.md)');
    const path = 'docs/guide/extending-with-agents.md';
    const page = existsSync(join(root, path)) ? read(path) : '';
    for (const s of ['pnpm preset:check', 'write-preset', 'review-preset', 'conventions/presets.md']) expect(page, s).toContain(s);
    for (const f of ['CONTRIBUTING.md', 'CLAUDE.md']) expect(read(f), f).toContain('docs/conventions/presets.md');
    expect(read('CHANGELOG.md')).toMatch(/NFR-19/);
  });
});
