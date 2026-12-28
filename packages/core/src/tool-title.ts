// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** The title a tool is served with (MCP-12). */

/** An ID read as words: `catalog.search_products` is "Catalog search products". */
export function titleFromId(id: string): string {
  const words = id.replace(/[._]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The configured title when a reader would see any of it, else the ID read as words: white space, control and format characters show nothing. */
export function servedTitle(configured: string | undefined, id: string): string {
  return configured !== undefined && /[^\s\p{Cc}\p{Cf}]/u.test(configured) ? configured : titleFromId(id);
}
