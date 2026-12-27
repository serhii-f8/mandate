// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The content hash of a preset package (EXT-2): one value over everything the package ships, so
 * an installation can pin what it reviewed and a changed package is refused until somebody looks
 * again. It covers more than the loader reads (a README, skills for coding agents), because the
 * pin stands for the package, not for the part of it this platform happens to use.
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize, sep } from 'node:path';

export const MAX_PACKAGE_FILES = 5000;
export const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;

export type PackageIntegrity =
  | {
      readonly ok: true;
      readonly integrity: string;
      readonly files: number;
      /** The POSIX relative paths the hash covers, `package.json` included. */
      readonly paths: ReadonlySet<string>;
      /** The package holds a `node_modules` directory, at its root or in a shipped directory; the hash never covers it. */
      readonly nodeModules: boolean;
    }
  | { readonly ok: false; readonly message: string };

/** `sha256-` and 32 bytes in base64, the form of a lockfile's integrity value. */
export const INTEGRITY = /^sha256-[A-Za-z0-9+/]{43}=$/;

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

class Refusal extends Error {}

/**
 * The hash over `package.json` and every file under the entries of its `files` (without `files`:
 * every file except `node_modules` and directories whose name starts with a dot). The files are
 * taken in the order of their POSIX relative paths by code point; each feeds its path, a NUL,
 * its length in bytes, a NUL and its bytes. A symbolic link is refused: what it points at is not
 * part of the package.
 */
export async function packageIntegrity(dir: string, packageJson: string): Promise<PackageIntegrity> {
  try {
    const roots = shippedRoots(packageJson);
    const realDir = await realpath(dir);
    const files: { rel: string; path: string }[] = [];
    let bytes = 0;
    let nodeModules = false;
    const add = async (path: string, rel: string, top: boolean): Promise<void> => {
      let info;
      try {
        info = await lstat(path);
      } catch (error) {
        // An entry of `files` that is not there ships nothing; anything else is a real failure.
        if (top && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      if (info.isSymbolicLink()) throw new Refusal(`${rel} is a symbolic link`);
      // An entry of `files` may lead through a linked directory: its last part is no link, the way to it is.
      if (top && (await realpath(path)) !== join(realDir, ...rel.split('/'))) throw new Refusal(`${rel} is reached through a symbolic link`);
      if (info.isDirectory()) {
        for (const name of (await readdir(path)).sort(byCodePoint)) {
          if (name === 'node_modules') nodeModules = true;
          if (name === 'node_modules' || (roots === undefined && name.startsWith('.'))) continue;
          await add(join(path, name), `${rel}/${name}`, false);
        }
      } else if (info.isFile()) {
        bytes += info.size;
        files.push({ rel, path });
        if (files.length > MAX_PACKAGE_FILES || bytes > MAX_PACKAGE_BYTES) throw new Refusal('the package ships more than 5000 files or 64 MiB');
      }
    };
    const top = await readdir(dir);
    if (top.includes('node_modules')) nodeModules = true;
    if (roots === undefined) {
      for (const name of top.sort(byCodePoint)) {
        if (name === 'node_modules' || name.startsWith('.')) continue;
        await add(join(dir, name), name, true);
      }
    } else {
      for (const root of roots) await add(join(dir, ...root.split('/')), root, true);
    }
    // package.json always ships, whatever `files` says; the text the loader read stands for it.
    const shipped = new Map(files.map((f) => [f.rel, f.path]));
    shipped.set('package.json', '');

    const hash = createHash('sha256');
    for (const [rel, path] of [...shipped].sort(([a], [b]) => byCodePoint(a, b))) {
      const content: Buffer = rel === 'package.json' ? Buffer.from(packageJson, 'utf8') : await readFile(path);
      hash.update(rel).update('\0').update(String(content.length)).update('\0').update(content);
    }
    return { ok: true, integrity: `sha256-${hash.digest('base64')}`, files: shipped.size, paths: new Set(shipped.keys()), nodeModules };
  } catch (error) {
    return { ok: false, message: error instanceof Refusal ? error.message : 'the package cannot be read' };
  }
}

/** The entries of `files` as POSIX relative paths; undefined when the package has no `files`. */
function shippedRoots(packageJson: string): readonly string[] | undefined {
  let json: unknown;
  try {
    json = JSON.parse(packageJson);
  } catch {
    throw new Refusal('package.json is not JSON');
  }
  if (typeof json !== 'object' || json === null || !('files' in json) || json.files === undefined) return undefined;
  const files = json.files;
  if (!Array.isArray(files) || !files.every((f): f is string => typeof f === 'string')) throw new Refusal('files: must be a list of paths');
  const roots = new Set<string>();
  for (const entry of files) {
    const quoted = JSON.stringify(entry);
    if (/[*?[\]{}!]/.test(entry)) throw new Refusal(`files: ${quoted} is a pattern; a pinned package lists plain paths`);
    const rel = normalize(entry).split(sep).join('/').replace(/\/+$/, '');
    if (entry === '' || isAbsolute(entry) || rel === '..' || rel.startsWith('../') || rel === '.' || /\p{Cc}/u.test(entry)) {
      throw new Refusal(`files: ${quoted} is not a path inside the package`);
    }
    roots.add(rel.replace(/^\.\//, ''));
  }
  return [...roots].sort(byCodePoint);
}
