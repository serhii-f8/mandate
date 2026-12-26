#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Preset check (NFR-19): accepts a preset package or names what refuses it.
// Usage: pnpm preset:check <preset-dir> [--base <ref>]   (after `pnpm build`)
// Exit 0: accepted. 1: a finding or a failed step. 2: usage, unknown base or missing build.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDir, parseArgs, runCheck } from './check-lib.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = (/** @type {string} */ line) => console.log(line);

/** Room for the listing of a large untracked tree; the default of one mebibyte makes git look failed. */
const GIT_OUTPUT_LIMIT = 256 * 1024 * 1024;

/** git output is captured; a pnpm step prints straight to the terminal. */
function exec(/** @type {string} */ cmd, /** @type {string[]} */ args) {
  const captured = cmd === 'git';
  const result = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: GIT_OUTPUT_LIMIT, stdio: captured ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
  return { status: result.status ?? 1, stdout: captured ? (result.stdout ?? '') : '' };
}

const args = parseArgs(process.argv.slice(2));
if (args === undefined) {
  out('usage: preset:check <preset-dir> [--base <ref>]');
  process.exitCode = 2;
} else {
  try {
    process.exitCode = runCheck({ root, dir: normalizeDir(args.dir, root), base: args.base, exec, out });
  } catch (error) {
    out(`${args.dir}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
