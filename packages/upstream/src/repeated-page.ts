// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { isDeepStrictEqual } from 'node:util';
import { isCursorPaging, type OperationPaging } from '@mandate/config';

type Page = readonly Readonly<Record<string, unknown>>[];

/**
 * Whether `page` is the page before it again, which is what an upstream that ignores the page number
 * argument answers (PRC-5, RPT-4). Equal pages prove that only when the records of the page differ
 * from one another: a read that asks for no field that tells records apart (`fields: [open]`, to
 * count) gets full pages that look alike and are not the same records. Such a walk goes on to its
 * empty page or to the record limit of its caller.
 */
export function repeatedPage(page: Page, previous: Page | undefined): boolean {
  if (page.length === 0 || previous === undefined || !isDeepStrictEqual(page, previous)) return false;
  return page.every((record, index) => !page.slice(0, index).some((earlier) => isDeepStrictEqual(earlier, record)));
}

/**
 * So many empty pages in a row that each answer a next cursor are a walk that gets nowhere (PRC-5).
 * One such page proves nothing: an upstream may filter a page after it cut it.
 */
export const MAX_EMPTY_CURSOR_PAGES = 5;

export interface PageWalk {
  /** The arguments of the next call: those of the step or source, with the page or the cursor and the page size set over them. */
  args(): Readonly<Record<string, unknown>>;
  /**
   * Takes the page that call answered. `ignored`: the upstream ignored the page it was asked for, or
   * its cursors lead nowhere, so the records read are not the list.
   */
  take(page: { readonly items: Page; readonly nextCursor?: string }): 'more' | 'end' | 'ignored';
}

/**
 * The walk of a paged read, the same for a process step (PRC-5) and a report source (RPT-4). By page
 * number only an empty page ends it: an upstream may cap its pages below the declared size, so a
 * short page says nothing. By cursor (ADR 0099) only a page without a next cursor ends it.
 */
export function pageWalk(paging: Exclude<OperationPaging, 'none'>, base: Readonly<Record<string, unknown>>): PageWalk {
  if (!isCursorPaging(paging)) {
    let number = 1;
    let previous: Page | undefined;
    return {
      args: () => ({ ...base, [paging.pageArg]: number, [paging.pageSizeArg]: paging.pageSize }),
      take({ items }) {
        number += 1;
        const again = repeatedPage(items, previous);
        previous = items;
        if (again) return 'ignored';
        return items.length === 0 ? 'end' : 'more';
      },
    };
  }
  // A cursor in `base` would start the walk inside the list, which would then look complete.
  const first = Object.fromEntries(Object.entries(base).filter(([name]) => name !== paging.cursorArg));
  let cursor: string | undefined;
  // A cursor that comes back is what proves a circle. Equal pages prove nothing here: short pages are
  // normal, and two of one record look alike when the read asks for no field that tells records apart.
  const sent = new Set<string>();
  let empty = 0;
  return {
    args: () => ({ ...first, [paging.pageSizeArg]: paging.pageSize, ...(cursor === undefined ? {} : { [paging.cursorArg]: cursor }) }),
    take({ items, nextCursor }) {
      if (nextCursor === undefined) return 'end';
      empty = items.length === 0 ? empty + 1 : 0;
      if (sent.has(nextCursor) || empty === MAX_EMPTY_CURSOR_PAGES) return 'ignored';
      sent.add(nextCursor);
      cursor = nextCursor;
      return 'more';
    },
  };
}
