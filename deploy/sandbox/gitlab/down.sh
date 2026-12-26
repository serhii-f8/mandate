#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Stops the GitLab sandbox. Pass -v to drop its data as well.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
docker compose -p mandate-gitlab-sandbox down "$@"
