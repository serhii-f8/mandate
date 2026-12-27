// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Builds @mandate/extension-kit: one bundle for the library and one for the command, with the
// platform's loader and adapter inside and only the connector SDK left as a dependency (EXT-5),
// and the declarations of the public interface.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
rmSync(join(root, 'dist'), { recursive: true, force: true });

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  // The SDK is the one dependency an extension shares with the kit: its types must be one copy.
  // The OpenAPI validator reads its schema files from its own directory at run time, so it
  // cannot live inside a bundle; it stays a dependency.
  external: ['@mandate/connector-sdk', '@seriousme/openapi-schema-validator'],
  // Third-party licence texts go to a file next to each bundle.
  legalComments: 'linked',
  // Bundled CommonJS dependencies call require(); an ES module has none of its own.
  banner: { js: "import { createRequire as __mandateCreateRequire } from 'node:module';\nconst require = __mandateCreateRequire(import.meta.url);" },
  absWorkingDir: root,
  logLevel: 'warning',
  metafile: true,
};
const library = await build({ ...shared, entryPoints: ['src/index.ts'], outfile: 'dist/index.js' });
const command = await build({ ...shared, entryPoints: ['src/cli.ts'], outfile: 'dist/cli.js' });

// What of this repository goes into the bundle is a decision, not an accident: the lint rule on
// package boundaries does not see relative imports, and esbuild would bundle whatever a helper
// starts to import. Anything outside this list fails the build.
const ALLOWED = [/^src\//, /^\.\.\/(config|adapters|core|connector-sdk)\//, /^\.\.\/testing\/src\/(preset-contract|fake-upstream|tracker-profile)\.ts$/, /^\.\.\/\.\.\/tooling\/extension-kit\/check-lib\.mjs$/];
const own = [...Object.keys(library.metafile.inputs), ...Object.keys(command.metafile.inputs)].filter((input) => !input.includes('node_modules/'));
if (own.length === 0) throw new Error('the bundle names no file of this repository: the check above checks nothing');
const strangers = [...new Set(own.filter((input) => !ALLOWED.some((allowed) => allowed.test(input))))];
if (strangers.length > 0) throw new Error(`the bundle would hold files it must not: ${strangers.join(', ')}`);

// The bundles carry third-party code; its licences require their notices to travel with it.
// Every package a bundle took a file from is listed with the licence text it ships.
const packages = new Map();
for (const input of [...Object.keys(library.metafile.inputs), ...Object.keys(command.metafile.inputs)]) {
  const at = input.lastIndexOf('node_modules/');
  if (at === -1) continue;
  const parts = input.slice(at + 'node_modules/'.length).split('/');
  const name = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
  packages.set(name, join(root, input.slice(0, at), 'node_modules', name));
}
const notices = [];
for (const [name, dir] of [...packages].sort(([a], [b]) => (a < b ? -1 : 1))) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const file = readdirSync(dir).find((entry) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(entry));
  if (typeof manifest.license !== 'string') throw new Error(`${name} states no licence; it cannot be bundled`);
  const text = file === undefined ? `(the package ships no licence file; it states: ${manifest.license})` : readFileSync(join(dir, file), 'utf8').trim();
  notices.push(`${name} ${manifest.version} (${manifest.license})\n${'-'.repeat(72)}\n${text}`);
}
if (notices.length === 0 || !existsSync(join(root, 'dist/index.js'))) throw new Error('the bundle is empty');
writeFileSync(
  join(root, 'dist/THIRD-PARTY-NOTICES.txt'),
  `@mandate/extension-kit bundles code of the packages below. Each is listed with its licence.\n\n${notices.join('\n\n\n')}\n`,
);

const tsc = spawnSync(process.execPath, [join(root, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' });
if (tsc.status !== 0) process.exit(tsc.status ?? 1);
