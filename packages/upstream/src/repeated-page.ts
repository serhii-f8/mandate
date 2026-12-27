// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { isDeepStrictEqual } from 'node:util';

type Page = readonly Readonly<Record<string, unknown>>[];

/**
 * Whether `page` is the page before it again, which is what an upstream that ignores the page
 * argument answers (PRC-5, RPT-4). Equal pages prove that only when the records of the page differ
 * from one another: a read that asks for no field that tells records apart (`fields: [open]`, to
 * count) gets full pages that look alike and are not the same records. Such a walk goes on to its
 * empty page or to the record limit of its caller.
 */
export function repeatedPage(page: Page, previous: Page | undefined): boolean {
  if (page.length === 0 || previous === undefined || !isDeepStrictEqual(page, previous)) return false;
  return page.every((record, index) => !page.slice(0, index).some((earlier) => isDeepStrictEqual(earlier, record)));
}
