// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { developmentSecrets } from '../../packages/config/src/development-secrets.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

const compose = parse(read('deploy/docker-compose.yml'), { merge: true }) as {
  services: Record<string, { environment?: Record<string, string> }>;
};
const example = new Map(
  [...read('.env.example').matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((match) => [match[1] ?? '', match[2] ?? '']),
);

/** What `service` gets for `name`: each `${VARIABLE:-default}` of the Compose file replaced by `pick`. */
function resolved(service: string, name: string, pick: (variable: string, fallback: string) => string): string {
  const raw = compose.services[service]?.environment?.[name];
  if (raw === undefined) throw new Error(`deploy/docker-compose.yml: ${service} sets no ${name}`);
  return raw.replace(/\$\{([A-Z0-9_]+):-([^}]*)\}/g, (_all, variable: string, fallback: string) => pick(variable, fallback));
}

const SOURCES: readonly [string, (variable: string, fallback: string) => string][] = [
  ['deploy/docker-compose.yml', (_variable, fallback) => fallback],
  [
    '.env.example',
    (variable) => {
      const value = example.get(variable);
      if (value === undefined) throw new Error(`.env.example: no ${variable}`);
      return value;
    },
  ],
];

// Only names are compared, so a failure prints no value (SEC-3).
describe('NFR-22 the shipped defaults carry the marker', () => {
  it('NFR-22 every default that .env.example and deploy/docker-compose.yml ship for these four variables is recognised', () => {
    for (const [file, pick] of SOURCES) {
      const common = (service: string) => ({
        databaseUrl: resolved(service, 'DATABASE_URL', pick),
        masterKeys: resolved(service, 'MANDATE_MASTER_KEYS', pick),
        temporalKeys: resolved(service, 'MANDATE_TEMPORAL_KEYS', pick),
      });
      expect(developmentSecrets({ ...common('api'), webClientSecret: resolved('api', 'OIDC_WEB_CLIENT_SECRET', pick) }), `${file}: api`).toEqual([
        'DATABASE_URL',
        'MANDATE_MASTER_KEYS',
        'MANDATE_TEMPORAL_KEYS',
        'OIDC_WEB_CLIENT_SECRET',
      ]);
      expect(developmentSecrets(common('worker')), `${file}: worker`).toEqual(['DATABASE_URL', 'MANDATE_MASTER_KEYS', 'MANDATE_TEMPORAL_KEYS']);
    }
  });
});
