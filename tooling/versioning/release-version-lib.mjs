// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Every place the product version is written, and whether they agree (NFR-20, NFR-18).
// Node built-ins only: a publishing workflow runs this without an install.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SEMVER = /^\d+\.\d+\.\d+$/;
const COMPOSE = 'deploy/docker-compose.yml';

/**
 * @typedef {{ place: string, found: string }} Place
 * @typedef {{ expected: string, places: Place[], changelog: { released: string, unreleased: boolean }, notes: string[] }} Versions
 */

/**
 * `expected` is the root package version; `places` are what has to equal it. A place that holds no
 * version is `none`, never left out; only a Compose default tag that is not written yet is skipped,
 * with a note.
 *
 * @param {string} root
 * @returns {Versions}
 */
export function collectVersions(root) {
  const read = (/** @type {string} */ path) => readFileSync(join(root, path), 'utf8');
  const first = (/** @type {string} */ text, /** @type {RegExp} */ re) => re.exec(text)?.[1];

  const expected = String(JSON.parse(read('package.json')).version ?? 'none');
  const product = 'packages/config/src/product-version.ts';
  const places = [
    { place: product, found: first(read(product), /^export const PRODUCT_VERSION = '([^']*)';/m) ?? 'none' },
    { place: 'deploy/Dockerfile', found: first(read('deploy/Dockerfile'), /^ARG MANDATE_VERSION=(\S+)$/m) ?? 'none' },
  ];

  const notes = [];
  const compose = read(COMPOSE);
  for (const variable of ['MANDATE_IMAGE_API', 'MANDATE_IMAGE_WORKER']) {
    const tag = first(compose, new RegExp(`^\\s*image:\\s*\\$\\{${variable}:-[^}\\s]*:([^:/}\\s]+)\\}`, 'm'));
    if (tag === undefined) notes.push(`${COMPOSE} has no ${variable} default tag; skipped`);
    else places.push({ place: `${COMPOSE}:${variable}`, found: tag });
  }

  const changelog = read('CHANGELOG.md');
  const released = /^## (\d+\.\d+\.\d+)(?=\s|$)/m.exec(changelog);
  const above = changelog.slice(0, released?.index ?? changelog.length);
  return {
    expected,
    places,
    changelog: { released: released?.[1] ?? 'none', unreleased: /^## Unreleased\s*$/m.test(above) },
    notes,
  };
}

/** True when both are x.y.z and `a` is the earlier one. */
function lower(/** @type {string} */ a, /** @type {string} */ b) {
  if (!SEMVER.test(a) || !SEMVER.test(b)) return false;
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] < y[i];
}

/**
 * One line per place that differs, `<place> <found> != <expected>`; none when they agree. Without a
 * tag the changelog may still be one release behind under `## Unreleased`; with a tag it may not.
 *
 * @param {Versions} versions
 * @param {{ tag?: string }} [options]
 * @returns {string[]}
 */
export function compare({ expected, places, changelog }, { tag } = {}) {
  const lines = SEMVER.test(expected) ? [] : [`package.json ${expected} != x.y.z`];
  const differs = (/** @type {string} */ place, /** @type {string} */ found, want = expected) => {
    if (found !== want) lines.push(`${place} ${found || 'none'} != ${want}`);
  };
  for (const { place, found } of places) differs(place, found);
  const { released, unreleased } = changelog;
  if (!(tag === undefined && unreleased && lower(released, expected))) differs('CHANGELOG.md', released);
  if (tag !== undefined) differs('tag', tag, `v${expected}`);
  return lines;
}
