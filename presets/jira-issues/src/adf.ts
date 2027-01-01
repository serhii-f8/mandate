// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Atlassian Document Format, the form Jira's API version 3 has for a description and a comment: a
 * tree of nodes. Writing wraps plain text and interprets none of it; reading takes the text out.
 */
type Node = Readonly<Record<string, unknown>>;

const INLINE: ReadonlySet<unknown> = new Set(['text', 'hardBreak', 'mention', 'emoji', 'date', 'status', 'inlineCard']);

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** The text as one paragraph, a `hardBreak` for every line break. The format has no empty text node. */
export function documentOf(text: string): unknown {
  const content = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .flatMap((line, i) => [...(i === 0 ? [] : [{ type: 'hardBreak' }]), ...(line === '' ? [] : [{ type: 'text', text: line }])]);
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content }] };
}

function dayOf(timestamp: unknown): string {
  const date = new Date(Number(timestamp));
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function textOfNode(node: unknown): string {
  if (!isNode(node)) return '';
  const attrs = isNode(node.attrs) ? node.attrs : {};
  switch (node.type) {
    case 'text':
      return stringOf(node.text);
    case 'hardBreak':
      return '\n';
    case 'mention':
    case 'status':
      return stringOf(attrs.text);
    case 'emoji':
      return stringOf(attrs.text) || stringOf(attrs.shortName);
    case 'date':
      return dayOf(attrs.timestamp);
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      return stringOf(attrs.url);
    default: {
      if (!Array.isArray(node.content)) return '';
      const children = node.content as unknown[];
      // Inline nodes make one line; every block starts a new one.
      return children.map(textOfNode).join(children.every((c) => isNode(c) && INLINE.has(c.type)) ? '' : '\n');
    }
  }
}

/** The text of a document, '' for none; undefined when the value is no document. */
export function textOf(document: unknown): string | undefined {
  if (document === null || document === undefined) return '';
  if (!isNode(document) || document.type !== 'doc' || !Array.isArray(document.content)) return undefined;
  return textOfNode(document);
}
