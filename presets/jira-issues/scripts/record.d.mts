// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** What the unit test of the scrub rule imports; running the script records, importing it does nothing. */
export function createScrubber(input: { readonly site: string; readonly email: string; readonly token: string }): (value: unknown) => unknown;
