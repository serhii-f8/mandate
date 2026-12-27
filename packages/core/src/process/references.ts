// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Resolution of a step's arguments and requirements (PRC-2). Deterministic and fail closed: a
 * reference that cannot be resolved stops the step; nothing is guessed. Values come from the
 * process inputs and from upstream reads; they are data and are only ever copied (SEC-5).
 */
import type { ArgTemplate, ProcessPredicate, ProcessReference, ProcessRequirement, ProcessStep, StepResult } from './model.js';

export interface ResolveContext {
  readonly input: Readonly<Record<string, unknown>>;
  /** The results of the steps before this one, by step ID. */
  readonly results: ReadonlyMap<string, StepResult>;
}

export type Resolved =
  /** `empty`: a list reference in the template resolved to no items, so the step has nothing to act on. */
  | { readonly ok: true; readonly args: unknown; readonly empty: boolean }
  | { readonly ok: false; readonly code: 'reference_unresolved'; readonly step?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The reference a mapping is, when its keys are exactly those of one reference; otherwise undefined (a literal). */
export function asReference(value: unknown): ProcessReference | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length === 1 && typeof value.input === 'string') return { input: value.input };
  if (keys.length !== 2 || typeof value.from !== 'string') return undefined;
  if (typeof value.items === 'string') return { from: value.from, items: value.items };
  if (typeof value.value === 'string') return { from: value.from, value: value.value };
  if (value.count === true) return { from: value.from, count: true };
  if (value.targets === 'written') return { from: value.from, targets: 'written' };
  return undefined;
}

type One =
  | { readonly kind: 'value'; readonly value: unknown; readonly empty: boolean }
  /** An optional input that was not given: a meaning only for `present` and `absent`. */
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly step?: string };

/**
 * `args`: a list taken from a skipped step is empty, so the step that needs it is skipped too.
 * `require`: nothing about a skipped step is known, so no requirement over it holds; a guard
 * that did not run guards nothing.
 */
function resolveReference(ref: ProcessReference, ctx: ResolveContext, use: 'args' | 'require'): One {
  if ('input' in ref) {
    return Object.hasOwn(ctx.input, ref.input) ? { kind: 'value', value: ctx.input[ref.input], empty: false } : { kind: 'absent' };
  }
  const result = ctx.results.get(ref.from);
  const error: One = { kind: 'error', step: ref.from };
  if (result === undefined) return error;
  if (result.kind === 'skipped' && use === 'require') return error;
  if ('count' in ref) {
    return result.kind === 'list' ? { kind: 'value', value: result.items.length, empty: false } : error;
  }
  if ('items' in ref) {
    if (result.kind === 'skipped') return { kind: 'value', value: [], empty: true };
    if (result.kind !== 'list') return error;
    const values: unknown[] = [];
    for (const item of result.items) {
      if (!Object.hasOwn(item, ref.items)) return error;
      values.push(item[ref.items]);
    }
    return { kind: 'value', value: values, empty: values.length === 0 };
  }
  if ('targets' in ref) {
    if (result.kind === 'skipped') return { kind: 'value', value: [], empty: true };
    return result.kind === 'write' ? { kind: 'value', value: [...result.written], empty: result.written.length === 0 } : error;
  }
  if (result.kind !== 'record' || !Object.hasOwn(result.value, ref.value)) return error;
  return { kind: 'value', value: result.value[ref.value], empty: false };
}

function resolveTemplate(template: ArgTemplate, ctx: ResolveContext): One {
  const ref = asReference(template);
  if (ref !== undefined) {
    const one = resolveReference(ref, ctx, 'args');
    // An input that was not given never drops an argument: a dropped filter widens what a step reads or writes.
    return one.kind === 'absent' ? { kind: 'error' } : one;
  }
  if (Array.isArray(template)) {
    const out: unknown[] = [];
    let empty = false;
    for (const element of template as readonly ArgTemplate[]) {
      const one = resolveTemplate(element, ctx);
      if (one.kind !== 'value') return one;
      out.push(one.value);
      empty ||= one.empty;
    }
    return { kind: 'value', value: out, empty };
  }
  if (isRecord(template)) {
    const out: Record<string, unknown> = {};
    let empty = false;
    for (const [key, child] of Object.entries(template)) {
      const one = resolveTemplate(child, ctx);
      if (one.kind !== 'value') return one;
      out[key] = one.value;
      empty ||= one.empty;
    }
    return { kind: 'value', value: out, empty };
  }
  return { kind: 'value', value: template, empty: false };
}

/** The arguments of a step, with every reference replaced by its value. */
export function resolveArgs(template: ArgTemplate, ctx: ResolveContext): Resolved {
  const one = resolveTemplate(template, ctx);
  if (one.kind === 'value') return { ok: true, args: one.value, empty: one.empty };
  return { ok: false, code: 'reference_unresolved', ...(one.kind === 'error' && one.step !== undefined ? { step: one.step } : {}) };
}

function holds(predicate: ProcessPredicate, ctx: ResolveContext): boolean {
  if ('present' in predicate) {
    const one = resolveReference(predicate.present, ctx, 'require');
    return one.kind === 'value' && one.value !== null && one.value !== undefined;
  }
  if ('absent' in predicate) {
    const one = resolveReference(predicate.absent, ctx, 'require');
    return one.kind === 'absent' || (one.kind === 'value' && (one.value === null || one.value === undefined));
  }
  if ('equals' in predicate) {
    const [left, right] = predicate.equals;
    const a = resolveReference(left, ctx, 'require');
    if (a.kind !== 'value') return false;
    if ('value' in right && !('from' in right)) return a.value === right.value;
    const b = resolveReference(right, ctx, 'require');
    return b.kind === 'value' && a.value === b.value;
  }
  const one = resolveReference(predicate.in, ctx, 'require');
  if (one.kind !== 'value') return false;
  if ('values' in predicate) return predicate.values.some((v) => v === one.value);
  // A list is not a value, and a list that was not read (skipped, or not a list read) holds nothing.
  if (Array.isArray(one.value) || one.value === null || one.value === undefined) return false;
  const list = ctx.results.get(predicate.of.from);
  if (list?.kind !== 'list') return false;
  const among = resolveReference(predicate.of, ctx, 'require');
  return among.kind === 'value' && Array.isArray(among.value) && among.value.some((v) => v === one.value);
}

/** The code of the first requirement that does not hold; undefined when all hold. A reference that cannot be resolved does not hold. */
export function failedRequirement(requirements: readonly ProcessRequirement[], ctx: ResolveContext): string | undefined {
  for (const requirement of requirements) {
    if (!requirement.require.every((predicate) => holds(predicate, ctx))) return requirement.code;
  }
  return undefined;
}

function referencesOf(template: ArgTemplate, into: ProcessReference[]): void {
  const ref = asReference(template);
  if (ref !== undefined) into.push(ref);
  else if (Array.isArray(template)) for (const element of template as readonly ArgTemplate[]) referencesOf(element, into);
  else if (isRecord(template)) for (const child of Object.values(template)) referencesOf(child, into);
}

/** Every reference a step makes, in its arguments and its requirements. */
export function stepReferences(step: Pick<ProcessStep, 'args' | 'require'>): readonly ProcessReference[] {
  const refs: ProcessReference[] = [];
  referencesOf(step.args, refs);
  for (const requirement of step.require) {
    for (const predicate of requirement.require) {
      if ('present' in predicate) refs.push(predicate.present);
      else if ('absent' in predicate) refs.push(predicate.absent);
      else if ('in' in predicate) {
        refs.push(predicate.in);
        if ('of' in predicate) refs.push(predicate.of);
      } else {
        refs.push(predicate.equals[0]);
        const right = predicate.equals[1];
        if ('input' in right || 'from' in right) refs.push(right);
      }
    }
  }
  return refs;
}

/** Per read step, the fields later steps take from it: all a run keeps of a read (PRC-5). */
export function referencedFields(steps: readonly Pick<ProcessStep, 'args' | 'require'>[]): ReadonlyMap<string, ReadonlySet<string>> {
  const fields = new Map<string, Set<string>>();
  for (const step of steps) {
    for (const ref of stepReferences(step)) {
      const field = 'items' in ref ? ref.items : 'value' in ref ? ref.value : undefined;
      if (field === undefined || !('from' in ref)) continue;
      const set = fields.get(ref.from) ?? new Set<string>();
      set.add(field);
      fields.set(ref.from, set);
    }
  }
  return fields;
}
