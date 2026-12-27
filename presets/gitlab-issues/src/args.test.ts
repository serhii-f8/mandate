// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { hasNoQuickAction, isMilestoneTitle, isTitle, isScope, parseCommentArgs, parseGetManyArgs, parseMilestoneArgs, parseSearchArgs } from './args.ts';

const F = { scope: '42', fields: ['id'] };

describe('OPS-5 GitLab preset arguments', () => {
  it('POL-2 a scope is a numeric project ID or a full project path, and nothing that could leave the project segment of a path', () => {
    for (const good of ['1', '42', 'acme/website', 'acme/sub.group/web-site_2', 'Acme/Website']) expect(isScope(good), good).toBe(true);
    for (const bad of ['', '0', '042', 'website', 'acme/', '/acme', 'acme//website', 'acme/../x', '../x', 'acme/.hidden', 'acme/-x', 'acme/web site', 'acme/web%2Fsite', 'acme/web?x', 'acme/web#x', 'a'.repeat(200) + '/' + 'b'.repeat(60), 42, null, undefined]) {
      expect(isScope(bad), String(bad)).toBe(false);
    }
  });

  it('NFR-19 open maps to GitLab\'s issue states: true is opened, false is closed, left out is every state', () => {
    expect(parseSearchArgs(F)).toEqual({ scope: '42', pageSize: 20 });
    expect(parseSearchArgs({ ...F, open: true }).state).toBe('opened');
    expect(parseSearchArgs({ ...F, open: false }).state).toBe('closed');
    expect(parseSearchArgs({ ...F, state: 'opened' }).state).toBe('opened');
    expect(parseSearchArgs({ ...F, state: 'closed' }).state).toBe('closed');
    expect(parseSearchArgs({ ...F, state: 'all' }).state).toBeUndefined();
    // The same thing said twice is not a contradiction.
    expect(parseSearchArgs({ ...F, state: 'opened', open: true }).state).toBe('opened');
    expect(parseSearchArgs({ ...F, state: 'closed', open: false }).state).toBe('closed');
  });

  it.each([
    [{ state: 'closed', open: true }],
    [{ state: 'opened', open: false }],
    [{ state: 'all', open: true }],
    [{ state: 'all', open: false }],
  ])('NFR-19 a state and an open that contradict each other are refused: %j', (pair) => {
    expect(() => parseSearchArgs({ ...F, ...pair })).toThrow(TypeError);
  });

  it('NFR-19 open maps to GitLab\'s milestone states: true is active, false is closed; a contradiction is refused', () => {
    expect(parseMilestoneArgs(F)).toEqual({ scope: '42', pageSize: 20 });
    expect(parseMilestoneArgs({ ...F, open: true }).state).toBe('active');
    expect(parseMilestoneArgs({ ...F, open: false }).state).toBe('closed');
    expect(parseMilestoneArgs({ ...F, state: 'active', open: true }).state).toBe('active');
    expect(() => parseMilestoneArgs({ ...F, state: 'active', open: false })).toThrow(TypeError);
    expect(() => parseMilestoneArgs({ ...F, state: 'closed', open: true })).toThrow(TypeError);
    expect(() => parseMilestoneArgs({ ...F, state: 'all' })).toThrow(TypeError);
    expect(parseMilestoneArgs({ ...F, ids: ['2', '1'], page: 3, page_size: 100 })).toEqual({ scope: '42', ids: ['2', '1'], page: 3, pageSize: 100 });
  });

  it('OPS-5 search arguments are narrowed: names, sizes and pages', () => {
    expect(parseSearchArgs({ ...F, q: 'footer', labels: ['bug', 'docs'], milestone: '1.0', ids: ['7'], page: 2, page_size: 100 })).toEqual({
      scope: '42',
      q: 'footer',
      labels: ['bug', 'docs'],
      milestone: '1.0',
      ids: ['7'],
      page: 2,
      pageSize: 100,
    });
    for (const bad of [
      { scope: undefined },
      { fields: [] },
      { q: '' },
      { labels: [] },
      { labels: ['a,b'] },
      { labels: ['bug', 'bug'] },
      { labels: Array.from({ length: 11 }, (_, i) => `l${String(i)}`) },
      { q: 'x'.repeat(256) },
      { milestone: '' },
      { milestone: 'two\nlines' },
      { ids: [] },
      { ids: [7] },
      { ids: ['07'] },
      { ids: ['7', '7'] },
      { ids: Array.from({ length: 101 }, (_, i) => String(i + 1)) },
      { page: 0 },
      { page_size: 101 },
      { page_size: 1.5 },
      { open: 'true' },
      { state: 'open' },
      { extra: 1 },
    ]) {
      expect(() => parseSearchArgs({ ...F, ...bad }), JSON.stringify(bad)).toThrow(TypeError);
    }
  });

  it('PSET-5 the words GitLab reads as a filter of its own are not a milestone title or a label name to search by, in any letter case', () => {
    for (const word of ['None', 'none', 'ANY', 'Upcoming', 'started']) {
      expect(isMilestoneTitle(word), word).toBe(false);
      expect(() => parseSearchArgs({ ...F, milestone: word }), word).toThrow(TypeError);
    }
    for (const word of ['None', 'any']) expect(() => parseSearchArgs({ ...F, labels: [word] }), word).toThrow(TypeError);
    expect(parseSearchArgs({ ...F, milestone: 'Anything', labels: ['nonesuch'] })).toMatchObject({ milestone: 'Anything', labels: ['nonesuch'] });
  });

  it('OPS-5 the limits are inclusive: ten labels and a q of 255 characters are taken', () => {
    const labels = Array.from({ length: 10 }, (_, i) => `l${String(i)}`);
    expect(parseSearchArgs({ ...F, labels, q: 'x'.repeat(255) })).toMatchObject({ labels, q: 'x'.repeat(255) });
  });

  it('PSET-10 a title to write has no space at either end: GitLab strips it', () => {
    for (const good of ['Fix footer', 'Fix  footer', 'x', 'Fix footer\u00a0']) expect(isTitle(good), JSON.stringify(good)).toBe(true);
    for (const bad of ['Fix footer ', ' Fix footer', ' ', '', 'two\nlines', 'tab\tin', 'x'.repeat(256), 7]) expect(isTitle(bad), JSON.stringify(bad)).toBe(false);
  });

  it('OPS-5 get_many needs its ids', () => {
    expect(parseGetManyArgs({ ...F, ids: ['9', '7'] })).toEqual({ scope: '42', ids: ['9', '7'] });
    expect(() => parseGetManyArgs(F)).toThrow(TypeError);
    expect(() => parseGetManyArgs({ fields: ['id'], ids: ['7'] })).toThrow(TypeError);
    expect(() => parseGetManyArgs({ ...F, ids: ['7'], page: 1 })).toThrow(TypeError);
  });

  it('SEC-5 PSET-5 a comment in which a line starts with a slash is refused: GitLab would run it as a quick action', () => {
    expect(parseCommentArgs({ scope: 'acme/website', id: '7', body: 'Reproduced.\nSee /etc/hosts' })).toEqual({ scope: 'acme/website', id: '7', body: 'Reproduced.\nSee /etc/hosts' });
    for (const body of ['/close', 'Done.\n/close', 'Done.\r\n/assign me', 'Done.\r/label ~bug', 'Done.\n  /reopen', '\t/promote']) {
      expect(hasNoQuickAction(body), JSON.stringify(body)).toBe(false);
      expect(() => parseCommentArgs({ scope: '42', id: '7', body }), JSON.stringify(body)).toThrow(TypeError);
    }
    for (const bad of [{ id: 7 }, { id: '0' }, { body: '' }, { body: 'x'.repeat(65_536) }, { scope: 'website' }, { internal: true }]) {
      expect(() => parseCommentArgs({ scope: '42', id: '7', body: 'x', ...bad }), JSON.stringify(bad)).toThrow(TypeError);
    }
  });
});
