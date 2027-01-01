// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * From a milestone's title, which the profile uses, to its number, which GitHub's issue list and its
 * issue update take. GitHub has no lookup by title, so the whole list is read, open and closed, and
 * compared exactly. A title that two milestones have is `ambiguous` and never one of the two (PSET-10).
 */
import type { CodeContext } from '@mandate/connector-sdk';
import { toMilestone } from './issue.js';
import { readWholeList, type WholeList } from './request.js';

export type MilestoneNumbers = { readonly ok: true; readonly numbers: ReadonlyMap<string, number | 'ambiguous'> } | Extract<WholeList, { ok: false }>;

export async function milestoneNumbers(ctx: CodeContext, base: string): Promise<MilestoneNumbers> {
  const list = await readWholeList(ctx, `${base}/milestones`, { state: 'all' });
  if (!list.ok) return list;
  const numbers = new Map<string, number | 'ambiguous'>();
  for (const raw of list.entries) {
    const milestone = toMilestone(raw);
    if (milestone === undefined) return { ok: false, why: 'invalid' };
    const number = Number(milestone.id);
    const known = numbers.get(milestone.title);
    // The list may move while it is read: the same milestone on two pages is one milestone.
    numbers.set(milestone.title, known === undefined || known === number ? number : 'ambiguous');
  }
  return { ok: true, numbers };
}
