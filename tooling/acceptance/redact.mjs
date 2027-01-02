// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// A filter, stdin to stdout, that masks the values of the environment variables named as arguments
// (SEC-3): what a live run of scripts/acceptance/trackers.sh prints and keeps.
// Usage: node tooling/acceptance/redact.mjs <NAME>...
// Also masked: a value as it travels in a URL, the host of a value that is an address, and the basic
// header of JIRA_SANDBOX_EMAIL and JIRA_SANDBOX_TOKEN.
import { once } from 'node:events';
import { createInterface } from 'node:readline';

// Ctrl-C reaches the whole pipeline: read on, so the script can still clean up and say so.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => {});

const values = process.argv.slice(2).flatMap((name) => {
  const value = process.env[name];
  if (value === undefined || value === '') return [];
  const host = URL.canParse(value) ? new URL(value).host : '';
  return [value, value.replace(/\/+$/, ''), encodeURIComponent(value), host];
});
const { JIRA_SANDBOX_EMAIL: email, JIRA_SANDBOX_TOKEN: token } = process.env;
if (email && token) values.push(Buffer.from(`${email}:${token}`).toString('base64'));
// The longest first, so that a value inside another does not leave the rest of that one.
const secrets = [...new Set(values.filter((v) => v !== ''))].sort((a, b) => b.length - a.length);

// By line: a value cut by a chunk of the pipe would pass.
for await (const line of createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })) {
  const masked = secrets.reduce((text, secret) => text.replaceAll(secret, '***'), line);
  if (!process.stdout.write(`${masked}\n`)) await once(process.stdout, 'drain');
}
