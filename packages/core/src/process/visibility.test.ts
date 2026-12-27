// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { runVisibleTo, type RunVisibility } from './visibility.js';

const alice: RunVisibility = { subject: 'alice', triggerProcessIds: ['triage.defer'], all: false };
const mine = { starter: { subject: 'alice', groups: [] }, processId: 'release.close' };
const bobs = { starter: { subject: 'bob', groups: [] }, processId: 'triage.defer' };
const nightly = { starter: { subject: 'service-account-ci', groups: [] }, processId: 'triage.defer', trigger: 'nightly' };

describe('PRC-13 TRG-2 who sees a process run', () => {
  it('PRC-13 a run is visible to the one who started it, whatever their roles list now', () => {
    expect(runVisibleTo(alice, mine)).toBe(true);
    expect(runVisibleTo({ ...alice, triggerProcessIds: [] }, mine)).toBe(true);
  });

  it('TRG-2 a run a person started stays that person\'s: listing its process does not open it', () => {
    expect(runVisibleTo(alice, bobs)).toBe(false);
  });

  it('TRG-2 a run a trigger started is visible to callers one of whose roles lists its process, and to nobody else', () => {
    expect(runVisibleTo(alice, nightly)).toBe(true);
    expect(runVisibleTo({ ...alice, triggerProcessIds: ['release.close'] }, nightly)).toBe(false);
    expect(runVisibleTo({ ...alice, triggerProcessIds: [] }, nightly)).toBe(false);
  });

  it('PRC-13 a viewer of the audit log sees every run', () => {
    const viewer: RunVisibility = { subject: 'vera', triggerProcessIds: [], all: true };
    for (const run of [mine, bobs, nightly]) expect(runVisibleTo(viewer, run)).toBe(true);
  });
});
