// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { documentOf, textOf } from './adf.ts';

const text = (value: string): unknown => ({ type: 'text', text: value });
const br = { type: 'hardBreak' };
const paragraph = (...content: unknown[]): unknown => ({ type: 'paragraph', content });

describe('OPS-5 Atlassian Document Format', () => {
  it('OPS-5 wraps plain text in one paragraph, every line break as a hardBreak and no empty text node', () => {
    expect(documentOf('one')).toEqual({ type: 'doc', version: 1, content: [paragraph(text('one'))] });
    expect(documentOf('a\r\nb\n\n *c* @user\n')).toEqual({ type: 'doc', version: 1, content: [paragraph(text('a'), br, text('b'), br, br, text(' *c* @user'), br)] });
  });

  it('OPS-5 what it wraps reads back as it was', () => {
    for (const value of ['one', 'a\nb\n\nc', '{"type":"mention"}', '\n x']) expect(textOf(documentOf(value))).toBe(value);
  });

  it('OPS-5 reads a description as text: blocks on lines of their own, and the text of mentions, emoji, dates and links', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [text('Title')] },
        paragraph(text('Ask '), { type: 'mention', attrs: { id: 'account-1', text: '@User 1' } }, text(' '), { type: 'emoji', attrs: { shortName: ':smile:' } }, text(' by '), { type: 'date', attrs: { timestamp: '1767225600000' } }),
        { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(text('x'))] }, { type: 'listItem', content: [paragraph(text('y'))] }] },
        paragraph({ type: 'inlineCard', attrs: { url: 'https://jira.example.test/browse/WEB-1' } }, { type: 'status', attrs: { text: 'LATE', color: 'red' } }),
        { type: 'rule' },
        { type: 'unknownBlock', content: [text('still read')] },
      ],
    };
    expect(textOf(doc)).toBe('Title\nAsk @User 1 :smile: by 2026-01-01\nx\ny\nhttps://jira.example.test/browse/WEB-1LATE\n\nstill read');
  });

  it('OPS-5 no description is an empty text; anything that is no document is undefined', () => {
    expect(textOf(null)).toBe('');
    expect(textOf(undefined)).toBe('');
    for (const bad of ['text', 7, [], {}, { type: 'paragraph' }, { type: 'doc', content: 'x' }]) expect(textOf(bad), JSON.stringify(bad)).toBeUndefined();
  });
});
