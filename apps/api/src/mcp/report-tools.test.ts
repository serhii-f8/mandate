// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ReportBlockResult } from '@mandate/core';
import { reportAnswer } from './report-tools.js';

const lines = (...blocks: ReportBlockResult[]): string[] => {
  const answer = reportAnswer({ id: 'r', title: 'R', complete: true, blocks }, new URL('https://mandate.example.test'));
  return (answer.content[0] as { text: string }).text.split('\n').slice(1, -1);
};

describe('RPT-6 the text of a report tool', () => {
  it('RPT-3 an average says over how many records it is; one over none is no number, never a zero', () => {
    expect(
      lines(
        { kind: 'stat', title: 'Time', value: 61.5, counted: 2, skipped: 1, complete: true },
        { kind: 'stat', title: 'Whole', value: 4, counted: 3, complete: true },
        { kind: 'stat', title: 'Nothing', value: 0, counted: 0, skipped: 2, complete: true },
        { kind: 'stat', title: 'Cut', value: 9, counted: 5, complete: false, read: 5000 },
      ),
    ).toEqual([
      'Time: 61.5 (average over 2 records; 1 without a number left out)',
      'Whole: 4 (average over 3 records)',
      'Nothing: no number (average over 0 records; 2 without a number left out)',
      'Cut: 9 (first 5000 records only; average over 5 records)',
    ]);
  });

  it('RPT-3 a count and a sum read as before', () => {
    expect(lines({ kind: 'stat', title: 'Issues', value: 12, complete: true }, { kind: 'stat', title: 'Points', value: 30, skipped: 2, complete: true })).toEqual(['Issues: 12', 'Points: 30 (2 without a number left out)']);
  });
});
