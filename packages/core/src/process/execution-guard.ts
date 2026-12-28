// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The guards of a run step are asked again immediately before its first write (PRC-15). This is
 * the part of that check that needs no infrastructure.
 */
import type { ProcessDefinition } from './model.js';
import { stepReferences } from './references.js';

/** Why the guard of a run step refused the execution, before any write. */
export type RunGuardFailure = 'process_ended' | 'requirement_failed' | 'policy_denied' | 'read_truncated';

/**
 * The positions, ascending, of the steps a requirement of the step at `position` refers to and that
 * are read again to check it: reads and `wait_until`s before it. What an earlier write wrote is not
 * among them (the stored value is used; a write is not repeated), and arguments do not count.
 *
 * Only the steps before `position` are looked at. That is all of them because the configuration loader refuses a
 * reference `to a step that is not before this one` (PRC-2, `packages/config/src/processes.ts`).
 */
export function guardSources(definition: ProcessDefinition, position: number): readonly number[] {
  const step = definition.steps[position];
  if (step === undefined) return [];
  const from = new Set<string>();
  for (const ref of stepReferences({ args: {}, require: step.require })) {
    // `targets` is what a write left; every other reference to a step is to what a read returned.
    if ('from' in ref && !('targets' in ref)) from.add(ref.from);
  }
  return definition.steps.slice(0, position).flatMap((earlier, at) => (earlier.call !== undefined && from.has(earlier.id) ? [at] : []));
}
