// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { serviceSubject } from '@mandate/core';
import { loadConfigurationSources, type LoadedConfiguration } from './load.js';
import { processStartCheck } from './process-grant.js';

const YAML = `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - { id: issues.one, connection: tracker, risk: read, description: One., upstream: { method: GET, path: /one }, input_schema: { type: object } }
  - { id: issues.two, connection: tracker, risk: read, description: Two., upstream: { method: GET, path: /two }, input_schema: { type: object } }
roles:
  - { id: full, grants: [{ operation: issues.one }, { operation: issues.two }], processes: [p.both] }
  - { id: half, grants: [{ operation: issues.one }], processes: [p.both] }
  - { id: plain, grants: [{ operation: issues.one }, { operation: issues.two }] }
role_mapping:
  - { group: g-full, roles: [full] }
  - { group: g-half, roles: [half] }
  - { group: g-plain, roles: [plain] }
service_accounts:
  - { client_id: bot, role: full }
processes:
  - id: p.both
    title: Both
    input_schema: { type: object }
    steps:
      - { id: a, call: issues.one }
      - { id: b, call: issues.two }
      - { id: c, call: issues.two }
`;
const loaded = await loadConfigurationSources([{ file: 'config.yaml', text: YAML }]);
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const CONFIG: LoadedConfiguration = loaded.configuration;
const caller = (...groups: string[]) => ({ subject: 'u1', groups });

describe('PRC-3 who may start a process', () => {
  it('allows a role that grants the process and every operation its steps call, and names the role', () => {
    expect(processStartCheck(CONFIG, caller('g-full'), 'p.both')).toEqual({ effect: 'allow', role: 'full', rule: 'role:full/process:p.both' });
  });

  it('a service account starts a process through its role', () => {
    expect(processStartCheck(CONFIG, { subject: serviceSubject('bot'), groups: [] }, 'p.both')).toMatchObject({ effect: 'allow', role: 'full' });
  });

  it('denies a caller whose roles do not grant the process, as no_grant', () => {
    expect(processStartCheck(CONFIG, caller('g-plain'), 'p.both')).toEqual({ effect: 'deny', reason: 'no_grant' });
    expect(processStartCheck(CONFIG, caller(), 'p.both')).toEqual({ effect: 'deny', reason: 'no_grant' });
  });

  it('PRC-3 denies a role that grants the process but not one of its operations as operation_not_granted, naming each missing operation once', () => {
    expect(processStartCheck(CONFIG, caller('g-half'), 'p.both')).toEqual({ effect: 'deny', reason: 'operation_not_granted', role: 'half', missing: ['issues.two'] });
  });

  it('the operations must come from the role that grants the process, not from another role of the caller', () => {
    expect(processStartCheck(CONFIG, caller('g-half', 'g-plain'), 'p.both')).toMatchObject({ effect: 'deny', reason: 'operation_not_granted', role: 'half' });
    expect(processStartCheck(CONFIG, caller('g-half', 'g-full'), 'p.both')).toMatchObject({ effect: 'allow', role: 'full' });
  });

  it('an unknown process is unknown_process', () => {
    expect(processStartCheck(CONFIG, caller('g-full'), 'p.gone')).toEqual({ effect: 'deny', reason: 'unknown_process' });
  });
});
