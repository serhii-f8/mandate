// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** The extension kit for AI coding agents (NFR-19, ADR 0077): standards, check command, skills. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

describe('NFR-19 preset standards', () => {
  const md = read('docs/conventions/presets.md');
  const ids = [...md.matchAll(/^### (PSET-\d+) /gm)].map((m) => m[1]);

  it('NFR-19 the standards carry rules PSET-1 to PSET-13, each once and in order', () => {
    expect(ids).toEqual(Array.from({ length: 13 }, (_, i) => `PSET-${i + 1}`));
  });

  it('NFR-19 every relative link of the standards resolves', () => {
    for (const [, target] of md.matchAll(/\]\((?!https?:)([^)#]+)/g)) {
      expect(existsSync(join(root, 'docs/conventions', target as string)), target).toBe(true);
    }
  });

  it('NFR-19 the specification states the requirement and the index lists ADR 0077', () => {
    expect(read('docs/SPEC.md')).toMatch(/^- \*\*NFR-19\*\* /m);
    expect(read('docs/decisions/README.md')).toContain('0077-extension-kit-for-ai-coding-agents.md');
  });
});
