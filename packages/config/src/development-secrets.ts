// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Recognises the development secrets the repository ships (NFR-22). Every shipped default carries
 * the marker, so no list of values exists here to fall behind them. Nothing here throws: whether a
 * value is usable at all is checked where it is used.
 */
const MARKER = 'dev-only-';

export interface SecretValues {
  readonly databaseUrl: string;
  /** Raw `MANDATE_MASTER_KEYS`: `<version>:<base64>[,...]`. */
  readonly masterKeys: string;
  /** Raw `MANDATE_TEMPORAL_KEYS`, of the same form. */
  readonly temporalKeys: string;
  /** Only `api` has one. */
  readonly webClientSecret?: string;
}

/** The names of the variables whose value carries the marker; a value never leaves this function (SEC-3). */
export function developmentSecrets(values: SecretValues): readonly string[] {
  const names: string[] = [];
  if (databasePassword(values.databaseUrl).includes(MARKER)) names.push('DATABASE_URL');
  if (anyKeyMarked(values.masterKeys)) names.push('MANDATE_MASTER_KEYS');
  if (anyKeyMarked(values.temporalKeys)) names.push('MANDATE_TEMPORAL_KEYS');
  if (values.webClientSecret?.includes(MARKER) === true) names.push('OIDC_WEB_CLIENT_SECRET');
  return names;
}

/** The one line `api` and `worker` log at start when `names` is not empty. */
export function developmentSecretsWarning(names: readonly string[]): string {
  return `development secrets in use: ${names.join(', ')}. Not for real data.`;
}

/**
 * The password the database driver would use (`parse` of `pg-connection-string`): the parameter
 * `password` before the one in front of the host, and the last of several parameters.
 */
function databasePassword(databaseUrl: string): string {
  const url = databaseAddress(databaseUrl);
  if (url === undefined) return '';
  const parameter = url.searchParams.getAll('password').at(-1);
  if (parameter !== undefined && parameter !== '') return parameter;
  try {
    return decodeURIComponent(url.password);
  } catch (error) {
    // A lone `%`: the password is looked at as it is written.
    if (error instanceof URIError) return url.password;
    throw error;
  }
}

/** `user:password@/database` has no host (a Unix socket), which `URL` refuses; the driver puts one in, and so does this. */
function databaseAddress(databaseUrl: string): URL | undefined {
  const address = URL.canParse(databaseUrl) ? databaseUrl : databaseUrl.replace('@/', '@socket/');
  return URL.canParse(address) ? new URL(address) : undefined;
}

/** Any key of the list: an older one still opens what was sealed under it. */
function anyKeyMarked(keys: string): boolean {
  return keys.split(',').some((entry) => {
    const encoded = entry.slice(entry.indexOf(':') + 1);
    // Lenient: text that is not base64 decodes to bytes without the marker.
    return Buffer.from(encoded, 'base64').toString('latin1').includes(MARKER);
  });
}
