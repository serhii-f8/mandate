// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

const NAMES: ReadonlySet<string> = new Set(['demo', 'MANDATE_DEMO']);

/** The name of a property that is declared or written, as in `demo: boolean` of a type or `{ demo: true }`: not a read. */
function isWrittenName(node: ts.Node): boolean {
  const { parent } = node;
  return (ts.isPropertySignature(parent) || ts.isPropertyAssignment(parent)) && parent.name === node;
}

/** The function or method around `node`, for the message and the allow-list. */
function enclosing(node: ts.Node): string {
  for (let at = node.parent; !ts.isSourceFile(at); at = at.parent) {
    if ((ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at)) && at.name !== undefined) return at.name.getText();
  }
  return '(top level)';
}

/**
 * Where `code` reads the flag, whatever object it comes from: the names as an identifier (`x.demo`, `{ demo } = x`,
 * `process.env.MANDATE_DEMO`) or as a whole string (`x['demo']`). By syntax, so a comment or a text that
 * has the word in it is not a read.
 */
function readers(code: string): string[] {
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && NAMES.has(node.text) && !isWrittenName(node)) found.add(enclosing(node));
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('probe.ts', code, ts.ScriptTarget.Latest, true));
  return [...found];
}

function sources(directory: string): string[] {
  return readdirSync(join(root, directory), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts') && !path.endsWith('.test.ts'))
    .map((path) => `${directory}/${path}`)
    .sort();
}

describe('NFR-21 the demo flag allows nothing', () => {
  it('NFR-21 the flag is read by the readiness answer, the start log and the session answer and nowhere in the loader, the policy, the upstream calls or the worker', () => {
    const files = ['apps/api/src', 'apps/worker/src', 'packages/config/src', 'packages/core/src', 'packages/upstream/src'].flatMap((directory) => {
      const found = sources(directory);
      expect(found.length, directory).toBeGreaterThan(0);
      return found;
    });
    expect(files.flatMap((file) => readers(read(file)).map((where) => `${file}: ${where}`))).toEqual([
      'apps/api/src/health/health.controller.ts: ready',
      // Builds the INSTALLATION value from the environment and writes the log line.
      'apps/api/src/main.ts: main',
      'apps/api/src/web/auth.controller.ts: current',
      // The parser, which makes `ApiEnv.demo` of the variable.
      'packages/config/src/runtime-env.ts: parseApiEnv',
    ]);
  });

  it('NFR-21 the search sees every way to read the flag and no other use of the word', () => {
    for (const code of [
      'function f() { return this.installation.demo; }',
      'function f() { return env?.demo === true; }',
      "function f() { return env['demo']; }",
      'function f() { const { demo } = env; }',
      'function f() { const { demo: on } = env; }',
      'function f({ demo }: ApiEnv) {}',
      'function f() { return process.env.MANDATE_DEMO; }',
    ]) {
      expect(readers(code), code).toEqual(['f']);
    }
    for (const code of ['// a demo\nconst a = 1;', "const a = 'see the demo guide';", 'const demonstration = 1;', 'interface I { readonly demo: boolean }', 'const a = { demo: true };']) {
      expect(readers(code), code).toEqual([]);
    }
  });

  it('NFR-21 neither deploy/docker-compose.yml nor .env.example names MANDATE_DEMO', () => {
    for (const file of ['deploy/docker-compose.yml', '.env.example']) expect(read(file).includes('MANDATE_DEMO'), file).toBe(false);
  });
});
