#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Usage: node tooling/versioning/release-version.mjs [--tag vX.Y.Z] [--image <ref>]...  (NFR-20, NFR-18)
// Exit 0 prints `VERSION <x.y.z>`; 1 prints one line per place that differs; 2 is a usage error.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectVersions, compare } from './release-version-lib.mjs';

const USAGE = 'usage: release-version.mjs [--tag vX.Y.Z] [--image <ref>]...';

function options() {
  try {
    return parseArgs({ options: { tag: { type: 'string' }, image: { type: 'string', multiple: true } } }).values;
  } catch (error) {
    // parseArgs names what it refuses with a code of this family; anything else is a real failure.
    if (!String(error?.code).startsWith('ERR_PARSE_ARGS_')) throw error;
    console.error(`${error.message}\n${USAGE}`);
    process.exit(2);
  }
}

/** What docker answers, or `none` (with its reason on stderr) when it cannot. */
function docker(...args) {
  const r = spawnSync('docker', args, { encoding: 'utf8' });
  if (r.status === 0) return r.stdout.trim() || 'none';
  console.error(`docker ${args.join(' ')}: ${r.error?.message ?? r.stderr.trim()}`);
  return 'none';
}

const { tag, image = [] } = options();
const versions = collectVersions(fileURLToPath(new URL('../..', import.meta.url)));
for (const ref of image) {
  versions.places.push(
    {
      place: `${ref}:label`,
      found: docker('inspect', '-f', '{{ index .Config.Labels "org.opencontainers.image.version" }}', ref),
    },
    {
      place: `${ref}:PRODUCT_VERSION`,
      found: docker(
        'run',
        '--rm',
        '--entrypoint',
        'node',
        ref,
        '-e',
        "import('@mandate/config').then((m) => console.log(m.PRODUCT_VERSION))",
      ),
    },
  );
}

for (const note of versions.notes) console.error(note);
const differences = compare(versions, { tag });
if (differences.length > 0) {
  console.log(differences.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`VERSION ${versions.expected}`);
}
