// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { guardSources } from './execution-guard.js';
import type { ProcessDefinition, ProcessPredicate, ProcessStep } from './model.js';

const step = (id: string, rest: Partial<ProcessStep> = {}): ProcessStep => ({ id, call: 'op', args: {}, require: [], submit: 'manual', ...rest });
const requires = (...require: ProcessPredicate[]): Partial<ProcessStep> => ({ require: [{ code: 'c', require }] });
const process = (...steps: ProcessStep[]): ProcessDefinition => ({ id: 'p', title: 'P', inputSchema: {}, steps });

describe('PRC-15 guardSources', () => {
  it('PRC-15 names the read a requirement takes items, a count or one value from', () => {
    const definition = process(
      step('open'),
      step('all'),
      step('one'),
      step('a', requires({ in: { input: 'i' }, of: { from: 'open', items: 'id' } })),
      step('b', requires({ equals: [{ from: 'all', count: true }, { value: 0 }] })),
      step('c', requires({ present: { from: 'one', value: 'id' } })),
    );
    expect(guardSources(definition, 3)).toEqual([0]);
    expect(guardSources(definition, 4)).toEqual([1]);
    expect(guardSources(definition, 5)).toEqual([2]);
  });

  it('PRC-15 names the wait_until step whose record a requirement refers to', () => {
    const definition = process(
      step('ready', { poll: { everySeconds: 60, timeoutSeconds: 600 }, ...requires({ present: { from: 'ready', value: 'id' } }) }),
      step('close', requires({ equals: [{ from: 'ready', value: 'state' }, { value: 'done' }] })),
    );
    expect(guardSources(definition, 1)).toEqual([0]);
  });

  it('PRC-15 names nothing for the targets an earlier write wrote', () => {
    const definition = process(step('label', { submit: 'auto' }), step('close', requires({ present: { from: 'label', targets: 'written' } })));
    expect(guardSources(definition, 1)).toEqual([]);
  });

  it('PRC-15 names nothing for a step without require, whatever its arguments take', () => {
    const definition = process(step('open'), step('close', { args: { ids: { from: 'open', items: 'id' } } }));
    expect(guardSources(definition, 1)).toEqual([]);
  });

  it('PRC-15 names both reads of one requirement, ascending and once each', () => {
    const definition = process(
      step('first'),
      step('second'),
      step(
        'close',
        requires(
          { equals: [{ from: 'second', count: true }, { from: 'first', count: true }] },
          { present: { from: 'second', value: 'id' } },
        ),
      ),
    );
    expect(guardSources(definition, 2)).toEqual([0, 1]);
  });

  it('PRC-15 names nothing for a wait step that reads nothing, and nothing out of range', () => {
    const bare: ProcessStep = { id: 'pause', args: {}, require: [], submit: 'manual', wait: { seconds: 5 } };
    const definition = process(bare, step('close', requires({ present: { from: 'pause', value: 'id' } })));
    expect(guardSources(definition, 1)).toEqual([]);
    expect(guardSources(definition, 2)).toEqual([]);
    expect(guardSources(definition, -1)).toEqual([]);
  });
});
