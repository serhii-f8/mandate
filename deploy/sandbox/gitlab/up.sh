#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Brings the GitLab sandbox up (idempotent). Prints "GITLAB UP <seconds> <version>" when the
# readiness endpoint answers. The first start takes several minutes. Development only.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
START=$(date +%s)
docker network inspect mandate-sandbox >/dev/null 2>&1 || docker network create mandate-sandbox >/dev/null
DC=(docker compose -p mandate-gitlab-sandbox)
"${DC[@]}" up -d --wait --wait-timeout 1500
VERSION="$("${DC[@]}" exec -T gitlab cat /opt/gitlab/embedded/service/gitlab-rails/VERSION | tr -d '\r\n')"
[[ -n "$VERSION" ]] || { echo "GITLAB NOT READY" >&2; exit 1; }
echo "GITLAB UP $(( $(date +%s) - START )) ${VERSION}"
