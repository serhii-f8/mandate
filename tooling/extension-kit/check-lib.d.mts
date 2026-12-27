// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Types of check-lib.mjs, for the TypeScript that imports it: the tooling tests and
// packages/extension-kit, which bundles the schema rule (EXT-5).

export type Exec = (cmd: string, args: string[]) => { status: number; stdout: string };

export function parseArgs(argv: readonly string[]): { dir: string; base: string } | undefined;
export function normalizeDir(dir: string, root: string): string;
export function parsePorcelainZ(text: string): string[];
export function scopeViolations(changed: readonly string[], presetDir: string): string[];
/** What a preset's package.json lacks inside this repository (PSET-1). */
export function packageFindings(pkg: unknown): string[];
/** Objects in the operations' input schemas that are left open, and arrays without a bound (PSET-4). */
export function schemaFindings(preset: unknown): string[];
export function validationConfig(pkg: { name: string; version: string }): string;
/** Checks one preset package. 0: accepted; 1: a finding or a failed step; 2: nothing could be checked. */
export function runCheck(opts: { root: string; dir: string; base: string; exec: Exec; out: (line: string) => void }): 0 | 1 | 2;
