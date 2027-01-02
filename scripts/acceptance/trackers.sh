#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Acceptance of the tracker profile (PSET-14, ADR 0087) on the composed stack: one process, one
# report and one package against each tracker preset, in a stack of its own per tracker.
#   bash scripts/acceptance/trackers.sh [gitea|gitlab|openproject|github|jira]     # default gitea
# gitea and gitlab run the same checks with the example package `examples/packages/issue-triage`,
# pinned to the same content hash, in a configuration that differs only in the preset, the
# connection and the scope:
#   sandbox-ready, stack-healthy, credential;
#   bound             `mandate validate` shows the package pinned to the hash this script computed
#                     from the rule of EXT-2, beside the tracker preset (EXT-3, EXT-4);
#   report-answer     the packaged report answers the numbers the tracker itself gives (RPT-3);
#   run-waits         the packaged process reads the open issues labelled triage and stops at a
#                     change-set for exactly those issues; the tracker is unchanged (PRC-5, PRC-6);
#   run-completed     dave approves with the hash and count he sees; the change-set and the run
#                     complete and the tracker's own API shows bug and wontfix on each (PRC-7);
#   restored          the seeded labels are put back straight in the tracker.
# openproject has no labels, so its preset does not offer `issues.set_labels`:
#   binding-refused   `mandate validate` on the same configuration refuses it and names
#                     `issues.set_labels` (EXT-4);
#   report-answer     a report written in the configuration counts open and closed work packages
#                     by `open`; the numbers are OpenProject's own (PSET-14, RPT-3).
# github and jira run the checks of gitea against a live system: there is no local sandbox of them,
# and nothing is started or seeded. Without all of its variables a run says
# `skipped: no <tracker> sandbox configured` and exits 0.
#   github  GITHUB_SANDBOX_REPO (owner/repo), GITHUB_SANDBOX_TOKEN
#   jira    JIRA_SANDBOX_URL (https, the site), JIRA_SANDBOX_PROJECT (its key), JIRA_SANDBOX_EMAIL,
#           JIRA_SANDBOX_TOKEN (an API token without scopes: one with scopes does not work on the
#           site's own address)
# The repository or project is prepared once by hand: at least one closed issue; at least one open
# issue and at most 10 labelled triage, each with exactly the labels bug and triage; no open issue
# labelled wontfix; on GitHub the labels bug, triage and wontfix exist. A run changes the labels of
# the triage issues and puts them back; a project that is otherwise stops it before anything is
# written.
# Everything a live run prints, and the log it keeps, is masked: no variable's value is in it (SEC-3).
# Tests the committed HEAD (a fresh clone sees only commits). The sandbox of the tracker is brought
# up and seeded idempotently. The GitLab sandbox needs about 4 GiB of memory and several minutes on
# its first start, so only `gitea` runs on every push in CI (job `acceptance`); the others run in
# the weekly job `trackers-weekly`.
# Prints one PASS/FAIL line per check and `# RESULT: PASS|FAIL`; exits non-zero if any fails.
# Secrets: access tokens, the tracker token and session cookies travel through variables, stdin and
# the environment of node only, never argv; they are never printed or written to a file.
# Needs: docker with compose v2, git, node, curl, and `pnpm install` in this checkout.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FAILED=0
TRACKER="${1:-gitea}"
(($# <= 1)) && [[ "$TRACKER" =~ ^(gitea|gitlab|openproject|github|jira)$ ]] || { echo "usage: $0 [gitea|gitlab|openproject|github|jira]" >&2; exit 2; }

# ---- a live system: its variables -------------------------------------------------------------------
LIVE=""
case "$TRACKER" in
  github) LIVE="GITHUB_SANDBOX_REPO GITHUB_SANDBOX_TOKEN" ;;
  jira) LIVE="JIRA_SANDBOX_URL JIRA_SANDBOX_PROJECT JIRA_SANDBOX_EMAIL JIRA_SANDBOX_TOKEN" ;;
esac
# require <name> <pattern>: names the variable that has another shape, never its value.
require() { [[ "${!1}" =~ $2 ]] || { echo "invalid $1" >&2; exit 2; }; }
if [[ -n "$LIVE" ]]; then
  for name in $LIVE; do
    [[ -n "${!name:-}" ]] || { echo "skipped: no $TRACKER sandbox configured"; exit 0; }
  done
  if [[ "$TRACKER" == github ]]; then
    require GITHUB_SANDBOX_REPO '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'
    require GITHUB_SANDBOX_TOKEN '^[A-Za-z0-9_-]{20,255}$'
  else
    require JIRA_SANDBOX_URL '^https://[a-z0-9.-]+(:[0-9]{1,5})?/?$' # never http: the token goes with each request
    require JIRA_SANDBOX_PROJECT '^[A-Z][A-Z0-9_]{1,63}$'
    require JIRA_SANDBOX_EMAIL '^[^@:[:space:]]+@[^@:[:space:]]+$'
    require JIRA_SANDBOX_TOKEN '^[[:graph:]]{16,1024}$'
  fi
  # The run again, with everything it prints passed through the mask.
  if [[ -z "${MANDATE_TRACKERS_MASKED:-}" ]]; then
    set +e
    # shellcheck disable=SC2086
    MANDATE_TRACKERS_MASKED=1 bash "${BASH_SOURCE[0]}" "$@" 2>&1 | node "$REPO/tooling/acceptance/redact.mjs" $LIVE
    codes=("${PIPESTATUS[@]}")
    exit $((codes[0] != 0 ? codes[0] : codes[1]))
  fi
fi
# shellcheck disable=SC2086
mask() { if [[ -n "$LIVE" ]]; then node "$REPO/tooling/acceptance/redact.mjs" $LIVE; else cat; fi; }
SHA="$(git -C "$REPO" rev-parse HEAD)"

pass() { echo "PASS $1${2:+ — $2}"; }
fail() { echo "FAIL $1${2:+ — $2}"; FAILED=1; }
result() {
  if [[ "$FAILED" == 0 ]]; then echo "# RESULT: PASS"; else echo "# RESULT: FAIL"; fi
  exit "$FAILED"
}

# What differs between the trackers: the preset, where the sandbox is, and the scope.
PRESET_MAJOR=2 ID_SHAPE='[0-9]+' PRIVATE_NETWORK='
    allow_private_network: true'
case "$TRACKER" in
  gitea)
    PRESET=gitea-issues; PRESET_PACKAGE=@mandate/gitea-issues
    SANDBOX="http://127.0.0.1:${MANDATE_GITEA_PORT:-4391}"; UPSTREAM=http://gitea-sandbox:3000/api/v1
    SCOPE=acme/website; TOKEN_SHAPE='^[0-9a-f]{40}$'; SECRET_FIELD=token ;;
  gitlab)
    PRESET=gitlab-issues; PRESET_PACKAGE=@mandate/gitlab-issues
    SANDBOX="http://127.0.0.1:${MANDATE_GITLAB_PORT:-4392}"; UPSTREAM=http://gitlab-sandbox
    SCOPE=acme/triage; TOKEN_SHAPE='^[0-9a-f]{20}$'; SECRET_FIELD=key ;; # api_key, header PRIVATE-TOKEN
  openproject)
    PRESET=openproject-work-packages; PRESET_PACKAGE=@mandate/openproject-work-packages
    SANDBOX="http://127.0.0.1:${MANDATE_OPENPROJECT_PORT:-4393}"; UPSTREAM=http://openproject-sandbox
    SCOPE=acme-website; TOKEN_SHAPE='^[0-9A-Za-z_-]{32,128}$'; SECRET_FIELD=token ;;
  github) # the shapes of the live variables are checked above
    PRESET=github-issues; PRESET_PACKAGE=@mandate/github-issues; PRESET_MAJOR=1; PRIVATE_NETWORK=""
    SANDBOX=https://api.github.com; UPSTREAM=$SANDBOX
    SCOPE="$GITHUB_SANDBOX_REPO"; TOKEN_SHAPE='.'; SECRET_FIELD=token ;;
  jira)
    PRESET=jira-issues; PRESET_PACKAGE=@mandate/jira-issues; PRESET_MAJOR=1; PRIVATE_NETWORK=""
    SANDBOX="${JIRA_SANDBOX_URL%/}"; UPSTREAM=$SANDBOX
    SCOPE="$JIRA_SANDBOX_PROJECT"; TOKEN_SHAPE='.'; SECRET_FIELD=basic; ID_SHAPE="$SCOPE-[0-9]+" ;;
esac

WORK="$(mktemp -d)"
PROJECT="mandate-accept-trackers-$TRACKER-$$"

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
TTOKEN=""
TARGETS=""

compose() { docker compose -p "$PROJECT" -f compose.yaml -f scripts/acceptance/process.compose.yaml -f scripts/acceptance/packages.compose.yaml "$@"; }
# The tracker's own API, with TTOKEN in the environment of node only.
tracker() { TRACKER_TOKEN="$TTOKEN" TRACKER_EMAIL="${JIRA_SANDBOX_EMAIL:-}" node "$REPO/tooling/acceptance/tracker.mjs" "$TRACKER" "$SANDBOX" "$@"; }
# shellcheck disable=SC2086
restore_labels() { [[ -n "$TTOKEN" && -n "$TARGETS" ]] && tracker restore "$SCOPE" $TARGETS; } # one argument per issue

cleanup() {
  # A run that stopped half-way must leave the sandbox as the other scripts expect it. Best effort.
  restore_labels >/dev/null 2>&1 || true
  # A CI job names a directory to keep the stack's logs in: after the trap nothing else is left of it.
  if [[ -n "${MANDATE_ACCEPT_LOG_DIR:-}" ]]; then (cd "$WORK/mandate" 2>/dev/null && mkdir -p "$MANDATE_ACCEPT_LOG_DIR" && compose logs --no-color 2>&1 | mask >"$MANDATE_ACCEPT_LOG_DIR/trackers.log") || true; fi
  (cd "$WORK/mandate" 2>/dev/null && compose down -v --remove-orphans >/dev/null 2>&1) || true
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
diagnose() { compose logs --no-color api worker | grep -iE 'report|process|preset|error|warn' | tail -30 | cut -c1-500; }
cli() { compose exec -T api node dist/cli.js "$@"; }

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
TERMINAL='^(completed|completed_with_errors|failed|cancelled|expired|rolled_back)$'

PACKAGE=@mandate-examples/issue-triage
PROCESS=triage.defer

echo "# Tracker profile acceptance of ${SHA:0:12} on $TRACKER (project $PROJECT, api port $MANDATE_API_PORT)"

git clone --quiet --no-local --no-checkout "$REPO" "$WORK/mandate"
git -C "$WORK/mandate" checkout --quiet --detach "$SHA"
cd "$WORK/mandate"

# The package as an installation has it: a directory in a preset directory of its own.
mkdir -p "$MANDATE_ACCEPT_PACKAGE_DIR"
cp -r examples/packages/issue-triage "$MANDATE_ACCEPT_PACKAGE_DIR/issue-triage"

# The hash by the rule of EXT-2, computed here and not by the product: package.json and the files
# its `files` names, by sorted path, each as path NUL length NUL bytes. The same for every tracker.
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
' "$MANDATE_ACCEPT_PACKAGE_DIR/issue-triage")"

# ---- sandbox-ready ---------------------------------------------------------------------------------
sandbox_up() {
  case "$TRACKER" in
    gitea)
      local seed_token
      bash "$REPO/deploy/sandbox/gitea/up.sh" &&
        seed_token="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:organization,write:repository,write:issue)" &&
        GITEA_SANDBOX_TOKEN="$seed_token" node "$REPO/deploy/sandbox/gitea/seed.mjs" "$SANDBOX" &&
        TTOKEN="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:issue)" ;;
    gitlab)
      bash "$REPO/deploy/sandbox/gitlab/up.sh" && TTOKEN="$(bash "$REPO/deploy/sandbox/gitlab/token.sh" api)" &&
        GITLAB_SANDBOX_TOKEN="$TTOKEN" node "$REPO/deploy/sandbox/gitlab/seed.mjs" "$SANDBOX" ;;
    openproject)
      bash "$REPO/deploy/sandbox/openproject/up.sh" && TTOKEN="$(bash "$REPO/deploy/sandbox/openproject/token.sh")" &&
        OPENPROJECT_SANDBOX_TOKEN="$TTOKEN" node "$REPO/deploy/sandbox/openproject/seed.mjs" "$SANDBOX" ;;
    github)
      TTOKEN="$GITHUB_SANDBOX_TOKEN"
      echo "GITHUB UP (a live system, prepared by hand)" ;;
    jira)
      TTOKEN="$JIRA_SANDBOX_TOKEN"
      echo "JIRA UP (a live system, prepared by hand)" ;;
  esac
}
EXPECTED=""
# Not in a subshell: the function sets TTOKEN.
if sandbox_up >"$WORK/sandbox.log" 2>&1 && [[ "$TTOKEN" =~ $TOKEN_SHAPE ]]; then EXPECTED="$(tracker expected "$SCOPE")"; fi
if [[ "$(json "$EXPECTED" '.open')" =~ ^[1-9][0-9]*$ && "$(json "$EXPECTED" '.closed')" =~ ^[1-9][0-9]*$ && "$PIN" =~ ^sha256-[A-Za-z0-9+/]{43}=$ ]]; then
  pass sandbox-ready "$(grep -oE '(GITEA|GITLAB|OPENPROJECT|GITHUB|JIRA) UP.*' "$WORK/sandbox.log" | tail -1); $TRACKER says of $SCOPE: $EXPECTED; the package hashes to $PIN"
else
  fail sandbox-ready "see sandbox output below; expected: ${EXPECTED:0:300}; pin: $PIN"; tail -30 "$WORK/sandbox.log"; result
fi
# OpenProject's scope is the project's ID, which the sandbox assigns.
if [[ "$TRACKER" == openproject ]]; then SCOPE="$(json "$EXPECTED" '.project')"; fi
[[ "$SCOPE" =~ ^[A-Za-z0-9/_.-]+$ ]] || { fail sandbox-ready "unexpected scope '$SCOPE'"; result; }
INPUT="{\"scope\":\"$SCOPE\"}"

want() { node -e 'console.log(JSON.stringify(Object.fromEntries(process.argv.slice(2).map((id) => [id, JSON.parse(process.argv[1])]))))' "$@"; }
# A live system was prepared by hand: before anything is changed, it must be what the run expects.
# Restoring writes labels, so the issues the run writes to must carry exactly the ones it puts back.
refuse() { fail sandbox-ready "$1; nothing was changed"; result; }
if [[ -n "$LIVE" ]]; then
  # The process refuses to run beside an open wontfix, and the check reads one page of 10 items.
  [[ "$(json "$EXPECTED" '.byLabel.some((b)=>b.label==="wontfix")')" == false ]] || refuse "no open issue may be labelled wontfix"
  (($(json "$EXPECTED" '.triage.length') <= 10)) || refuse "at most 10 open issues may be labelled triage"
  ids="$(json "$EXPECTED" '.triage.join(" ")')"
  # shellcheck disable=SC2086
  [[ "$ids" =~ ^$ID_SHAPE(\ $ID_SHAPE)*$ && "$(tracker labels "$SCOPE" $ids)" == "$(want '["bug","triage"]' $ids)" ]] ||
    refuse "the open issues labelled triage must exist and carry exactly bug and triage"
fi

# ---- the configuration -----------------------------------------------------------------------------
# deploy/config, the tracker binding and roles for the bundled users (alice content may use what the
# role lists; dave content-leads approves; carol admins enters the credential).
write_binding() { # $1: directory; $2: `package` to bind the example package to the connection
  local bound=""
  [[ "$2" == package ]] && bound="
  - { id: triage, package: '$PACKAGE', version: '^1.0.0', integrity: '$PIN', bind: { tracker: tracker } }"
  cat >"$1/tracker.yaml" <<YAML
version: 1
presets:
  - { id: $PRESET, package: '$PRESET_PACKAGE', version: '^$PRESET_MAJOR.0.0' }$bound
connections:
  - id: tracker
    adapter: openapi
    base_url: $UPSTREAM
    credential_ref: tracker-integration
    preset: $PRESET$PRIVATE_NETWORK
    test: { operation: issues.search, args: { scope: '$SCOPE', fields: [id], page_size: 1 } }
YAML
}
write_roles() { # $1: directory; $2: the role's grants, processes and reports
  cat >"$1/roles.yaml" <<YAML
version: 1
roles:
  - id: issue_manager
$2
  - id: content_lead
    grants: []
  - id: support_agent
    grants:
      - { operation: support.lookup_order }
  - { id: tracker_admin, grants: [], manage_credentials: [tracker-integration] }
role_mapping:
  - { group: content, roles: [issue_manager] }
  - { group: content-leads, roles: [content_lead] }
  - { group: support, roles: [support_agent] }
  - { group: admins, roles: [tracker_admin] }
YAML
}
PACKAGE_ROLE="    grants:
      - { operation: issues.search, id: scope-issues, scope: { scope: ['$SCOPE'] } }
      - { operation: issues.get_many, id: scope-get, scope: { scope: ['$SCOPE'] } }
      - { operation: issues.set_labels, id: scope-labels, scope: { scope: ['$SCOPE'] } }
    approval: { required: always, steps: [{ role: content_lead }], allow_widget: false }
    processes: [triage.defer]
    reports: [issues.overview]"

mkdir -p "$MANDATE_ACCEPT_CONFIG_DIR"
cp deploy/config/*.yaml "$MANDATE_ACCEPT_CONFIG_DIR/"
if [[ "$TRACKER" == openproject ]]; then
  REPORT=work.overview
  # The configuration that binds the package is only validated; the stack runs one without it.
  mkdir -p "$WORK/refused"
  cp deploy/config/*.yaml "$WORK/refused/"
  write_binding "$WORK/refused" package
  write_roles "$WORK/refused" "$PACKAGE_ROLE"
  write_binding "$MANDATE_ACCEPT_CONFIG_DIR" ""
  write_roles "$MANDATE_ACCEPT_CONFIG_DIR" "    grants:
      - { operation: issues.search, id: scope-issues, scope: { scope: ['$SCOPE'] } }
    reports: [$REPORT]"
  cat >"$MANDATE_ACCEPT_CONFIG_DIR/reports.yaml" <<'YAML'
version: 1
reports:
  - id: work.overview
    title: Work packages of a project
    input_schema: { type: object, additionalProperties: false, required: [scope], properties: { scope: { type: string } } }
    sources:
      - { id: items, call: issues.search, args: { scope: { input: scope }, fields: [id, open] }, max_records: 2000 }
    blocks:
      - stat: { title: Open, source: items, count: true, where: [{ equals: [{ record: open }, { value: true }] }] }
      - stat: { title: Closed, source: items, count: true, where: [{ equals: [{ record: open }, { value: false }] }] }
YAML
else
  REPORT=issues.overview
  write_binding "$MANDATE_ACCEPT_CONFIG_DIR" package
  write_roles "$MANDATE_ACCEPT_CONFIG_DIR" "$PACKAGE_ROLE"
fi

if compose up -d --build --wait >"$WORK/up.log" 2>&1; then
  pass stack-healthy "docker compose up -d --build --wait, with preset $PRESET_PACKAGE bound to $UPSTREAM"
else
  fail stack-healthy "see compose output below"; tail -40 "$WORK/up.log"; compose ps -a; compose logs --no-color api worker | tail -60; result
fi

# ---- credential ------------------------------------------------------------------------------------
carol="$(page_login carol /app/credentials 2>&1)" || { fail credential "page login: $carol"; result; }
secret="$TTOKEN"
# A basic credential is two lines: the user name and the password.
[[ "$SECRET_FIELD" == basic ]] && secret="$JIRA_SANDBOX_EMAIL"$'\n'"$TTOKEN"
put="$(page_api "$carol" put-credential tracker-integration "$SECRET_FIELD" <<<"$secret" 2>&1 || true)"
conn_test="$(page_api "$carol" test tracker 2>&1 || true)"
if [[ "$put" == '{"status":204}' && "$(json "$conn_test" '.body.ok')" == true ]]; then
  pass credential "carol: put-credential tracker-integration → $put; test tracker → $(json "$conn_test" '.body')"
else
  fail credential "put-credential: $put; test: ${conn_test:0:800}"; diagnose; result
fi

# Prints "same" when the report in $1 holds the tracker's own numbers.
answers() {
  node -e '
    const expected = JSON.parse(process.argv[1]);
    let report;
    try { report = JSON.parse(process.argv[2]).structuredContent.report; } catch { console.log("the tool answered no report"); process.exit(0); }
    const [open, closed, bars, table] = report.blocks;
    const problems = [];
    if (report.complete !== true) problems.push("the report is not complete");
    if (open?.value !== expected.open) problems.push(`open ${open?.value} != ${expected.open}`);
    if (closed?.value !== expected.closed) problems.push(`closed ${closed?.value} != ${expected.closed}`);
    if (expected.byLabel !== undefined) {
      if (JSON.stringify(bars?.bars) !== JSON.stringify(expected.byLabel)) problems.push(`by label ${JSON.stringify(bars?.bars)} differs`);
      const rows = (table?.rows ?? []).length;
      if (rows !== expected.triage.length) problems.push(`triage rows ${rows} != ${expected.triage.length}`);
    }
    console.log(problems.length === 0 ? "same" : problems.join("; "));
  ' "$EXPECTED" "$1"
}

if [[ "$TRACKER" == openproject ]]; then
  # ---- binding-refused (EXT-4) ---------------------------------------------------------------------
  refused_code=0
  if compose cp "$WORK/refused" api:/tmp/refused >"$WORK/cp.log" 2>&1; then
    refused="$(cli validate /tmp/refused 2>&1)" || refused_code=$?
  else
    refused="copying the configuration into the api failed: $(tail -3 "$WORK/cp.log")"
  fi
  accepted_code=0
  accepted="$(cli validate /etc/mandate/config 2>&1)" || accepted_code=$?
  if [[ "$refused_code" == 1 && "$refused" == *'issues.set_labels is not an operation of connection tracker, which slot "tracker" is bound to'* && "$accepted_code" == 0 ]]; then
    pass binding-refused "validate with $PACKAGE bound to the OpenProject connection → exit 1: $(grep -m1 'issues.set_labels' <<<"$refused" | cut -c1-300); the same configuration without the package → exit 0"
  else
    fail binding-refused "with the package: exit $refused_code: ${refused:0:800}; without: exit $accepted_code: ${accepted:0:300}"
  fi

  # ---- report-answer (PSET-14, RPT-3) --------------------------------------------------------------
  tool="$(user_mcp alice "$REPORT" "$INPUT")"
  compare="$(answers "$tool")"
  if [[ "$compare" == same && "$(json "$tool" '.isError')" != true ]]; then
    pass report-answer "alice: $REPORT $INPUT, counted by the field open → $(json "$EXPECTED" '.open') open, $(json "$EXPECTED" '.closed') closed: OpenProject's own numbers"
  else
    fail report-answer "$compare; answer: ${tool:0:600}"; diagnose
  fi
  result
fi

# ---- bound (EXT-3, EXT-4) --------------------------------------------------------------------------
validated="$(cli validate /etc/mandate/config 2>&1 || true)"
if grep -qxF "preset triage: $PACKAGE 1.0.0, declarative, pinned ($PIN)" <<<"$validated" &&
  grep -qE "^preset $PRESET: $PRESET_PACKAGE $PRESET_MAJOR\.[0-9.]+, code, not pinned \(sha256-[A-Za-z0-9+/]{43}=\)$" <<<"$validated"; then
  pass bound "validate: $(grep '^preset ' <<<"$validated" | grep -E "triage|$PRESET" | tr '\n' ';')"
else
  fail bound "validate: ${validated:0:800}"
fi

# ---- report-answer (RPT-3) -------------------------------------------------------------------------
tool="$(user_mcp alice "$REPORT" "$INPUT")"
compare="$(answers "$tool")"
if [[ "$compare" == same && "$(json "$tool" '.isError')" != true ]]; then
  pass report-answer "alice: the packaged $REPORT $INPUT → $(json "$EXPECTED" '.open') open, $(json "$EXPECTED" '.closed') closed, by label $(json "$EXPECTED" '.byLabel.map((b)=>b.label+" "+b.value).join(", ")'), $(json "$EXPECTED" '.triage.length') waiting for triage: $TRACKER's own numbers"
else
  fail report-answer "$compare; answer: ${tool:0:600}"; diagnose
fi

# ---- run-waits (PRC-5, PRC-6) ----------------------------------------------------------------------
TARGETS="$(json "$EXPECTED" '.triage.join(" ")')"
[[ "$TARGETS" =~ ^$ID_SHAPE(\ $ID_SHAPE)*$ ]] || { fail run-waits "the sandbox has no open issue labelled triage: $EXPECTED"; result; }
count="$(json "$EXPECTED" '.triage.length')"
# shellcheck disable=SC2086
labels_now() { tracker labels "$SCOPE" $TARGETS; } # one argument per issue
# shellcheck disable=SC2086
SEEDED="$(want '["bug","triage"]' $TARGETS)"
# shellcheck disable=SC2086
DEFERRED="$(want '["bug","wontfix"]' $TARGETS)"

started="$(user_mcp alice "$PROCESS" "$INPUT")"
run="$(json "$started" '.structuredContent.run_id')"
cs=""
if [[ -n "$run" ]] && poll_run "$run" "r.steps[2]?.changeset_id" 120; then
  cs="$(json "$RUN" '.structuredContent.steps[2].changeset_id')"
  poll_cs "$cs" '^(pending_approval|failed|cancelled|expired)$' 180 || true
fi
# Target IDs are strings and listed in string order; the check compares them by their numbers.
targets="$(json "${POLL:-}" '.structuredContent.items.map((i)=>i.targetId).sort((a,b)=>a.localeCompare(b,"en",{numeric:true})).join(" ")')"
hash="$(json "${POLL:-}" '.structuredContent.changeset.hash')"
poll_run "${run:-none}" "r.status" 10 || true
steps="$(json "${RUN:-}" '.structuredContent.steps.map((s)=>s.id+":"+s.status).join(",")')"
if [[ -n "$run" && -n "$cs" && "${POLL_STATUS:-}" == pending_approval && "$targets" == "$TARGETS" && "$steps" == "deferred:read_done,untriaged:read_done,defer:waiting" &&
  "$(labels_now)" == "$SEEDED" ]]; then
  pass run-waits "alice: $PROCESS $INPUT → run $run; steps $steps on change-set $cs ($POLL_STATUS, targets $targets, hash $hash); $TRACKER unchanged"
else
  fail run-waits "start: ${started:0:300}; run: $(json "${RUN:-}" '.structuredContent'); change-set $cs status ${POLL_STATUS:-} targets '$targets'; $TRACKER $(labels_now)"
  diagnose; result
fi

# ---- run-completed (PRC-7) -------------------------------------------------------------------------
dave="$(page_login dave 2>&1)" || { fail run-completed "page login: $dave"; result; }
view="$(page_api "$dave" changeset "$cs" 2>&1 || true)"
approve_hash="$(json "$view" '.body.hash')"
approve_count="$(json "$view" '.body.stats.included')"
approve="$(page_api "$dave" decide "$cs" approve "${approve_hash:-x}" "${approve_count:-0}" 2>&1 || true)"
poll_cs "$cs" "$TERMINAL" 300 || true
poll_run "$run" "r.status !== 'running'" 120 || true
labels="$(labels_now)"
steps="$(json "$RUN" '.structuredContent.steps.map((s)=>s.id+":"+s.status).join(",")')"
if [[ "$approve_hash" == "$hash" && "$approve_count" == "$count" && "$(json "$approve" '.status')" == 200 && "$POLL_STATUS" == completed &&
  "$(json "$RUN" '.structuredContent.status')" == completed && "$steps" == "deferred:read_done,untriaged:read_done,defer:completed" && "$labels" == "$DEFERRED" ]]; then
  pass run-completed "dave: decide approve $approve_hash $count → $approve; change-set $POLL_STATUS; run completed ($steps); $TRACKER's own API: $labels"
else
  fail run-completed "decide=$approve (hash $approve_hash, count $approve_count of $count); change-set=$POLL_STATUS; run=${RUN:0:500}; $TRACKER $labels"; diagnose
fi

# ---- restored --------------------------------------------------------------------------------------
restore="$(restore_labels 2>&1 || true)"
labels="$(labels_now)"
if [[ "$labels" == "$SEEDED" ]]; then
  pass restored "the seeded labels are back on issues $TARGETS: $labels"
else
  fail restored "restore: ${restore:0:300}; $TRACKER $labels"
fi

result
