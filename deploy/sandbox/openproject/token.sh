#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Prints a new API token of the seeded admin (keep it out of logs and files). The name is unique
# per call. It is sent as `Authorization: Bearer <token>`. Takes some seconds: it starts a Rails
# runner. Usage: bash deploy/sandbox/openproject/token.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
docker compose -p mandate-openproject-sandbox exec -T openproject true 2>/dev/null \
  || { echo "the OpenProject sandbox is not running: bash deploy/sandbox/openproject/up.sh" >&2; exit 1; }
TOKEN="$(docker compose -p mandate-openproject-sandbox exec -T openproject bash -lc \
  "cd /app && bundle exec rails runner 'puts Token::API.create!(user: User.admin.find_by!(login: \"admin\"), token_name: \"mandate-#{Time.now.to_f}\").plain_value'" 2>/dev/null | tail -n 1 | tr -d '\r\n')"
[[ "$TOKEN" =~ ^[0-9A-Za-z_-]{32,128}$ ]] || { echo "unexpected token output" >&2; exit 1; }
printf '%s\n' "$TOKEN"
