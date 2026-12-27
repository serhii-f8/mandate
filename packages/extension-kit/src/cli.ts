#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `mandate-kit` (EXT-5):
 *   mandate-kit check [<dir>]            accepts the preset package in <dir> (default: .) or names what refuses it
 *   mandate-kit init <dir> --name <pkg>  writes a new preset package from the template
 *   mandate-kit --version
 * Exit 0: accepted or written. 1: a finding, a failed step or a directory in use. 2: usage.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { checkPackage } from './check.js';
import { initPackage } from './init.js';
import { EXTENSION_KIT_VERSION } from './version.js';

const USAGE = ['usage: mandate-kit check [<dir>]', '       mandate-kit init <dir> --name <package-name>', '       mandate-kit --version'].join('\n');
const out = (line: string): void => {
  console.log(line);
};

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === '--version' && rest.length === 0) {
    out(EXTENSION_KIT_VERSION);
    return 0;
  }
  if (command === 'check' && rest.length <= 1 && rest[0]?.startsWith('--') !== true) {
    const dir = resolve(rest[0] ?? '.');
    // The package's own scripts print straight to the terminal; the package manager is the one that started this command.
    const npm = process.env.npm_execpath !== undefined && /pnpm|yarn/.test(process.env.npm_execpath) ? process.env.npm_execpath : undefined;
    return checkPackage(dir, {
      out,
      run: (script) =>
        npm === undefined
          ? (spawnSync('npm', ['run', script], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' }).status ?? 1)
          : (spawnSync(process.execPath, [npm, 'run', script], { cwd: dir, stdio: 'inherit' }).status ?? 1),
    });
  }
  if (command === 'init' && rest.length === 3 && rest[0] !== undefined && !rest[0].startsWith('--') && rest[1] === '--name' && rest[2] !== undefined) {
    return initPackage(resolve(rest[0]), { name: rest[2], out });
  }
  out(USAGE);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
