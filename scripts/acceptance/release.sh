#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Acceptance of the release package (`examples/packages/release`, EXT-4, EXT-7, ADR 0091) on the
# composed stack: one package, pinned to its content hash, with its slot `code` bound to the Gitea
# sandbox and its slot `plan` bound to the OpenProject sandbox.
#   sandbox-ready, stack-healthy, credentials;
#   bound             `mandate validate` shows the package pinned to the hash this script computed
#                     from the rule of EXT-2, beside the two tracker presets (EXT-3, EXT-4);
#   report-answer     the packaged report of a release with open work shows, for each tracker, the
#                     open and closed counts the tracker itself gives, and the milestone and the
#                     version with the IDs the tracker gives (RPT-3);
#   wrong-title       `release.close` given a title that names nothing, with the ID of a milestone
#                     that has no open issue, stops before anything is prepared: a count of 0 found
#                     by a wrong name does not pass (PRC-2, ADR 0090);
#   close-refused     `release.close` on the release with open work stops with the package's code
#                     `open_issues`; no change-set exists and both trackers are unchanged (PRC-2);
#   guard-at-execution  on the release without open work, dave approves the close of the milestone
#                     while the worker is paused; an issue of the milestone is opened in Gitea; the
#                     worker goes on: the change-set ends failed (`requirement_failed`) without a
#                     write, Gitea's own API shows the milestone still open, and the run is stopped
#                     with the package's code `open_issues` (PRC-15);
#   guard-rename-at-execution  the same with the milestone renamed in Gitea instead: the change-set
#                     ends failed (`requirement_failed`) without a write, the milestone is still
#                     open, and the run is stopped with `code_title_is_not_the_milestone`; the
#                     milestone gets its title back (PRC-15);
#   close-first       on the release without open work the run stops at a change-set for exactly
#                     the milestone; dave approves it; Gitea's own API shows the milestone closed
#                     while OpenProject's version is still open (PRC-6, PRC-7);
#   close-second      the run reads both trackers again and stops at a second change-set for the
#                     version; dave approves it; OpenProject's own API shows the version closed
#                     and the run completed (PRC-7);
#   rollback-order    a rollback of the first change-set while the second stands is refused; the
#                     second is rolled back, then the first, and both trackers show the milestone
#                     and the version open again (PRC-8);
#   nightly-told      the trigger declared on the `presets` entry started `release.check` as the
#                     service account on the release with open work; the run stopped with
#                     `open_issues` and the webhook of the account's role was told once, with the
#                     step and without the code (EXT-7, TRG-1, NTF-1);
#   runs-listed       alice's page list of runs holds the completed close (UI-11);
#   restored          both milestones and both versions are open in the trackers again, and the
#                     release without open work has none.
# Tests the committed HEAD (a fresh clone sees only commits). Both sandboxes are brought up and
# seeded idempotently; what the script closes it opens again, also when it stops half-way.
# Prints one PASS/FAIL line per check and `# RESULT: PASS|FAIL`; exits non-zero if any fails.
# Runs in CI in the weekly job `release-weekly`; the OpenProject sandbox needs several minutes on
# its first start.
# Secrets: access tokens, the tracker tokens and session cookies travel through variables, stdin and
# the environment of node only, never argv; they are never printed or written to a file.
# Needs: docker with compose v2, git, node, curl, and `pnpm install` in this checkout.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SHA="$(git -C "$REPO" rev-parse HEAD)"
FAILED=0
(($# == 0)) || { echo "usage: $0" >&2; exit 2; }

pass() { echo "PASS $1${2:+ — $2}"; }
fail() { echo "FAIL $1${2:+ — $2}"; FAILED=1; }
result() {
  if [[ "$FAILED" == 0 ]]; then echo "# RESULT: PASS"; else echo "# RESULT: FAIL"; fi
  exit "$FAILED"
}

WORK="$(mktemp -d)"
PROJECT="mandate-accept-release-$$"

free_port() { node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"; }
MANDATE_API_PORT="$(free_port)" MANDATE_KEYCLOAK_PORT="$(free_port)" MANDATE_TEMPORAL_PORT="$(free_port)" MANDATE_POSTGRES_PORT="$(free_port)"
MANDATE_MAILPIT_PORT="$(free_port)"
export MANDATE_API_PORT MANDATE_KEYCLOAK_PORT MANDATE_TEMPORAL_PORT MANDATE_POSTGRES_PORT MANDATE_MAILPIT_PORT
export MANDATE_KEYCLOAK_PUBLIC_URL="http://localhost:${MANDATE_KEYCLOAK_PORT}"
export MANDATE_MCP_RESOURCE="http://localhost:${MANDATE_API_PORT}/mcp"
export MANDATE_PUBLIC_URL="http://localhost:${MANDATE_API_PORT}"
export MANDATE_ACCEPT_CONFIG_DIR="$WORK/config"
export MANDATE_ACCEPT_PACKAGE_DIR="$WORK/packages"
MCP="http://127.0.0.1:${MANDATE_API_PORT}/mcp"
API="$MANDATE_PUBLIC_URL"
GITEA="http://127.0.0.1:${MANDATE_GITEA_PORT:-4391}"
OPENPROJECT="http://127.0.0.1:${MANDATE_OPENPROJECT_PORT:-4393}"
CODE_SCOPE=acme/website
PLAN_PROJECT=acme-website
# The release with open work, and the one without: Gitea 1.1 holds two open issues and 1.0 none;
# OpenProject 1.0 holds open work packages and 0.9 holds none.
BUSY_MILESTONE=1.1 BUSY_VERSION=1.0
DONE_MILESTONE=1.0 DONE_VERSION=0.9
GTOKEN="" OTOKEN="" GSEED=""

compose() {
  docker compose -p "$PROJECT" -f compose.yaml -f scripts/acceptance/process.compose.yaml -f scripts/acceptance/packages.compose.yaml \
    -f scripts/acceptance/triggers.compose.yaml "$@"
}
# The trackers' own APIs, with the token in the environment of node only.
code_milestone() { TRACKER_TOKEN="$GSEED" node "$REPO/tooling/acceptance/milestones.mjs" gitea "$GITEA" "$1" "$CODE_SCOPE" "${@:2}"; }
plan_version() { TRACKER_TOKEN="$OTOKEN" node "$REPO/tooling/acceptance/milestones.mjs" openproject "$OPENPROJECT" "$1" "$PLAN_PROJECT" "$2"; }
# The title the milestone without open issues has for a moment in guard-rename-at-execution.
RENAMED_MILESTONE="$DONE_MILESTONE renamed by release.sh"
# The milestone has its other title only when a run stopped half-way; `state` finds none otherwise.
title_back() {
  if [[ -n "$GSEED" && "$(code_milestone state "$RENAMED_MILESTONE")" == *'"id"'* ]]; then code_milestone rename "$RENAMED_MILESTONE" "$DONE_MILESTONE"; fi
}
reopen_all() {
  title_back
  [[ -n "$GSEED" ]] && code_milestone reopen "$DONE_MILESTONE" && code_milestone close-issues "$DONE_MILESTONE"
  [[ -n "$OTOKEN" ]] && plan_version reopen "$DONE_VERSION"
}

cleanup() {
  # guard-at-execution pauses the worker over an approved close: it must never go on once the issue
  # that holds the close back is closed again, so the stack is gone before the sandboxes are restored.
  (cd "$WORK/mandate" 2>/dev/null && compose kill worker >/dev/null 2>&1) || true
  # A CI job names a directory to keep the stack's logs in: after the trap nothing else is left of it.
  if [[ -n "${MANDATE_ACCEPT_LOG_DIR:-}" ]]; then (cd "$WORK/mandate" 2>/dev/null && mkdir -p "$MANDATE_ACCEPT_LOG_DIR" && compose logs --no-color >"$MANDATE_ACCEPT_LOG_DIR/release.log" 2>&1) || true; fi
  (cd "$WORK/mandate" 2>/dev/null && compose down -v --remove-orphans >/dev/null 2>&1) || true
  # A run that stopped half-way must leave the sandboxes as the other scripts expect them. Best effort.
  reopen_all >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

json() { node -e "try{const v=JSON.parse(process.argv[1])$2;console.log(v===undefined?'':typeof v==='string'?v:JSON.stringify(v))}catch{console.log('')}" "$1"; }
login() { node "$REPO/tooling/acceptance/login.mjs" "$MANDATE_KEYCLOAK_PUBLIC_URL" "$1" dev-only-password "$MANDATE_MCP_RESOURCE"; }
page_login() { node "$REPO/tooling/acceptance/page-login.mjs" "$API" "$1" dev-only-password "${2:-/app/reports}"; }
page_api() { MANDATE_PAGE_COOKIE="$1" node "$REPO/tooling/acceptance/page-api.mjs" "$API" "${@:2}"; }
# A user runs mcp-call.mjs with the given flags; the user logs in again before every call.
user_client() {
  local user="$1" token
  shift
  token="$(login "$user" 2>&1)" || { echo "{\"loginError\":$(node -e 'console.log(JSON.stringify(process.argv[1]))' "$token")}"; return 0; }
  MANDATE_MCP_TOKEN="$token" node "$REPO/tooling/acceptance/mcp-call.mjs" "$MCP" "$@" 2>&1 || true
}
user_mcp() { user_client "$1" --tool "$2" --args "$3"; }
diagnose() { compose logs --no-color api worker | grep -iE 'report|process|preset|trigger|error|warn' | tail -30 | cut -c1-500; }
cli() { compose exec -T api node dist/cli.js "$@"; }
psql_q() { compose exec -T postgres psql -U mandate -d mandate -tAc "$1"; }

# Polls alice's get_process_run every 2 s for at most $3 s until `node -e` expression $2 over the
# structured answer `r` is true. Leaves the answer in RUN. Returns 1 on timeout.
poll_run() {
  local deadline=$((SECONDS + $3))
  while :; do
    RUN="$(user_mcp alice get_process_run "{\"run_id\":\"$1\"}")"
    [[ "$(node -e "try{const r=JSON.parse(process.argv[1]).structuredContent;console.log(Boolean($2))}catch{console.log(false)}" "$RUN")" == true ]] && return 0
    ((SECONDS >= deadline)) && return 1
    sleep 2
  done
}
# Polls alice's get_changeset every 2 s for at most $3 s until the status matches $2. Leaves the
# answer in POLL and the status in POLL_STATUS.
poll_cs() {
  local deadline=$((SECONDS + $3))
  while :; do
    POLL="$(user_mcp alice get_changeset "{\"changeset_id\":\"$1\",\"page_size\":10}")"
    POLL_STATUS="$(json "$POLL" '.structuredContent.changeset.status')"
    [[ "$POLL_STATUS" =~ $2 ]] && return 0
    ((SECONDS >= deadline)) && return 1
    sleep 2
  done
}
poll_sql() {
  local deadline=$((SECONDS + $2))
  while :; do
    SQL_VALUE="$(psql_q "$1" 2>/dev/null || true)"
    [[ "$SQL_VALUE" =~ $3 ]] && return 0
    ((SECONDS >= deadline)) && return 1
    sleep 3
  done
}
TERMINAL='^(completed|completed_with_errors|failed|cancelled|expired|rolled_back)$'
# The step $2 of the run answer $1, as "status|code|changeset_id".
step_of() { json "$1" ".structuredContent.steps.filter((s)=>s.id==='$2').map((s)=>[s.status,s.code??'',s.changeset_id??''].join('|'))[0]"; }
# dave approves change-set $1 with the hash and the count he sees. Prints "<status> <hash> <count>".
approve() {
  local dave view hash count answer
  dave="$(page_login dave 2>&1)" || { echo "login: $dave"; return 0; }
  view="$(page_api "$dave" changeset "$1" 2>&1 || true)"
  hash="$(json "$view" '.body.hash')"
  count="$(json "$view" '.body.stats.included')"
  answer="$(page_api "$dave" decide "$1" approve "${hash:-x}" "${count:-0}" 2>&1 || true)"
  echo "$(json "$answer" '.status') $hash $count"
}
# alice rolls change-set $1 back on its page, once the rollback is offered. Leaves the page's answer in ROLLED.
roll_back() {
  local hash deadline fresh offer
  hash="$(json "$(user_mcp alice get_changeset "{\"changeset_id\":\"$1\",\"page_size\":10}")" '.structuredContent.changeset.hash')"
  deadline=$((SECONDS + 60))
  while :; do
    offer="$(user_mcp alice rollback_changeset "{\"changeset_id\":\"$1\",\"hash\":\"$hash\"}")"
    [[ "$(json "$offer" '.structuredContent.rollback.available')" == true ]] && break
    ((SECONDS >= deadline)) && break
    sleep 2
  done
  fresh="$(page_login alice "/app/changesets/$1" 2>&1)" || { ROLLED="page login: $fresh"; return 0; }
  ROLLED="$(page_api "$fresh" rollback "$1" "$hash" 2>&1 || true)"
  poll_cs "$1" '^(rolled_back|failed)$' 300 || true
}

PACKAGE=@mandate-examples/release

echo "# Release package acceptance of ${SHA:0:12} on Gitea and OpenProject (project $PROJECT, api port $MANDATE_API_PORT)"

git clone --quiet --no-local --no-checkout "$REPO" "$WORK/mandate"
git -C "$WORK/mandate" checkout --quiet --detach "$SHA"
cd "$WORK/mandate"

# The package as an installation has it: a directory in a preset directory of its own.
mkdir -p "$MANDATE_ACCEPT_PACKAGE_DIR"
cp -r examples/packages/release "$MANDATE_ACCEPT_PACKAGE_DIR/release"

# The hash by the rule of EXT-2, computed here and not by the product: package.json and the files
# its `files` names, by sorted path, each as path NUL length NUL bytes.
PIN="$(node -e '
  const fs = require("fs"), path = require("path"), crypto = require("crypto");
  const dir = process.argv[1];
  const files = new Set(["package.json", ...JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).files]);
  const hash = crypto.createHash("sha256");
  for (const rel of [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const content = fs.readFileSync(path.join(dir, rel));
    hash.update(rel).update("\0").update(String(content.length)).update("\0").update(content);
  }
  console.log("sha256-" + hash.digest("base64"));
' "$MANDATE_ACCEPT_PACKAGE_DIR/release")"

# ---- sandbox-ready ---------------------------------------------------------------------------------
sandbox_up() {
  bash "$REPO/deploy/sandbox/gitea/up.sh" &&
    GSEED="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:organization,write:repository,write:issue)" &&
    title_back && # before the seed, which would create the milestone it does not find
    GITEA_SANDBOX_TOKEN="$GSEED" node "$REPO/deploy/sandbox/gitea/seed.mjs" "$GITEA" &&
    GTOKEN="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:issue)" &&
    bash "$REPO/deploy/sandbox/openproject/up.sh" && OTOKEN="$(bash "$REPO/deploy/sandbox/openproject/token.sh")" &&
    OPENPROJECT_SANDBOX_TOKEN="$OTOKEN" node "$REPO/deploy/sandbox/openproject/seed.mjs" "$OPENPROJECT"
}
BUSY_CODE="" BUSY_PLAN="" DONE_CODE="" DONE_PLAN=""
# Not in a subshell: the function sets the tokens.
if sandbox_up >"$WORK/sandbox.log" 2>&1 && reopen_all >>"$WORK/sandbox.log" 2>&1 && [[ "$GTOKEN" =~ ^[0-9a-f]{40}$ && "$OTOKEN" =~ ^[0-9A-Za-z_-]{32,128}$ ]]; then
  BUSY_CODE="$(code_milestone state "$BUSY_MILESTONE")" DONE_CODE="$(code_milestone state "$DONE_MILESTONE")"
  BUSY_PLAN="$(plan_version state "$BUSY_VERSION")" DONE_PLAN="$(plan_version state "$DONE_VERSION")"
fi
# What the scripts rest on: open work on one release, none on the other, all four open.
seeded="$(node -e '
  const [busyCode, busyPlan, doneCode, donePlan] = process.argv.slice(1).map((t) => { try { return JSON.parse(t); } catch { return {}; } });
  const ok = [busyCode, busyPlan, doneCode, donePlan].every((m) => m.open === true && /^[0-9]+$/.test(m.id ?? "")) &&
    busyCode.openItems > 0 && busyPlan.openItems > 0 && doneCode.openItems === 0 && donePlan.openItems === 0 && doneCode.closedItems > 0;
  console.log(ok ? "yes" : "no");
' "$BUSY_CODE" "$BUSY_PLAN" "$DONE_CODE" "$DONE_PLAN")"
if [[ "$seeded" == yes && "$PIN" =~ ^sha256-[A-Za-z0-9+/]{43}=$ ]]; then
  pass sandbox-ready "Gitea says: $BUSY_CODE and $DONE_CODE; OpenProject says: $BUSY_PLAN and $DONE_PLAN; the package hashes to $PIN"
else
  fail sandbox-ready "see sandbox output below; Gitea: ${BUSY_CODE:0:200} ${DONE_CODE:0:200}; OpenProject: ${BUSY_PLAN:0:200} ${DONE_PLAN:0:200}; pin: $PIN"; tail -30 "$WORK/sandbox.log"; result
fi
# OpenProject's scope is the project's ID, which the sandbox assigns.
PLAN_SCOPE="$(json "$BUSY_PLAN" '.scope')"
[[ "$PLAN_SCOPE" =~ ^[0-9]+$ ]] || { fail sandbox-ready "unexpected OpenProject scope '$PLAN_SCOPE'"; result; }
input() { # $1 milestone title, $2 milestone state, $3 version title, $4 version state
  echo "{\"code_scope\":\"$CODE_SCOPE\",\"code_milestone\":\"$1\",\"code_milestone_id\":\"$(json "$2" '.id')\",\"plan_scope\":\"$PLAN_SCOPE\",\"plan_version\":\"$3\",\"plan_version_id\":\"$(json "$4" '.id')\"}"
}
BUSY_INPUT="$(input "$BUSY_MILESTONE" "$BUSY_CODE" "$BUSY_VERSION" "$BUSY_PLAN")"
DONE_INPUT="$(input "$DONE_MILESTONE" "$DONE_CODE" "$DONE_VERSION" "$DONE_PLAN")"

# ---- the configuration -----------------------------------------------------------------------------
# deploy/config, the two tracker connections, the package with its trigger, and roles for the
# bundled users (alice content starts and looks; dave content-leads approves; carol admins enters
# the credentials). The schedule is every minute instead of every night.
mkdir -p "$MANDATE_ACCEPT_CONFIG_DIR"
cp deploy/config/*.yaml "$MANDATE_ACCEPT_CONFIG_DIR/"
cat >"$MANDATE_ACCEPT_CONFIG_DIR/release.yaml" <<YAML
version: 1
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^2.0.0' }
  - { id: openproject-work-packages, package: '@mandate/openproject-work-packages', version: '^2.0.0' }
  - id: release
    package: '$PACKAGE'
    version: '^1.0.0'
    integrity: '$PIN'
    bind: { code: code, plan: plan }
    triggers:
      - id: nightly-release-check
        process: release.check
        schedule: { cron: '* * * * *', timezone: Europe/Berlin }
        as: release-bot
        input: $BUSY_INPUT
connections:
  - id: code
    adapter: openapi
    base_url: http://gitea-sandbox:3000/api/v1
    credential_ref: code-integration
    preset: gitea-issues
    allow_private_network: true
    test: { operation: issues.search, args: { scope: '$CODE_SCOPE', fields: [id], page_size: 1 } }
  - id: plan
    adapter: openapi
    base_url: http://openproject-sandbox
    credential_ref: plan-integration
    preset: openproject-work-packages
    operation_prefix: op
    allow_private_network: true
    test: { operation: op.search, args: { scope: '$PLAN_SCOPE', fields: [id], page_size: 1 } }
notifications:
  - { id: ops-hook, kind: webhook, url_credential_ref: ops-hook-url, allowed_hosts: [webhook-listener], allow_private_network: true }
YAML
cat >"$MANDATE_ACCEPT_CONFIG_DIR/roles.yaml" <<YAML
version: 1
service_accounts:
  - { client_id: release-bot, role: release_nightly }
roles:
  - id: release_manager
    grants:
      - { operation: issues.search, scope: { scope: ['$CODE_SCOPE'] } }
      - { operation: issues.milestones, scope: { scope: ['$CODE_SCOPE'] } }
      - { operation: issues.close_milestone, scope: { scope: ['$CODE_SCOPE'] } }
      - { operation: op.search, scope: { scope: ['$PLAN_SCOPE'] } }
      - { operation: op.milestones, scope: { scope: ['$PLAN_SCOPE'] } }
      - { operation: op.close_milestone, scope: { scope: ['$PLAN_SCOPE'] } }
    approval: { required: always, steps: [{ role: content_lead }], allow_widget: false }
    processes: [release.check, release.close]
    reports: [release.status]
  # The schedule's account reads only, and its role's channel hears how its runs end.
  - id: release_nightly
    grants:
      - { operation: issues.search, scope: { scope: ['$CODE_SCOPE'] } }
      - { operation: issues.milestones, scope: { scope: ['$CODE_SCOPE'] } }
      - { operation: op.search, scope: { scope: ['$PLAN_SCOPE'] } }
      - { operation: op.milestones, scope: { scope: ['$PLAN_SCOPE'] } }
    processes: [release.check]
    notify: { results: [ops-hook] }
  - id: content_lead
    grants: []
  - id: support_agent
    grants:
      - { operation: support.lookup_order }
  - { id: tracker_admin, grants: [], manage_credentials: [code-integration, plan-integration, ops-hook-url] }
role_mapping:
  - { group: content, roles: [release_manager] }
  - { group: content-leads, roles: [content_lead] }
  - { group: support, roles: [support_agent] }
  - { group: admins, roles: [tracker_admin] }
YAML

if compose up -d --build --wait >"$WORK/up.log" 2>&1; then
  pass stack-healthy "docker compose up -d --build --wait, with $PACKAGE bound to Gitea (code) and OpenProject (plan)"
else
  fail stack-healthy "see compose output below"; tail -40 "$WORK/up.log"; compose ps -a; compose logs --no-color api worker | tail -60; result
fi

# ---- credentials -----------------------------------------------------------------------------------
carol="$(page_login carol /app/credentials 2>&1)" || { fail credentials "page login: $carol"; result; }
put_code="$(page_api "$carol" put-credential code-integration token <<<"$GTOKEN" 2>&1 || true)"
put_plan="$(page_api "$carol" put-credential plan-integration token <<<"$OTOKEN" 2>&1 || true)"
# The webhook's address is a credential too: entered on the page, never in the configuration (CFG-5).
put_hook="$(page_api "$carol" put-credential ops-hook-url url <<<'http://webhook-listener:8080/hook' 2>&1 || true)"
test_code="$(page_api "$carol" test code 2>&1 || true)"
test_plan="$(page_api "$carol" test plan 2>&1 || true)"
if [[ "$put_code$put_plan$put_hook" == '{"status":204}{"status":204}{"status":204}' && "$(json "$test_code" '.body.ok')" == true && "$(json "$test_plan" '.body.ok')" == true ]]; then
  pass credentials "carol: three credentials entered; test code → $(json "$test_code" '.body'); test plan → $(json "$test_plan" '.body')"
else
  fail credentials "put: $put_code $put_plan $put_hook; test code: ${test_code:0:400}; test plan: ${test_plan:0:400}"; diagnose; result
fi
CREDENTIALS_AT="$(psql_q "select now()")"

# ---- bound (EXT-3, EXT-4) --------------------------------------------------------------------------
validated="$(cli validate /etc/mandate/config 2>&1 || true)"
if grep -qxF "preset release: $PACKAGE 1.1.1, declarative, pinned ($PIN)" <<<"$validated" &&
  grep -qE '^preset gitea-issues: @mandate/gitea-issues 2\.' <<<"$validated" && grep -qE '^preset openproject-work-packages: @mandate/openproject-work-packages 2\.' <<<"$validated"; then
  pass bound "validate: $(grep '^preset ' <<<"$validated" | grep -E 'release|gitea|openproject' | tr '\n' ';')"
else
  fail bound "validate: ${validated:0:800}"
fi

# ---- report-answer (RPT-3) -------------------------------------------------------------------------
REPORT_INPUT="{\"code_scope\":\"$CODE_SCOPE\",\"code_milestone\":\"$BUSY_MILESTONE\",\"plan_scope\":\"$PLAN_SCOPE\",\"plan_version\":\"$BUSY_VERSION\"}"
tool="$(user_mcp alice release.status "$REPORT_INPUT")"
compare="$(node -e '
  const [code, plan] = [JSON.parse(process.argv[1]), JSON.parse(process.argv[2])];
  let report;
  try { report = JSON.parse(process.argv[3]).structuredContent.report; } catch { console.log("the tool answered no report"); process.exit(0); }
  const b = report.blocks;
  const problems = [];
  if (report.complete !== true) problems.push("the report is not complete");
  const want = [code.openItems, code.closedItems, plan.openItems, plan.closedItems];
  want.forEach((n, i) => { if (b[i]?.value !== n) problems.push(`block ${i}: ${b[i]?.value} != ${n}`); });
  if ((b[4]?.rows ?? []).length !== code.openItems) problems.push(`open issue rows ${(b[4]?.rows ?? []).length} != ${code.openItems}`);
  if ((b[5]?.rows ?? []).length !== plan.openItems) problems.push(`open item rows ${(b[5]?.rows ?? []).length} != ${plan.openItems}`);
  // The milestone and the version, one row each, carrying the ID the tracker gives.
  for (const [i, m] of [[6, code], [7, plan]]) {
    const rows = b[i]?.rows ?? [];
    if (rows.length !== 1 || !JSON.stringify(rows[0]).includes(JSON.stringify(m.id))) problems.push(`block ${i}: ${JSON.stringify(rows).slice(0, 200)} is not the one row of ID ${m.id}`);
  }
  console.log(problems.length === 0 ? "same" : problems.join("; "));
' "$BUSY_CODE" "$BUSY_PLAN" "$tool")"
if [[ "$compare" == same && "$(json "$tool" '.isError')" != true ]]; then
  pass report-answer "alice: release.status of milestone $BUSY_MILESTONE and version $BUSY_VERSION → Gitea $(json "$BUSY_CODE" '.openItems') open, $(json "$BUSY_CODE" '.closedItems') closed; OpenProject $(json "$BUSY_PLAN" '.openItems') open, $(json "$BUSY_PLAN" '.closedItems') closed; milestone ID $(json "$BUSY_CODE" '.id'), version ID $(json "$BUSY_PLAN" '.id'): the trackers' own numbers"
else
  fail report-answer "$compare; answer: ${tool:0:600}"; diagnose
fi

changesets_of() { psql_q "select count(*) from change_set where process_run_id = '$1'" 2>/dev/null || echo '?'; }
all_open() { # prints "yes" when the four milestones and versions are open in the trackers
  local m
  for m in "$(code_milestone state "$BUSY_MILESTONE")" "$(code_milestone state "$DONE_MILESTONE")" "$(plan_version state "$BUSY_VERSION")" "$(plan_version state "$DONE_VERSION")"; do
    [[ "$(json "$m" '.open')" == true ]] || { echo "no: $m"; return 0; }
  done
  echo yes
}

# ---- wrong-title (PRC-2, ADR 0090) -----------------------------------------------------------------
# The ID of the milestone without open issues, and a title no milestone has: issues found by that
# title are none, which must not read as "nothing open".
WRONG_INPUT="$(input "no such release" "$DONE_CODE" "$DONE_VERSION" "$DONE_PLAN")"
started="$(user_mcp alice release.close "$WRONG_INPUT")"
wrong="$(json "$started" '.structuredContent.run_id')"
poll_run "${wrong:-none}" "r.status !== 'running'" 120 || true
if [[ -n "$wrong" && "$(json "$RUN" '.structuredContent.status')" == stopped && "$(json "$RUN" '.structuredContent.stop_code')" == requirement_failed &&
  "$(step_of "$RUN" code_open)" == "stopped|code_title_is_not_the_milestone|" && "$(changesets_of "$wrong")" == 0 && "$(all_open)" == yes ]]; then
  pass wrong-title "alice: release.close with the title \"no such release\" and the ID of milestone $DONE_MILESTONE → run $wrong stopped, requirement_failed, step code_open: code_title_is_not_the_milestone; no change-set; both trackers unchanged"
else
  fail wrong-title "start: ${started:0:300}; run: ${RUN:0:700}; change-sets: $(changesets_of "${wrong:-00000000-0000-0000-0000-000000000000}"); trackers open: $(all_open)"; diagnose
fi

# ---- close-refused (PRC-2) -------------------------------------------------------------------------
started="$(user_mcp alice release.close "$BUSY_INPUT")"
refused="$(json "$started" '.structuredContent.run_id')"
poll_run "${refused:-none}" "r.status !== 'running'" 120 || true
if [[ -n "$refused" && "$(json "$RUN" '.structuredContent.status')" == stopped && "$(json "$RUN" '.structuredContent.stop_code')" == requirement_failed &&
  "$(step_of "$RUN" close_code)" == "stopped|open_issues|" && "$(changesets_of "$refused")" == 0 && "$(all_open)" == yes ]]; then
  pass close-refused "alice: release.close of milestone $BUSY_MILESTONE and version $BUSY_VERSION → run $refused stopped, requirement_failed, step close_code: open_issues; no change-set; both trackers unchanged"
else
  fail close-refused "start: ${started:0:300}; run: ${RUN:0:700}; change-sets: $(changesets_of "${refused:-00000000-0000-0000-0000-000000000000}"); trackers open: $(all_open)"; diagnose
fi

# ---- guard-at-execution (PRC-15) -------------------------------------------------------------------
# An approval on the page starts the execution at once, so the worker is paused around it: what
# happens then happens after the approval and before the first write.
started="$(user_mcp alice release.close "$DONE_INPUT")"
late="$(json "$started" '.structuredContent.run_id')"
latecs=""
POLL_STATUS=""
if [[ -n "$late" ]] && poll_run "$late" "r.steps.some((s)=>s.id==='close_code'&&s.changeset_id)||r.status!=='running'" 180; then
  latecs="$(step_of "$RUN" close_code | cut -d'|' -f3)"
  [[ -n "$latecs" ]] && { poll_cs "$latecs" '^(pending_approval|failed|cancelled|expired)$' 180 || true; }
fi
late_before="$POLL_STATUS"
late_approved="" late_started="" late_opened=""
if [[ "$late_before" == pending_approval ]] && compose pause worker >/dev/null 2>&1; then
  late_approved="$(approve "$latecs")"
  late_started="$(psql_q "select status from change_set where id = '$latecs'" 2>/dev/null || true)"
  late_opened="$(code_milestone open-issue "$DONE_MILESTONE")"
  compose unpause worker >/dev/null 2>&1 || true
  poll_cs "$latecs" "$TERMINAL" 300 || true
  poll_run "$late" "r.status !== 'running'" 120 || true
fi
late_row="$(psql_q "select status || '|' || coalesce(error_code,'') || '|' || (stats->>'written') from change_set where id = '${latecs:-00000000-0000-0000-0000-000000000000}'" 2>/dev/null || true)"
late_code="$(code_milestone state "$DONE_MILESTONE")"
late_restored="$(code_milestone close-issues "$DONE_MILESTONE")"
if [[ "$late_before" == pending_approval && "$late_approved" == 200\ * && "$late_started" == executing && "$(json "$late_opened" '.openItems')" == 1 &&
  "$late_row" == "failed|requirement_failed|0" && "$(json "$late_code" '.open')" == true &&
  "$(json "$RUN" '.structuredContent.run_id')" == "$late" && "$(json "$RUN" '.structuredContent.status')" == stopped && "$(json "$RUN" '.structuredContent.stop_code')" == requirement_failed &&
  "$(step_of "$RUN" close_code)" == "stopped|open_issues|$latecs" && "$(changesets_of "$late")" == 1 && "$(json "$late_restored" '.openItems')" == 0 ]]; then
  pass guard-at-execution "alice: release.close → run $late; dave approved change-set $latecs ($late_approved) and it was $late_started when an issue of milestone $DONE_MILESTONE was opened; change-set $late_row (status|code|written); Gitea's own API: $late_code; run stopped, requirement_failed, step close_code: open_issues"
else
  fail guard-at-execution "start: ${started:0:300}; run: ${RUN:0:700}; change-set '$latecs' was '$late_before', approve '$late_approved', then '$late_started', now '$late_row'; issue opened: $late_opened; Gitea $late_code; restored: $late_restored"; diagnose
fi

# ---- guard-rename-at-execution (PRC-15) --------------------------------------------------------------
# As above, and what changes under the approved close is the title that ties the input to the ID.
started="$(user_mcp alice release.close "$DONE_INPUT")"
named="$(json "$started" '.structuredContent.run_id')"
namedcs=""
POLL_STATUS=""
if [[ -n "$named" ]] && poll_run "$named" "r.steps.some((s)=>s.id==='close_code'&&s.changeset_id)||r.status!=='running'" 180; then
  namedcs="$(step_of "$RUN" close_code | cut -d'|' -f3)"
  [[ -n "$namedcs" ]] && { poll_cs "$namedcs" '^(pending_approval|failed|cancelled|expired)$' 180 || true; }
fi
named_before="$POLL_STATUS"
named_approved="" named_started="" named_renamed=""
if [[ "$named_before" == pending_approval ]] && compose pause worker >/dev/null 2>&1; then
  named_approved="$(approve "$namedcs")"
  named_started="$(psql_q "select status from change_set where id = '$namedcs'" 2>/dev/null || true)"
  named_renamed="$(code_milestone rename "$DONE_MILESTONE" "$RENAMED_MILESTONE")"
  compose unpause worker >/dev/null 2>&1 || true
  poll_cs "$namedcs" "$TERMINAL" 300 || true
  poll_run "$named" "r.status !== 'running'" 120 || true
fi
named_row="$(psql_q "select status || '|' || coalesce(error_code,'') || '|' || (stats->>'written') from change_set where id = '${namedcs:-00000000-0000-0000-0000-000000000000}'" 2>/dev/null || true)"
named_code="$(code_milestone state "$RENAMED_MILESTONE")"
named_restored="$(code_milestone rename "$RENAMED_MILESTONE" "$DONE_MILESTONE")"
if [[ "$named_before" == pending_approval && "$named_approved" == 200\ * && "$named_started" == executing && "$(json "$named_renamed" '.id')" == "$(json "$DONE_CODE" '.id')" &&
  "$named_row" == "failed|requirement_failed|0" && "$(json "$named_code" '.open')" == true && "$(json "$named_code" '.id')" == "$(json "$DONE_CODE" '.id')" &&
  "$(json "$RUN" '.structuredContent.run_id')" == "$named" && "$(json "$RUN" '.structuredContent.status')" == stopped && "$(json "$RUN" '.structuredContent.stop_code')" == requirement_failed &&
  "$(step_of "$RUN" close_code)" == "stopped|code_title_is_not_the_milestone|$namedcs" && "$(changesets_of "$named")" == 1 &&
  "$(json "$named_restored" '.title')" == "$DONE_MILESTONE" && "$(json "$named_restored" '.open')" == true ]]; then
  pass guard-rename-at-execution "alice: release.close → run $named; dave approved change-set $namedcs ($named_approved) and it was $named_started when milestone $DONE_MILESTONE was renamed; change-set $named_row (status|code|written); Gitea's own API: $named_code; run stopped, requirement_failed, step close_code: code_title_is_not_the_milestone; the title is back"
else
  fail guard-rename-at-execution "start: ${started:0:300}; run: ${RUN:0:700}; change-set '$namedcs' was '$named_before', approve '$named_approved', then '$named_started', now '$named_row'; renamed: $named_renamed; Gitea $named_code; restored: $named_restored"; diagnose
fi

# ---- close-first (PRC-6, PRC-7) --------------------------------------------------------------------
started="$(user_mcp alice release.close "$DONE_INPUT")"
run="$(json "$started" '.structuredContent.run_id')"
cs1=""
if [[ -n "$run" ]] && poll_run "$run" "r.steps.some((s)=>s.id==='close_code'&&s.changeset_id)||r.status!=='running'" 180; then
  cs1="$(step_of "$RUN" close_code | cut -d'|' -f3)"
  [[ -n "$cs1" ]] && { poll_cs "$cs1" '^(pending_approval|failed|cancelled|expired)$' 180 || true; }
fi
targets1="$(json "${POLL:-}" '.structuredContent.items.map((i)=>i.targetId).join(" ")')"
status1="${POLL_STATUS:-}"
before="$(json "$(code_milestone state "$DONE_MILESTONE")" '.open')"
approved1=""
[[ "$status1" == pending_approval ]] && approved1="$(approve "$cs1")"
[[ -n "$cs1" ]] && { poll_cs "$cs1" "$TERMINAL" 300 || true; }
code_after="$(code_milestone state "$DONE_MILESTONE")"
plan_between="$(plan_version state "$DONE_VERSION")"
if [[ -n "$cs1" && "$status1" == pending_approval && "$targets1" == "$(json "$DONE_CODE" '.id')" && "$before" == true && "$approved1" == 200\ * && "$POLL_STATUS" == completed &&
  "$(json "$code_after" '.open')" == false && "$(json "$plan_between" '.open')" == true ]]; then
  pass close-first "alice: release.close of milestone $DONE_MILESTONE and version $DONE_VERSION → run $run; change-set $cs1 for target $targets1 waited for approval with the milestone still open; dave approved ($approved1); Gitea's own API: $code_after; OpenProject's version still open"
else
  fail close-first "start: ${started:0:300}; run: ${RUN:0:700}; change-set '$cs1' was $status1 for '$targets1', approve '$approved1', now ${POLL_STATUS:-}; Gitea $code_after; OpenProject $plan_between"; diagnose; result
fi

# ---- close-second (PRC-7) --------------------------------------------------------------------------
cs2=""
if poll_run "$run" "r.steps.some((s)=>s.id==='close_plan'&&s.changeset_id)||r.status!=='running'" 180; then
  cs2="$(step_of "$RUN" close_plan | cut -d'|' -f3)"
  [[ -n "$cs2" ]] && { poll_cs "$cs2" '^(pending_approval|failed|cancelled|expired)$' 180 || true; }
fi
targets2="$(json "${POLL:-}" '.structuredContent.items.map((i)=>i.targetId).join(" ")')"
status2="${POLL_STATUS:-}"
approved2=""
[[ -n "$cs2" && "$status2" == pending_approval ]] && approved2="$(approve "$cs2")"
[[ -n "$cs2" ]] && { poll_cs "$cs2" "$TERMINAL" 300 || true; }
poll_run "$run" "r.status !== 'running'" 120 || true
plan_after="$(plan_version state "$DONE_VERSION")"
steps="$(json "$RUN" '.structuredContent.steps.map((s)=>s.id+":"+s.status).join(",")')"
if [[ -n "$cs2" && "$cs2" != "$cs1" && "$status2" == pending_approval && "$targets2" == "$(json "$DONE_PLAN" '.id')" && "$approved2" == 200\ * && "$POLL_STATUS" == completed &&
  "$(json "$RUN" '.structuredContent.status')" == completed && "$(json "$plan_after" '.open')" == false && "$(json "$(code_milestone state "$DONE_MILESTONE")" '.open')" == false ]]; then
  pass close-second "the run read both trackers again and stopped at change-set $cs2 for target $targets2; dave approved ($approved2); run completed ($steps); OpenProject's own API: $plan_after"
else
  fail close-second "run: ${RUN:0:900}; change-set '$cs2' was $status2 for '$targets2', approve '$approved2', now ${POLL_STATUS:-}; OpenProject $plan_after"; diagnose; result
fi

# ---- rollback-order (PRC-8) ------------------------------------------------------------------------
hash1="$(json "$(user_mcp alice get_changeset "{\"changeset_id\":\"$cs1\",\"page_size\":10}")" '.structuredContent.changeset.hash')"
early="$(user_mcp alice rollback_changeset "{\"changeset_id\":\"$cs1\",\"hash\":\"$hash1\"}")"
early_closed="$(json "$(code_milestone state "$DONE_MILESTONE")" '.open')"
roll_back "$cs2"
rolled2="$ROLLED" status_rb2="$POLL_STATUS"
plan_back="$(plan_version state "$DONE_VERSION")"
roll_back "$cs1"
rolled1="$ROLLED" status_rb1="$POLL_STATUS"
code_back="$(code_milestone state "$DONE_MILESTONE")"
if [[ "$early" == *'roll that step back first'* && "$early_closed" == false && "$(json "$rolled2" '.status')" == 200 && "$status_rb2" == rolled_back && "$(json "$plan_back" '.open')" == true &&
  "$(json "$rolled1" '.status')" == 200 && "$status_rb1" == rolled_back && "$(json "$code_back" '.open')" == true ]]; then
  pass rollback-order "alice: rollback of $cs1 while $cs2 stands → refused (\"roll that step back first\"), the milestone stays closed; rollback of $cs2 → $status_rb2, OpenProject: $plan_back; then of $cs1 → $status_rb1, Gitea: $code_back"
else
  fail rollback-order "early: ${early:0:400} (milestone open: $early_closed); second: ${rolled2:0:300} $status_rb2, OpenProject $plan_back; first: ${rolled1:0:300} $status_rb1, Gitea $code_back"; diagnose
fi

# ---- nightly-told (EXT-7, TRG-1, NTF-1) ------------------------------------------------------------
# What the listener was sent so far, as a JSON list of bodies; [] when it cannot be read.
hook_messages() { compose exec -T webhook-listener node -e "fetch('http://127.0.0.1:8080/messages').then((r) => r.text()).then((t) => console.log(t), () => console.log('[]'))" 2>/dev/null || echo '[]'; }
# How many of the bodies name $1.
hook_count() { node -e 'const m=JSON.parse(process.argv[1]);console.log(m.filter((b)=>b.includes(process.argv[2])).length)' "$(hook_messages)" "$1" 2>/dev/null || echo 0; }
nightly=""
# A run the schedule started after the credentials were there: an earlier one could not read.
if poll_sql "select id from process_run where trigger = 'nightly-release-check' and status <> 'running' and created_at > '$CREDENTIALS_AT' order by created_at limit 1" 200 '^[0-9a-f-]{36}$'; then nightly="$SQL_VALUE"; fi
none=00000000-0000-0000-0000-000000000000
nrow="$(psql_q "select process_id || '|' || status || '|' || coalesce(stop_code,'') || '|' || (starter->>'subject') from process_run where id = '${nightly:-$none}'" 2>/dev/null || true)"
nstep="$(psql_q "select status || '|' || coalesce(code,'') from process_run_step where run_id = '${nightly:-$none}' and step_id = 'could_close'" 2>/dev/null || true)"
nlink="$API/app/processes/$nightly"
deadline=$((SECONDS + 90))
until [[ "$(hook_count "$nlink")" != 0 ]] || ((SECONDS >= deadline)); do sleep 3; done
# The dispatcher looks every five seconds: four more looks must add nothing.
sleep 20
told="$(hook_count "$nlink")"
message="$(node -e 'const m=JSON.parse(process.argv[1]).find((b)=>b.includes(process.argv[2]));console.log(m===undefined?"":(JSON.parse(m).text??""))' "$(hook_messages)" "$nlink" 2>/dev/null || true)"
if [[ "$nrow" == "release.check|stopped|requirement_failed|service:release-bot" && "$nstep" == "stopped|open_issues" && "$(changesets_of "$nightly")" == 0 && "$told" == 1 &&
  "$message" == *'stopped (requirement_failed) at step could_close'* && "$message" != *open_issues* ]]; then
  pass nightly-told "the trigger of the presets entry started run $nightly: $nrow, step could_close $nstep, no change-set; the webhook was told once: \"$message\""
else
  fail nightly-told "run '$nightly': '$nrow'; step: '$nstep'; messages naming the run: $told; message: '${message:0:300}'"; diagnose
fi

# ---- runs-listed (UI-11) ---------------------------------------------------------------------------
alice_page="$(page_login alice /app/processes 2>&1)" || { fail runs-listed "page login: $alice_page"; result; }
listed="$(page_api "$alice_page" process-runs status=completed 2>&1 || true)"
if [[ "$(json "$listed" '.status')" == 200 && "$listed" == *"$run"* && "$listed" != *"$refused"* ]]; then
  pass runs-listed "alice: the page list of completed runs holds the close $run and not the refused one"
else
  fail runs-listed "list: ${listed:0:600}"
fi

# ---- restored --------------------------------------------------------------------------------------
if [[ "$(all_open)" == yes && "$(json "$(code_milestone state "$DONE_MILESTONE")" '.openItems')" == 0 ]]; then
  pass restored "both milestones and both versions are open in the trackers again; milestone $DONE_MILESTONE has no open issue"
else
  fail restored "$(all_open); $(code_milestone state "$DONE_MILESTONE")"
fi

result
