// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROCESS_ENDED_TEXT } from './texts.js';

describe('PRC-7 the sentence for a step of an ended run', () => {
  it('PRC-7 is the same in the api and in the views, which cannot import each other', () => {
    const source = readFileSync(new URL('../../../../packages/widgets/src/components/RunSection.tsx', import.meta.url), 'utf8');
    expect(/export const RUN_ENDED_TEXT = '([^']+)';/.exec(source)?.[1]).toBe(PROCESS_ENDED_TEXT);
  });
});
