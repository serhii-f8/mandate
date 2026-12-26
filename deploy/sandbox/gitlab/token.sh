#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Prints a new personal access token of root (20 hex characters, valid 30 days; keep it out of
# logs and files). The name is unique per call. Takes about a minute: it starts a Rails runner.
# Usage: bash deploy/sandbox/gitlab/token.sh [scope]   # default api
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
SCOPE="${1:-api}"
[[ "$SCOPE" =~ ^[a-z_]+$ ]] || { echo "unexpected scope" >&2; exit 1; }
TOKEN="$(od -An -N10 -tx1 /dev/urandom | tr -d ' \n')"
[[ "$TOKEN" =~ ^[0-9a-f]{20}$ ]] || { echo "could not generate a token" >&2; exit 1; }
# The token and scope reach the runner through the environment and are passed on by name, so the
# token is in no command line, here or in the container.
export MANDATE_TOKEN="$TOKEN" MANDATE_SCOPE="$SCOPE"
docker compose -p mandate-gitlab-sandbox exec -T -e MANDATE_TOKEN -e MANDATE_SCOPE gitlab \
  gitlab-rails runner "t = User.find_by_username('root').personal_access_tokens.create(scopes: [ENV.fetch('MANDATE_SCOPE')], name: \"mandate-#{Time.now.to_f}\", expires_at: 30.days.from_now); t.set_token(ENV.fetch('MANDATE_TOKEN')); t.save!" >/dev/null
printf '%s\n' "$TOKEN"
