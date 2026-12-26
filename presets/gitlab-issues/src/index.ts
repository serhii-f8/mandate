// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code module of the GitLab issues preset (`mandate.code`, OPS-5): the one writer a mapping cannot
 * express. The SDK is imported as types only, so the built module needs nothing but its own files.
 */
import type { PresetModule } from '@mandate/connector-sdk';
import { setState } from './state.js';

export default {
  operations: {
    set_state: { kind: 'write', write: setState },
  },
} satisfies PresetModule;
