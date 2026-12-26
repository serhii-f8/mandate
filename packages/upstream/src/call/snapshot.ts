// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { LoadedConfiguration } from '@mandate/config';
import { createPolicyEngine, type PolicyEngine } from '@mandate/core';

/** One configuration and its engine, taken once per HTTP request or per process step. */
export interface Snapshot {
  readonly configuration: LoadedConfiguration;
  readonly engine: PolicyEngine;
}

const engines = new WeakMap<LoadedConfiguration, PolicyEngine>();

/** The engine for a configuration, built once per configuration (NFR-6). */
export function snapshotOf(configuration: LoadedConfiguration): Snapshot {
  let engine = engines.get(configuration);
  if (engine === undefined) {
    engine = createPolicyEngine(configuration.policy);
    engines.set(configuration, engine);
  }
  return { configuration, engine };
}
