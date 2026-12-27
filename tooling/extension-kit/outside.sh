#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Proof of EXT-5: a preset package is written and accepted outside this repository, with nothing of
# the platform but the two packages an extension installs.
#   packed            the connector SDK and the extension kit pack into tarballs; neither names a
#                     workspace range, and the kit depends on no platform package but the SDK;
#   installed         the two tarballs install in an empty directory outside the repository;
#   init              `mandate-kit init` writes a new package there;
#   check-accepts     its dependencies install, and `mandate-kit check` accepts it: the manifest, the
#                     schemas, the load through the bundled loader, then its own typecheck and tests;
#   content           `mandate-kit init --content` writes a package of a process and a report; the check
#                     accepts its form and says what it skipped, and bound to a preset that lacks the
#                     operations it calls (`--with`) it is refused by the bundled loader;
#   check-refuses     an input schema left open is refused, and the package's scripts are not run.
# Nothing is published: the tarballs stay in a temporary directory that is removed on exit.
# Needs: node, npm, pnpm, network access to the npm registry for third-party packages, and `pnpm build`.
# Prints one PASS/FAIL line per check and `# RESULT: PASS|FAIL`; exits non-zero if any fails.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
(($# == 0)) || { echo "usage: $0" >&2; exit 2; }
FAILED=0
pass() { echo "PASS $1${2:+ — $2}"; }
fail() { echo "FAIL $1${2:+ — $2}"; FAILED=1; }
result() {
  if [[ "$FAILED" == 0 ]]; then echo "# RESULT: PASS"; else echo "# RESULT: FAIL"; fi
  exit "$FAILED"
}

[[ -f "$REPO/packages/extension-kit/dist/cli.js" && -f "$REPO/packages/connector-sdk/dist/index.js" ]] || { echo 'run "pnpm build" first' >&2; exit 2; }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
# The directory must not be inside the repository, or a package there could find the workspace.
case "$WORK/" in "$REPO"/*) echo "the temporary directory is inside the repository" >&2; exit 2 ;; esac
mkdir "$WORK/tarballs"

# ---- packed ----------------------------------------------------------------------------------------
(cd "$REPO/packages/connector-sdk" && pnpm pack --pack-destination "$WORK/tarballs" >"$WORK/pack.log" 2>&1) &&
  (cd "$REPO/packages/extension-kit" && pnpm pack --pack-destination "$WORK/tarballs" >>"$WORK/pack.log" 2>&1) || { fail packed "pnpm pack failed"; tail -20 "$WORK/pack.log"; result; }
SDK_TGZ="$(ls "$WORK"/tarballs/mandate-connector-sdk-*.tgz)"
KIT_TGZ="$(ls "$WORK"/tarballs/mandate-extension-kit-*.tgz)"
manifest() { tar -xOf "$1" package/package.json; }
kit_deps="$(manifest "$KIT_TGZ" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const p=JSON.parse(s);console.log(Object.keys(p.dependencies??{}).filter((n)=>n.startsWith("@mandate/")).join(","))})')"
kit_files="$(tar -tf "$KIT_TGZ" | grep -cE '^package/(dist/(index|cli)\.js|dist/THIRD-PARTY-NOTICES\.txt|dist/types/extension-kit/src/index\.d\.ts|template/(package\.json|preset\.yaml|test/contract\.unit\.test\.ts|docs/presets\.md))$' || true)"
if ! manifest "$KIT_TGZ" | grep -q 'workspace:' && ! manifest "$SDK_TGZ" | grep -q 'workspace:' && [[ "$kit_deps" == "@mandate/connector-sdk" && "$kit_files" == 8 ]] &&
  ! manifest "$KIT_TGZ" | grep -q '"private"' && ! manifest "$SDK_TGZ" | grep -q '"private"'; then
  pass packed "$(basename "$SDK_TGZ") and $(basename "$KIT_TGZ") ($(du -k "$KIT_TGZ" | cut -f1) KiB); no workspace range; the kit's only platform dependency is $kit_deps"
else
  fail packed "platform dependencies of the kit: '$kit_deps'; expected files found: $kit_files of 8"; manifest "$KIT_TGZ" | head -40; result
fi

# ---- installed and init ----------------------------------------------------------------------------
mkdir "$WORK/tools" && cd "$WORK/tools"
echo '{"name":"tools","version":"0.0.0","private":true}' >package.json
if npm install --no-audit --no-fund --loglevel=error "$SDK_TGZ" "$KIT_TGZ" >"$WORK/install.log" 2>&1 && [[ "$(npx --no-install mandate-kit --version 2>&1)" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  pass installed "in $(basename "$WORK")/tools, outside the repository: mandate-kit $(npx --no-install mandate-kit --version)"
else
  fail installed "see below"; tail -20 "$WORK/install.log"; result
fi
EXT="$WORK/acme-notes"
init="$(npx --no-install mandate-kit init "$EXT" --name @acme/notes 2>&1)" || true
if [[ -f "$EXT/package.json" && -f "$EXT/preset.yaml" && "$(node -p 'require(process.argv[1]).name' "$EXT/package.json")" == "@acme/notes" ]]; then
  pass init "$(basename "$EXT"): $(cd "$EXT" && find . -type f | wc -l) files, package @acme/notes"
else
  fail init "$init"; result
fi

# ---- check-accepts ---------------------------------------------------------------------------------
cd "$EXT"
# The two packages are not published: the new package takes them from the tarballs. Everything else comes from the registry.
node -e '
  const fs = require("fs");
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  pkg.devDependencies["@mandate/connector-sdk"] = "file:" + process.argv[1];
  pkg.devDependencies["@mandate/extension-kit"] = "file:" + process.argv[2];
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
' "$SDK_TGZ" "$KIT_TGZ"
if ! npm install --no-audit --no-fund --loglevel=error >"$WORK/ext-install.log" 2>&1; then
  fail check-accepts "npm install in the new package failed"; tail -30 "$WORK/ext-install.log"; result
fi
platform="$(ls node_modules/@mandate | tr '\n' ' ')"
if npx --no-install mandate-kit check . >"$WORK/check.log" 2>&1 && grep -q '^preset check: PASS$' "$WORK/check.log" && [[ "$platform" == "connector-sdk extension-kit " ]]; then
  pass check-accepts "$(grep -E '^(ok|integrity|code)' "$WORK/check.log" | tr '\n' ';' | cut -c1-300) installed platform packages: $platform"
else
  fail check-accepts "installed platform packages: $platform"; tail -40 "$WORK/check.log"
fi

# ---- content ---------------------------------------------------------------------------------------
CONTENT="$WORK/acme-release"
status=0
npx --no-install mandate-kit init --content "$CONTENT" --name @acme/release >"$WORK/content-init.log" 2>&1 || status=$?
unbound=0
npx --no-install mandate-kit check "$CONTENT" >"$WORK/content.log" 2>&1 || unbound=$?
bound=0
# The notes preset of the step above has no `issues.search`: the binding must be refused, by name.
npx --no-install mandate-kit check "$CONTENT" --with tracker="$EXT" >"$WORK/content-bound.log" 2>&1 || bound=$?
if [[ "$status" == 0 && "$unbound" == 0 && "$bound" == 1 && -f "$CONTENT/docs/write-process.md" && -f "$CONTENT/docs/packages.md" ]] \
  && grep -q '^skipped bound: .*--with tracker=<preset dir>$' "$WORK/content.log" && grep -q '^preset check: PASS$' "$WORK/content.log" \
  && grep -q '^FAIL bound: .*issues.search is not an operation of connection tracker, which slot "tracker" is bound to$' "$WORK/content-bound.log"; then
  pass content "unbound: PASS with the skipped check named; bound to @acme/notes: $(grep -c '^FAIL bound' "$WORK/content-bound.log") findings, first: $(grep '^FAIL bound' "$WORK/content-bound.log" | head -1 | cut -c1-160)"
else
  fail content "init $status, unbound $unbound, bound $bound"; tail -12 "$WORK/content.log" "$WORK/content-bound.log"
fi

# ---- check-refuses ---------------------------------------------------------------------------------
sed -i '0,/additionalProperties: false/s//additionalProperties: true/' preset.yaml
status=0
npx --no-install mandate-kit check . >"$WORK/refuse.log" 2>&1 || status=$?
if [[ "$status" == 1 ]] && grep -q '^FAIL schemas: .*additionalProperties: false (PSET-4)$' "$WORK/refuse.log" && grep -q '^preset check: FAIL$' "$WORK/refuse.log" && ! grep -q '^ok test$' "$WORK/refuse.log"; then
  pass check-refuses "exit 1: $(grep '^FAIL' "$WORK/refuse.log" | head -1)"
else
  fail check-refuses "exit $status"; tail -20 "$WORK/refuse.log"
fi

result
