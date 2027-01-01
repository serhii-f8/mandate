// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { developmentSecrets, developmentSecretsWarning } from './development-secrets.js';

const base64 = (text: string): string => Buffer.from(text).toString('base64');
const randomKey = (): string => randomBytes(32).toString('base64');

// Made up here, with the marker; none is a default the repository ships.
const MARKED_PASSWORD = 'dev-only-made-up-password';
const MARKED_KEY = base64('dev-only-made-up-key-of-32-bytes');
const MARKED_CLIENT_SECRET = 'dev-only-made-up-client-secret';

const real = () => ({
  databaseUrl: `postgres://mandate:${randomBytes(16).toString('hex')}@db:5432/mandate`,
  masterKeys: `1:${randomKey()}`,
  temporalKeys: `1:${randomKey()}`,
  webClientSecret: randomBytes(16).toString('hex'),
});
const marked = {
  databaseUrl: `postgres://mandate:${MARKED_PASSWORD}@db:5432/mandate`,
  masterKeys: `1:${MARKED_KEY}`,
  temporalKeys: `1:${MARKED_KEY}`,
  webClientSecret: MARKED_CLIENT_SECRET,
};

describe('NFR-22 development secrets', () => {
  it('NFR-22 each of the four values is recognised by its marker, plain, in a database address and inside a key list', () => {
    expect(developmentSecrets({ ...real(), databaseUrl: marked.databaseUrl })).toEqual(['DATABASE_URL']);
    expect(developmentSecrets({ ...real(), masterKeys: marked.masterKeys })).toEqual(['MANDATE_MASTER_KEYS']);
    expect(developmentSecrets({ ...real(), temporalKeys: marked.temporalKeys })).toEqual(['MANDATE_TEMPORAL_KEYS']);
    expect(developmentSecrets({ ...real(), webClientSecret: marked.webClientSecret })).toEqual(['OIDC_WEB_CLIENT_SECRET']);
    // A percent-encoded password is the same password.
    expect(developmentSecrets({ ...real(), databaseUrl: 'postgresql://mandate:dev%2Donly%2Dmade-up@db/mandate' })).toEqual(['DATABASE_URL']);
    // Any key of the list: an old development key kept beside a real one still opens what it sealed.
    expect(developmentSecrets({ ...real(), masterKeys: `1:${MARKED_KEY}, 2:${randomKey()}` })).toEqual(['MANDATE_MASTER_KEYS']);
    expect(developmentSecrets({ ...real(), temporalKeys: `1:${randomKey()},2:${MARKED_KEY}` })).toEqual(['MANDATE_TEMPORAL_KEYS']);
  });

  it('NFR-22 a random value, a second key beside a real one, an address without a password and an undecodable key are not', () => {
    expect(developmentSecrets(real())).toEqual([]);
    expect(developmentSecrets({ ...real(), masterKeys: `1:${randomKey()},2:${randomKey()}` })).toEqual([]);
    // The marker outside the password (here the user and the database name) is no secret.
    expect(developmentSecrets({ ...real(), databaseUrl: 'postgres://dev-only-user@db:5432/dev-only-database' })).toEqual([]);
    expect(developmentSecrets({ ...real(), masterKeys: '1:%%%,2', temporalKeys: '' })).toEqual([]);
    // Neither an address nor a percent-encoding that cannot be read stops the start here.
    expect(developmentSecrets({ ...real(), databaseUrl: 'postgres://[' })).toEqual([]);
    expect(developmentSecrets({ ...real(), databaseUrl: 'postgres://mandate:100%zz@db/mandate' })).toEqual([]);
    // The worker has no page login.
    const { databaseUrl, masterKeys, temporalKeys } = real();
    expect(developmentSecrets({ databaseUrl, masterKeys, temporalKeys })).toEqual([]);
  });

  it('NFR-22 a password is found where the driver reads it: also as a parameter, and with a socket address', () => {
    const secretsOf = (databaseUrl: string): readonly string[] => developmentSecrets({ ...real(), databaseUrl });
    for (const databaseUrl of [
      `postgres://m@db/mandate?password=${MARKED_PASSWORD}`,
      'postgres://m@db/mandate?sslmode=disable&password=dev%2Donly%2Dmade-up',
      // No host: a Unix socket. `URL` refuses the first form and the driver does not.
      `postgres://m:${MARKED_PASSWORD}@/mandate?host=/var/run/postgresql`,
      `postgres://m@/mandate?host=/var/run/postgresql&password=${MARKED_PASSWORD}`,
      `postgres:///mandate?host=/var/run/postgresql&user=m&password=${MARKED_PASSWORD}`,
      // The parameter wins over the password before the host, and the last of two parameters over the first.
      `postgres://m:made-up@db/mandate?password=${MARKED_PASSWORD}`,
      `postgres://m@db/mandate?password=made-up&password=${MARKED_PASSWORD}`,
      // An empty parameter does not.
      `postgres://m:${MARKED_PASSWORD}@db/mandate?password=`,
    ]) {
      expect(secretsOf(databaseUrl), databaseUrl).toEqual(['DATABASE_URL']);
    }
    for (const databaseUrl of [
      'postgres://m@db/mandate?password=made-up',
      'postgres://m:made-up@/mandate?host=/var/run/postgresql',
      'postgres://m@/mandate?host=/var/run/postgresql&password=made-up',
      'postgres://m:100%zz@/mandate?host=/var/run/postgresql',
      // The marker in another parameter is no password, and a password that is not used is not in use.
      'postgres://m:made-up@/mandate?host=/var/run/postgresql&application_name=dev-only-name',
      `postgres://m:${MARKED_PASSWORD}@db/mandate?password=made-up`,
    ]) {
      expect(secretsOf(databaseUrl), databaseUrl).toEqual([]);
    }
  });

  it('NFR-22 SEC-3 the answer holds names, never a value', () => {
    const names = developmentSecrets(marked);
    expect(names).toEqual(['DATABASE_URL', 'MANDATE_MASTER_KEYS', 'MANDATE_TEMPORAL_KEYS', 'OIDC_WEB_CLIENT_SECRET']);
    expect(developmentSecretsWarning(names)).toBe(
      'development secrets in use: DATABASE_URL, MANDATE_MASTER_KEYS, MANDATE_TEMPORAL_KEYS, OIDC_WEB_CLIENT_SECRET. Not for real data.',
    );
  });
});
