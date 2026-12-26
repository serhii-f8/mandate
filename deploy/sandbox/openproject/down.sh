#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Stops the OpenProject sandbox. Pass -v to drop its data as well.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
MANDATE_OPENPROJECT_SECRET="$(cat .secret 2>/dev/null || echo unused)"
export MANDATE_OPENPROJECT_SECRET
docker compose -p mandate-openproject-sandbox down "$@"
