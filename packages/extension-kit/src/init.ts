// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** `mandate-kit init` (EXT-5): a new preset package from the template this package ships. */
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface InitOptions {
  /** The npm name of the new package. */
  readonly name: string;
  readonly out: (line: string) => void;
  /** The template directory; the one shipped beside this module when not given. */
  readonly templateDir?: string;
  /** A package of processes and reports (EXT-4) instead of a preset. */
  readonly content?: boolean;
}

/** The name the content template carries. */
export const CONTENT_TEMPLATE_NAME = '@example/my-package';

/** The name the template carries. */
export const TEMPLATE_NAME = '@example/my-preset';
/** An npm package name, scoped or not. */
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** `src/init.ts` and `dist/cli.js` both sit one directory below the package root. */
const shippedTemplate = (content: boolean): string => fileURLToPath(new URL(content ? '../template-content' : '../template', import.meta.url));

/** 0: written; 1: the directory is in use; 2: the name is not a package name. */
export async function initPackage(dir: string, options: InitOptions): Promise<0 | 1 | 2> {
  if (options.name.length > 214 || !PACKAGE_NAME.test(options.name)) {
    options.out(`${options.name} is not a package name`);
    return 2;
  }
  let existing: string[] = [];
  try {
    existing = await readdir(dir);
  } catch {
    // The directory does not exist yet.
  }
  if (existing.length > 0) {
    options.out(`${dir} exists and is not empty`);
    return 1;
  }
  await mkdir(dir, { recursive: true });
  const content = options.content === true;
  await cp(options.templateDir ?? shippedTemplate(content), dir, { recursive: true });
  // The name appears in the manifest and, in a preset, in the contract test that loads the package by it.
  for (const file of content ? ['package.json', 'README.md'] : ['package.json', join('test', 'contract.unit.test.ts'), 'README.md']) {
    const path = join(dir, file);
    await writeFile(path, (await readFile(path, 'utf8')).replaceAll(content ? CONTENT_TEMPLATE_NAME : TEMPLATE_NAME, options.name));
  }
  options.out(
    content
      ? `wrote ${dir}: read docs/write-process.md, then run "npx mandate-kit check . --with <slot>=<preset dir>" there`
      : `wrote ${dir}: run "npm install" and "npx mandate-kit check ." there`,
  );
  return 0;
}
