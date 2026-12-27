#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `mandate-kit` (EXT-5):
 *   mandate-kit check [<dir>] [--with <slot>=<preset dir>]...
 *                                        accepts the package in <dir> (default: .) or names what refuses it; for a
 *                                        package of processes and reports, --with binds each slot to a preset and
 *                                        checks the calls as an installation's loader does
 *   mandate-kit init <dir> --name <pkg>  writes a new preset package from the template
 *   mandate-kit init --content <dir> --name <pkg>
 *                                        writes a new package of a process and a report
 *   mandate-kit --version
 * Exit 0: accepted or written. 1: a finding, a failed step or a directory in use. 2: usage.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { checkPackage, parseCheckArgs } from './check.js';
import { initPackage } from './init.js';
import { EXTENSION_KIT_VERSION } from './version.js';

const USAGE = [
  'usage: mandate-kit check [<dir>] [--with <slot>=<preset dir>]...',
  '       mandate-kit init [--content] <dir> --name <package-name>',
  '       mandate-kit --version',
].join('\n');
const out = (line: string): void => {
  console.log(line);
};

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === '--version' && rest.length === 0) {
    out(EXTENSION_KIT_VERSION);
    return 0;
  }
  const checkArgs = command === 'check' ? parseCheckArgs(rest) : undefined;
  if (checkArgs !== undefined) {
    const dir = resolve(checkArgs.dir);
    // The package's own scripts print straight to the terminal; the package manager is the one that started this command.
    const npm = process.env.npm_execpath !== undefined && /pnpm|yarn/.test(process.env.npm_execpath) ? process.env.npm_execpath : undefined;
    return checkPackage(dir, {
      out,
      ...(checkArgs.with.size === 0 ? {} : { with: new Map([...checkArgs.with].map(([slot, path]) => [slot, resolve(path)])) }),
      run: (script) =>
        npm === undefined
          ? (spawnSync('npm', ['run', script], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' }).status ?? 1)
          : (spawnSync(process.execPath, [npm, 'run', script], { cwd: dir, stdio: 'inherit' }).status ?? 1),
    });
  }
  if (command === 'init') {
    const content = rest[0] === '--content';
    const [target, flag, name, ...more] = content ? rest.slice(1) : rest;
    if (target !== undefined && !target.startsWith('--') && flag === '--name' && name !== undefined && more.length === 0) {
      return initPackage(resolve(target), { name, out, ...(content ? { content: true } : {}) });
    }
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
