// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { servedTitle } from './tool-title.js';

describe('MCP-12 the title of a tool', () => {
  it.each([
    ['no title', undefined, 'catalog.search_products', 'Catalog search products'],
    ['a title of spaces', ' ', 'catalog.search_products', 'Catalog search products'],
    ['a title of control characters', '\u0000', 'catalog.search_products', 'Catalog search products'],
    ['a title of both', ' \u0000\t\u0085', 'catalog.search_products', 'Catalog search products'],
    ['a configured title', 'Find products', 'catalog.search_products', 'Find products'],
    ['an ID of one segment', undefined, 'search', 'Search'],
    ['an ID with a prefix', undefined, 'eu_catalog.search_products', 'Eu catalog search products'],
    ['separators in a row', undefined, 'catalog.search__products', 'Catalog search products'],
  ])('MCP-12 a title is the configured one, else the ID read as words: %s', (_case, configured, id, title) => {
    expect(servedTitle(configured, id)).toBe(title);
  });
});
