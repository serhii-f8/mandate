// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ProcessStep, StepResult } from './model.js';
import { asReference, failedRequirement, referencedFields, resolveArgs, type ResolveContext } from './references.js';

const ctx = (results: Record<string, StepResult> = {}, input: Record<string, unknown> = { milestone: '1.0' }): ResolveContext => ({ input, results: new Map(Object.entries(results)) });
const LIST: StepResult = { kind: 'list', items: [{ id: 'a', state: 'open' }, { id: 'b', state: 'closed' }] };
const EMPTY: StepResult = { kind: 'list', items: [] };
const RECORD: StepResult = { kind: 'record', value: { id: 'r1', owner: null } };
const WRITE: StepResult = { kind: 'write', written: ['a', 'b'] };
const SKIPPED: StepResult = { kind: 'skipped' };

describe('PRC-2 the closed set of references', () => {
  it('asReference accepts exactly the five shapes and nothing with another key', () => {
    expect(asReference({ input: 'milestone' })).toEqual({ input: 'milestone' });
    expect(asReference({ from: 's', items: 'id' })).toEqual({ from: 's', items: 'id' });
    expect(asReference({ from: 's', value: 'id' })).toEqual({ from: 's', value: 'id' });
    expect(asReference({ from: 's', count: true })).toEqual({ from: 's', count: true });
    expect(asReference({ from: 's', targets: 'written' })).toEqual({ from: 's', targets: 'written' });
    for (const not of [{ input: 'm', other: 1 }, { from: 's' }, { from: 's', items: 'id', count: true }, { from: 's', count: false }, { from: 's', targets: 'all' }, { input: 7 }, { items: 'id' }, 'input', null, ['input'], {}]) {
      expect(asReference(not), JSON.stringify(not)).toBeUndefined();
    }
  });

  it('resolves an input, items in order, a count, a value and written targets', () => {
    const results = { open: LIST, one: RECORD, label: WRITE };
    expect(resolveArgs({ input: 'milestone' }, ctx(results))).toEqual({ ok: true, args: '1.0', empty: false });
    expect(resolveArgs({ from: 'open', items: 'id' }, ctx(results))).toEqual({ ok: true, args: ['a', 'b'], empty: false });
    expect(resolveArgs({ from: 'open', count: true }, ctx(results))).toEqual({ ok: true, args: 2, empty: false });
    expect(resolveArgs({ from: 'one', value: 'id' }, ctx(results))).toEqual({ ok: true, args: 'r1', empty: false });
    expect(resolveArgs({ from: 'label', targets: 'written' }, ctx(results))).toEqual({ ok: true, args: ['a', 'b'], empty: false });
  });

  it('resolves references nested in objects and arrays and leaves literals alone', () => {
    const template = { ids: { from: 'open', items: 'id' }, labels: ['released', { input: 'milestone' }], nested: { state: 'closed', n: 3, on: true, none: null } };
    expect(resolveArgs(template, ctx({ open: LIST }))).toEqual({ ok: true, empty: false, args: { ids: ['a', 'b'], labels: ['released', '1.0'], nested: { state: 'closed', n: 3, on: true, none: null } } });
  });

  it('a mapping with a reference key and another key is a literal', () => {
    expect(resolveArgs({ filter: { input: 'milestone', other: 'x' } }, ctx())).toEqual({ ok: true, empty: false, args: { filter: { input: 'milestone', other: 'x' } } });
  });

  it('empty is true when a list reference resolves to no items, and a count of zero is not empty', () => {
    expect(resolveArgs({ ids: { from: 'open', items: 'id' } }, ctx({ open: EMPTY }))).toEqual({ ok: true, args: { ids: [] }, empty: true });
    expect(resolveArgs({ ids: { from: 'w', targets: 'written' } }, ctx({ w: { kind: 'write', written: [] } }))).toMatchObject({ ok: true, empty: true });
    expect(resolveArgs({ n: { from: 'open', count: true } }, ctx({ open: EMPTY }))).toEqual({ ok: true, args: { n: 0 }, empty: false });
  });

  it('a skipped step gives an empty list in arguments, so what depends on it is skipped too; it has no count and no value', () => {
    expect(resolveArgs({ from: 's', items: 'id' }, ctx({ s: SKIPPED }))).toEqual({ ok: true, args: [], empty: true });
    expect(resolveArgs({ from: 's', targets: 'written' }, ctx({ s: SKIPPED }))).toEqual({ ok: true, args: [], empty: true });
    expect(resolveArgs({ from: 's', count: true }, ctx({ s: SKIPPED }))).toEqual({ ok: false, code: 'reference_unresolved', step: 's' });
    expect(resolveArgs({ from: 's', value: 'id' }, ctx({ s: SKIPPED }))).toEqual({ ok: false, code: 'reference_unresolved', step: 's' });
  });

  it('an input that was not given is unresolved in arguments: a filter is never dropped silently', () => {
    expect(resolveArgs({ state: 'open', assignee: { input: 'assignee' } }, ctx())).toEqual({ ok: false, code: 'reference_unresolved' });
    expect(resolveArgs([{ input: 'assignee' }], ctx())).toEqual({ ok: false, code: 'reference_unresolved' });
    expect(resolveArgs({ input: 'assignee' }, ctx())).toEqual({ ok: false, code: 'reference_unresolved' });
  });

  it('fails closed: a step with no result, a reference of the wrong kind, an item or record without the field', () => {
    expect(resolveArgs({ from: 'gone', items: 'id' }, ctx())).toEqual({ ok: false, code: 'reference_unresolved', step: 'gone' });
    expect(resolveArgs({ from: 'one', items: 'id' }, ctx({ one: RECORD }))).toEqual({ ok: false, code: 'reference_unresolved', step: 'one' });
    expect(resolveArgs({ from: 'open', targets: 'written' }, ctx({ open: LIST }))).toEqual({ ok: false, code: 'reference_unresolved', step: 'open' });
    expect(resolveArgs({ from: 'open', items: 'title' }, ctx({ open: LIST }))).toEqual({ ok: false, code: 'reference_unresolved', step: 'open' });
    expect(resolveArgs({ x: { from: 'one', value: 'title' } }, ctx({ one: RECORD }))).toEqual({ ok: false, code: 'reference_unresolved', step: 'one' });
  });

  it('never reads a property of the prototype as an input or a field', () => {
    expect(resolveArgs({ input: 'constructor' }, ctx())).toEqual({ ok: false, code: 'reference_unresolved' });
    expect(resolveArgs({ from: 'one', value: 'toString' }, ctx({ one: RECORD }))).toMatchObject({ ok: false });
  });
});

describe('PRC-2 requirements over references', () => {
  const results = { open: EMPTY, closed: LIST, one: RECORD };
  const req = (require: ProcessStep['require'][number]['require']) => [{ code: 'issues_still_open', require }];

  it('returns undefined when every predicate holds and the code of the first requirement that fails', () => {
    expect(failedRequirement(req([{ equals: [{ from: 'open', count: true }, { value: 0 }] }]), ctx(results))).toBeUndefined();
    expect(failedRequirement(req([{ equals: [{ from: 'closed', count: true }, { value: 0 }] }]), ctx(results))).toBe('issues_still_open');
    expect(
      failedRequirement(
        [
          { code: 'first', require: [{ present: { input: 'milestone' } }] },
          { code: 'second', require: [{ absent: { input: 'milestone' } }] },
          { code: 'third', require: [{ absent: { input: 'milestone' } }] },
        ],
        ctx(results),
      ),
    ).toBe('second');
  });

  it('present and absent: an input not given and a null field are absent', () => {
    expect(failedRequirement(req([{ absent: { input: 'assignee' } }]), ctx(results))).toBeUndefined();
    expect(failedRequirement(req([{ present: { input: 'assignee' } }]), ctx(results))).toBe('issues_still_open');
    expect(failedRequirement(req([{ absent: { from: 'one', value: 'owner' } }]), ctx(results))).toBeUndefined();
    expect(failedRequirement(req([{ present: { from: 'one', value: 'id' } }]), ctx(results))).toBeUndefined();
  });

  it('equals compares two references or a reference and a literal strictly; in checks membership', () => {
    expect(failedRequirement(req([{ equals: [{ from: 'one', value: 'id' }, { value: 'r1' }] }]), ctx(results))).toBeUndefined();
    expect(failedRequirement(req([{ equals: [{ from: 'closed', count: true }, { value: '2' }] }]), ctx(results))).toBe('issues_still_open');
    expect(failedRequirement(req([{ equals: [{ from: 'closed', count: true }, { from: 'closed', count: true }] }]), ctx(results))).toBeUndefined();
    expect(failedRequirement(req([{ in: { input: 'milestone' }, values: ['1.0', '1.1'] }]), ctx(results))).toBeUndefined();
    expect(failedRequirement(req([{ in: { input: 'milestone' }, values: ['2.0'] }]), ctx(results))).toBe('issues_still_open');
  });

  it('PRC-2 in … of: a value is one of a field over the items of a list read; nothing else holds', () => {
    const lists = { found: { kind: 'list', items: [{ id: '7', title: '1.0' }, { id: '8', title: '1.1' }] }, none: EMPTY, skipped: SKIPPED, one: RECORD } satisfies Record<string, StepResult>;
    const among = (from: string, left: { input: string } | { from: string; items: string } = { input: 'milestone' }) => failedRequirement(req([{ in: left, of: { from, items: 'title' } }]), ctx(lists));
    expect(among('found')).toBeUndefined();
    expect(failedRequirement(req([{ in: { input: 'milestone' }, of: { from: 'found', items: 'id' } }]), ctx(lists))).toBe('issues_still_open');
    // An empty list holds nothing, a skipped step is not known, a single record is not a list, and a list is not a value.
    expect(among('none')).toBe('issues_still_open');
    expect(among('skipped')).toBe('issues_still_open');
    expect(among('one')).toBe('issues_still_open');
    expect(among('missing')).toBe('issues_still_open');
    expect(among('found', { from: 'found', items: 'title' })).toBe('issues_still_open');
    // Nothing is not a member: a field that is null in a record does not make an input that is null one of them.
    const holes = { found: { kind: 'list', items: [{ title: null }] } } satisfies Record<string, StepResult>;
    expect(failedRequirement(req([{ in: { input: 'milestone' }, of: { from: 'found', items: 'title' } }]), ctx(holes, { milestone: null }))).toBe('issues_still_open');
    // Strict: the number 1 is not the text "1".
    expect(failedRequirement(req([{ in: { input: 'n' }, of: { from: 'found', items: 'id' } }]), ctx(lists, { n: 7 }))).toBe('issues_still_open');
  });

  it('PRC-5 the field an in … of names is one the read keeps', () => {
    const steps = [{ args: {}, require: [{ code: 'c', require: [{ in: { input: 'milestone' }, of: { from: 'found', items: 'title' } }] }] }] satisfies Pick<ProcessStep, 'args' | 'require'>[];
    expect([...(referencedFields(steps).get('found') ?? [])]).toEqual(['title']);
  });

  it('a requirement over a step that was skipped never holds: a guard that did not run guards nothing', () => {
    const skipped = { guard: SKIPPED };
    for (const predicate of [
      { equals: [{ from: 'guard', count: true }, { value: 0 }] as const },
      { present: { from: 'guard', items: 'id' } },
      { absent: { from: 'guard', items: 'id' } },
      { present: { from: 'guard', targets: 'written' as const } },
      { absent: { from: 'guard', value: 'id' } },
    ]) {
      expect(failedRequirement(req([predicate]), ctx(skipped)), JSON.stringify(predicate)).toBe('issues_still_open');
    }
  });

  it('fails closed on a reference that cannot be resolved, for every predicate', () => {
    for (const predicate of [{ absent: { from: 'gone', value: 'id' } }, { present: { from: 'gone', value: 'id' } }, { equals: [{ from: 'gone', count: true }, { value: 0 }] as const }, { in: { from: 'gone', value: 'id' }, values: ['x'] }]) {
      expect(failedRequirement(req([predicate]), ctx(results)), JSON.stringify(predicate)).toBe('issues_still_open');
    }
  });
});

describe('PRC-2 referencedFields', () => {
  it('collects the fields of items and value references per read step, from args and requirements', () => {
    const steps: ProcessStep[] = [
      { id: 'open', call: 'gt.search', args: { state: 'open' }, require: [], submit: 'manual' },
      { id: 'closed', call: 'gt.search', args: {}, require: [{ code: 'c', require: [{ equals: [{ from: 'open', count: true }, { value: 0 }] }, { present: { from: 'open', value: 'state' } }] }], submit: 'manual' },
      { id: 'label', call: 'gt.set_labels', args: { ids: { from: 'closed', items: 'id' }, more: [{ from: 'closed', items: 'title' }], who: { from: 'open', value: 'id' } }, require: [], submit: 'auto' },
    ];
    const fields = referencedFields(steps);
    expect([...(fields.get('closed') ?? [])].sort()).toEqual(['id', 'title']);
    expect([...(fields.get('open') ?? [])].sort()).toEqual(['id', 'state']);
    expect(fields.has('label')).toBe(false);
  });
});
