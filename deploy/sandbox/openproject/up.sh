#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Brings the OpenProject sandbox up (idempotent). Prints "OPENPROJECT UP <seconds> <version>" when
# the health check passes. The session secret is generated once and kept in the git-ignored file
# .secret beside this script, so restarts keep sessions valid. Development only.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
START=$(date +%s)
PORT="${MANDATE_OPENPROJECT_PORT:-4393}"
docker network inspect mandate-sandbox >/dev/null 2>&1 || docker network create mandate-sandbox >/dev/null
if [[ ! -s .secret ]]; then (umask 077; od -An -N64 -tx1 /dev/urandom | tr -d ' \n' > .secret); fi
MANDATE_OPENPROJECT_SECRET="$(cat .secret)"
export MANDATE_OPENPROJECT_SECRET
DC=(docker compose -p mandate-openproject-sandbox)
"${DC[@]}" up -d --wait --wait-timeout 900
VERSION="$(curl -fsS -H 'Host: openproject-sandbox' "http://127.0.0.1:${PORT}/health_checks/default" >/dev/null && "${DC[@]}" exec -T openproject cat /app/lib/open_project/version.rb | sed -n 's/^ *\(MAJOR\|MINOR\|PATCH\) = \([0-9]*\).*/\2/p' | paste -sd. -)"
[[ -n "$VERSION" ]] || { echo "OPENPROJECT NOT READY" >&2; exit 1; }
echo "OPENPROJECT UP $(( $(date +%s) - START )) ${VERSION}"
