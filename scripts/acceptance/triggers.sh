#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Acceptance of waits and schedule triggers (SPEC PRC-11 and section 5.14, ADR 0081) on the composed
# stack with a real Temporal server, against the Gitea sandbox, with the example process
# `examples/processes/nightly-triage.yaml` (its schedule changed to every minute):
#   sandbox-gitea-ready, stack-healthy, gitea-credential;
#   trigger-fired       without anybody calling a tool, a run of the process appears, started by the
#                       trigger as the service account, after an audited allow decision (TRG-2, TRG-3);
#   run-visible         alice (her role lists the process) sees the run and its page; bob does not (TRG-2);
#   wait-step           the run waits at its wait step and goes on after its time, not before (PRC-11);
#   write-submitted     the write step is a change-set of the service account, submitted for approval
#                       and shown to the approver, not to those who merely see the run;
#                       nothing is written to Gitea before the approval (TRG-2, PRC-6);
#   unattended-stopped  a second process, started by its own trigger as an account whose role asks for no
#                       approval, stops `unconfirmed_write` with its change-set prepared and Gitea
#                       unchanged; the webhook of the account's role is told once, with the process,
#                       the code and the address of the run's page, and nothing of the input (NTF-1, TRG-2);
#   runs-listed         alice finds both triggered runs with `list_process_runs` and on the list of the
#                       pages, narrowed by status; bob finds none and has no such tool (UI-11, PRC-13);
#   firing-skipped      a firing while the run still runs starts no second run and is audited (TRG-3);
#   skipped-told-once   after a second firing was skipped behind the same run, the webhook of the
#                       account's role has been told once that the scheduled start did not happen, with
#                       the reason and nothing of the input (TRG-2, NTF-1);
#   run-completed       dave approves; the change-set executes, the run completes, Gitea has the labels;
#   next-firing-guarded the next firing starts a new run, which its guard stops (TRG-3, PRC-7);
#   trigger-removed     the trigger is taken out of the configuration and applied: the worker deletes
#                       the schedule and nothing fires any more (TRG-3, CFG-2).
# Tests the committed HEAD (a fresh clone sees only commits), with the Compose override of the process
# acceptance and a webhook target of its own (triggers.compose.yaml). The Gitea sandbox (port MANDATE_GITEA_PORT, default 4391) is brought up and seeded
# idempotently; the labels this script changes are restored on exit.
# Prints one PASS/FAIL line per check and `# RESULT: PASS|FAIL`; exits non-zero if any fails.
# Runs in CI (job `acceptance`): it builds the images, brings the sandbox up itself and waits for schedule firings (about ten minutes).
# Secrets: access tokens, the Gitea tokens and session cookies travel through variables, stdin and the
# environment of node only, never argv; they are never printed or written to a file.
# Needs: docker with compose v2, git, node, curl, and `pnpm install` in this checkout.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SHA="$(git -C "$REPO" rev-parse HEAD)"
FAILED=0
(($# == 0)) || { echo "usage: $0" >&2; exit 2; }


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
PROJECT="mandate-accept-triggers-$$"

free_port() { node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"; }
MANDATE_API_PORT="$(free_port)" MANDATE_KEYCLOAK_PORT="$(free_port)" MANDATE_TEMPORAL_PORT="$(free_port)" MANDATE_POSTGRES_PORT="$(free_port)"
MANDATE_MAILPIT_PORT="$(free_port)"
export MANDATE_API_PORT MANDATE_KEYCLOAK_PORT MANDATE_TEMPORAL_PORT MANDATE_POSTGRES_PORT MANDATE_MAILPIT_PORT
export MANDATE_KEYCLOAK_PUBLIC_URL="http://localhost:${MANDATE_KEYCLOAK_PORT}"
export MANDATE_MCP_RESOURCE="http://localhost:${MANDATE_API_PORT}/mcp"
export MANDATE_PUBLIC_URL="http://localhost:${MANDATE_API_PORT}"
export MANDATE_ACCEPT_CONFIG_DIR="$WORK/config"
GITEA="http://127.0.0.1:${MANDATE_GITEA_PORT:-4391}"
MCP="http://127.0.0.1:${MANDATE_API_PORT}/mcp"
API="$MANDATE_PUBLIC_URL"

compose() { docker compose -p "$PROJECT" -f compose.yaml -f scripts/acceptance/process.compose.yaml -f scripts/acceptance/triggers.compose.yaml "$@"; }

cleanup() {
  # The labels the run changed go back whatever happened; no token is left behind in a file.
  [[ -n "${GTOKEN:-}" ]] && restore_labels >/dev/null 2>&1
  # A CI job names a directory to keep the stack's logs in: after the trap nothing else is left of it.
  if [[ -n "${MANDATE_ACCEPT_LOG_DIR:-}" ]]; then (cd "$WORK/mandate" 2>/dev/null && mkdir -p "$MANDATE_ACCEPT_LOG_DIR" && compose logs --no-color >"$MANDATE_ACCEPT_LOG_DIR/triggers.log" 2>&1) || true; fi
  (cd "$WORK/mandate" 2>/dev/null && compose down -v --remove-orphans >/dev/null 2>&1) || true
  rm -rf "$WORK"
}
trap cleanup EXIT

json() { node -e "try{const v=JSON.parse(process.argv[1])$2;console.log(v===undefined?'':typeof v==='string'?v:JSON.stringify(v))}catch{console.log('')}" "$1"; }
login() { node "$REPO/tooling/acceptance/login.mjs" "$MANDATE_KEYCLOAK_PUBLIC_URL" "$1" dev-only-password "$MANDATE_MCP_RESOURCE"; }
page_login() { node "$REPO/tooling/acceptance/page-login.mjs" "$API" "$1" dev-only-password "${2:-/app/approvals}"; }
page_api() { MANDATE_PAGE_COOKIE="$1" node "$REPO/tooling/acceptance/page-api.mjs" "$API" "${@:2}"; }
# A user runs mcp-call.mjs with the given flags; the user logs in again before every call, so no
# token expires during the run.
user_client() {
  local user="$1" token
  shift
  token="$(login "$user" 2>&1)" || { echo "{\"loginError\":$(node -e 'console.log(JSON.stringify(process.argv[1]))' "$token")}"; return 0; }
  MANDATE_MCP_TOKEN="$token" node "$REPO/tooling/acceptance/mcp-call.mjs" "$MCP" "$@" 2>&1 || true
}
user_mcp() { user_client "$1" --tool "$2" --args "$3"; }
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
TERMINAL='^(completed|completed_with_errors|failed|cancelled|expired|rolled_back)$'

# The labels of acme/website issues NUMS (space-separated), read from the sandbox with GTOKEN, as
# {"<n>": [names sorted by code point]}; {"error": ...} when a read fails.
# shellcheck disable=SC2086
gitea_labels() {
  GITEA_TOKEN="$GTOKEN" node -e '
    const [base, ...nums] = process.argv.slice(1);
    (async () => {
      const out = {};
      for (const n of nums) {
        const res = await fetch(`${base}/api/v1/repos/acme/website/issues/${n}`, { headers: { authorization: `Bearer ${process.env.GITEA_TOKEN}` } });
        if (!res.ok) throw new Error(`issue ${n}: HTTP ${res.status}`);
        const issue = await res.json();
        out[n] = issue.labels.map((l) => l.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
      console.log(JSON.stringify(out));
    })().catch((e) => console.log(JSON.stringify({ error: String(e.message ?? e) })));
  ' "$GITEA" $1 # word splitting on purpose: one argument per issue number
}
# Puts the seeded labels [bug, triage] back on the issues the process changes, straight in the
# sandbox, so a run that failed half-way leaves the sandbox as the other acceptance scripts expect it.
restore_labels() {
  GITEA_TOKEN="$GTOKEN" node -e '
    const [base, ...nums] = process.argv.slice(1);
    const call = (method, path, body) =>
      fetch(`${base}/api/v1/repos/acme/website${path}`, {
        method,
        headers: { authorization: `Bearer ${process.env.GITEA_TOKEN}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    (async () => {
      const labels = await (await call("GET", "/labels?limit=50")).json();
      const ids = ["bug", "triage"].map((name) => labels.find((l) => l.name === name)?.id);
      if (ids.some((id) => id === undefined)) throw new Error("labels bug and triage not found");
      for (const n of nums) {
        const res = await call("PUT", `/issues/${n}/labels`, { labels: ids });
        if (!res.ok) throw new Error(`issue ${n}: HTTP ${res.status}`);
      }
    })().catch((e) => { console.error(String(e.message ?? e)); process.exit(1); });
  ' "$GITEA" 3 8 13 18 28
}

ISSUES="3 8 13 18 28"
SEEDED='{"3":["bug","triage"],"8":["bug","triage"],"13":["bug","triage"],"18":["bug","triage"],"28":["bug","triage"]}'
DEFERRED='{"3":["bug","wontfix"],"8":["bug","wontfix"],"13":["bug","wontfix"],"18":["bug","wontfix"],"28":["bug","wontfix"]}'
PROCESS=triage.nightly
TRIGGER=nightly-triage
BOT=service:triage-bot
# The second process: its account's role asks for no approval, so its write is nobody's to confirm.
UPROCESS=triage.unattended
UTRIGGER=unattended-triage
UTITLE='Mark untriaged issues unattended'
# A value of the trigger's input that must reach no channel (NTF-2, SEC-3).
MARKER="input-marker-$$-not-for-any-channel"

echo "# Waits and triggers acceptance of ${SHA:0:12} (project $PROJECT, api port $MANDATE_API_PORT)"

git clone --quiet --no-local --no-checkout "$REPO" "$WORK/mandate"
git -C "$WORK/mandate" checkout --quiet --detach "$SHA"
cd "$WORK/mandate"

# The configuration: deploy/config, the example process as it is in the repository except for its
# schedule (every minute here), the Gitea binding, the service account the trigger names, and roles
# for the bundled users (alice content, bob support, carol admins, dave content-leads).
mkdir -p "$MANDATE_ACCEPT_CONFIG_DIR"
cp deploy/config/*.yaml "$MANDATE_ACCEPT_CONFIG_DIR/"
sed "s|cron: '0 2 \* \* \*', timezone: Europe/Berlin|cron: '* * * * *', timezone: Europe/Berlin|" examples/processes/nightly-triage.yaml >"$MANDATE_ACCEPT_CONFIG_DIR/processes.yaml"
grep -q "cron: '\* \* \* \* \*'" "$MANDATE_ACCEPT_CONFIG_DIR/processes.yaml" || { fail configuration "the example's schedule was not found to replace"; result; }
cat >"$MANDATE_ACCEPT_CONFIG_DIR/unattended.yaml" <<YAML
version: 1
processes:
  - id: $UPROCESS
    title: $UTITLE
    input_schema:
      type: object
      additionalProperties: false
      required: [scope, note]
      properties:
        scope: { type: string, minLength: 1, maxLength: 200 }
        note: { type: string, maxLength: 200 }
    triggers:
      - id: $UTRIGGER
        schedule: { cron: '* * * * *', timezone: Europe/Berlin }
        as: unattended-bot
        input: { scope: acme/website, note: $MARKER }
    steps:
      # As in the example: the credentials are entered while the run waits.
      - id: settle
        wait: { seconds: 60 }
      - id: untriaged
        call: issues.search
        args: { scope: { input: scope }, labels: [triage], open: true, fields: [id] }
      - id: mark
        call: issues.set_labels
        submit: auto
        args: { scope: { input: scope }, ids: { from: untriaged, items: id }, changes: { labels: [bug, wontfix] } }
notifications:
  - { id: ops-hook, kind: webhook, url_credential_ref: ops-hook-url, allowed_hosts: [webhook-listener], allow_private_network: true }
YAML
cat >"$MANDATE_ACCEPT_CONFIG_DIR/gitea.yaml" <<'YAML'
version: 1
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^2.0.0' }
connections:
  - id: gitea
    adapter: openapi
    base_url: http://gitea-sandbox:3000/api/v1
    credential_ref: gitea-integration
    preset: gitea-issues
    allow_private_network: true
    test: { operation: issues.search, args: { scope: acme/website, fields: [id], page_size: 1 } }
YAML
cat >"$MANDATE_ACCEPT_CONFIG_DIR/roles.yaml" <<'YAML'
version: 1
service_accounts:
  - { client_id: triage-bot, role: issue_manager }
  - { client_id: unattended-bot, role: unattended_bot }
roles:
  - id: issue_manager
    grants:
      - { operation: issues.search, id: website-issues, scope: { scope: [acme/website] } }
      - { operation: issues.get_many, id: website-get, scope: { scope: [acme/website] } }
      - { operation: issues.set_labels, id: website-labels, scope: { scope: [acme/website] } }
    approval: { required: always, steps: [{ role: content_lead }], allow_widget: false }
    processes: [triage.nightly, triage.unattended]
    notify: { results: [ops-hook] }
  # No approval is asked of this account, and its role's channel hears how its runs end.
  - id: unattended_bot
    grants:
      - { operation: issues.search, id: bot-issues, scope: { scope: [acme/website] } }
      - { operation: issues.set_labels, id: bot-labels, scope: { scope: [acme/website] } }
    approval: { required: never }
    processes: [triage.unattended]
    notify: { results: [ops-hook] }
  - id: content_lead
    grants: []
  - id: support_agent
    grants:
      - { operation: support.lookup_order }
  - { id: gitea_admin, grants: [], manage_credentials: [gitea-integration, ops-hook-url] }
role_mapping:
  - { group: content, roles: [issue_manager] }
  - { group: content-leads, roles: [content_lead] }
  - { group: support, roles: [support_agent] }
  - { group: admins, roles: [gitea_admin] }
YAML

# The Gitea sandbox is up and seeded (both idempotent); GTOKEN is a write:issue token.
: "${GTOKEN:=}"
if bash "$REPO/deploy/sandbox/gitea/up.sh" >"$WORK/gitea.log" 2>&1 &&
  SEED_TOKEN="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:organization,write:repository,write:issue 2>>"$WORK/gitea.log")" &&
  GITEA_SANDBOX_TOKEN="$SEED_TOKEN" node "$REPO/deploy/sandbox/gitea/seed.mjs" "$GITEA" >>"$WORK/gitea.log" 2>&1 &&
  GTOKEN="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:issue 2>>"$WORK/gitea.log")" && [[ "$GTOKEN" =~ ^[0-9a-f]{40}$ ]] &&
  restore_labels 2>>"$WORK/gitea.log" && [[ "$(gitea_labels "$ISSUES")" == "$SEEDED" ]]; then
  pass sandbox-gitea-ready "$(grep -o 'GITEA UP.*' "$WORK/gitea.log" | tail -1); $(grep -o 'SEEDED gitea.*' "$WORK/gitea.log" | tail -1); issues $ISSUES carry [bug, triage]"
else
  unset SEED_TOKEN
  fail sandbox-gitea-ready "see sandbox output below"; tail -30 "$WORK/gitea.log"; result
fi
unset SEED_TOKEN

if compose up -d --build --wait >"$WORK/up.log" 2>&1; then
  pass stack-healthy "docker compose up -d --build --wait"
else
  fail stack-healthy "see compose output below"; tail -40 "$WORK/up.log"; compose ps -a; compose logs --no-color api worker | tail -60; result
fi


# Polls a psql scalar every 3 s for at most $2 s until it matches regex $3. Leaves it in SQL_VALUE.
poll_sql() {
  local deadline=$((SECONDS + $2))
  while :; do
    SQL_VALUE="$(psql_q "$1" 2>/dev/null || true)"
    [[ "$SQL_VALUE" =~ $3 ]] && return 0
    ((SECONDS >= deadline)) && return 1
    sleep 3
  done
}
# The change-set of a triggered run is the service account's: alice sees the run, not the change-set,
# so its status is read from the database. Polls every 2 s for at most $3 s; leaves it in POLL_STATUS.
poll_cs_db() {
  local deadline=$((SECONDS + $3))
  while :; do
    POLL_STATUS="$(psql_q "select status from change_set where id = '$1'" 2>/dev/null || true)"
    [[ "$POLL_STATUS" =~ $2 ]] && return 0
    ((SECONDS >= deadline)) && return 1
    sleep 2
  done
}
diagnose() { compose logs --no-color worker api | grep -iE 'trigger|schedule|process|error|warn' | tail -30 | cut -c1-500; }

# ---- gitea-credential ------------------------------------------------------------------------------
# Entered before the run's wait step ends, so its read finds the credential.
carol="$(page_login carol /app/credentials 2>&1)" || { fail gitea-credential "page login: $carol"; result; }
put="$(page_api "$carol" put-credential gitea-integration <<<"$GTOKEN" 2>&1 || true)"
conn_test="$(page_api "$carol" test gitea 2>&1 || true)"
# The webhook's address is a credential too: entered on the page, never in the configuration (CFG-5).
hook="$(page_api "$carol" put-credential ops-hook-url url <<<'http://webhook-listener:8080/hook' 2>&1 || true)"
if [[ "$put" == '{"status":204}' && "$hook" == '{"status":204}' && "$(json "$conn_test" '.body.ok')" == true ]]; then
  pass gitea-credential "carol: put-credential gitea-integration → $put; test gitea → $(json "$conn_test" '.body'); put-credential ops-hook-url → $hook"
else
  fail gitea-credential "put-credential: $put; test: ${conn_test:0:800}; webhook address: $hook"; result
fi

# ---- trigger-fired (TRG-2, TRG-3) ------------------------------------------------------------------
if poll_sql "select id from process_run where trigger = '$TRIGGER' order by created_at limit 1" 200 '^[0-9a-f-]{36}$'; then
  run="$SQL_VALUE"
else
  fail trigger-fired "no run of the trigger $TRIGGER appeared within 200 s"; diagnose; result
fi
run_row="$(psql_q "select process_id || '|' || (starter->>'subject') || '|' || coalesce(starter->>'clientId','') || '|' || correlation_id from process_run where id = '$run'")"
cid="${run_row##*|}"
decision="$(psql_q "select actor || '|' || decision || '|' || (details->>'rule') from audit_event where correlation_id = '$cid' and action = 'policy.decision' order by seq limit 1")"
fired="$(psql_q "select actor || '|' || subject || '|' || (details->>'process') || '|' || (details->>'run_id') from audit_event where correlation_id = '$cid' and action = 'trigger.fired'")"
tool_calls="$(psql_q "select count(*) from audit_event where action = 'tool.call' and subject = '$PROCESS'")"
if [[ "$run_row" == "$PROCESS|$BOT|triage-bot|$cid" && "$decision" == "$BOT|allow|role:issue_manager/process:$PROCESS" && "$fired" == "$BOT|$TRIGGER|$PROCESS|$run" && "$tool_calls" == 0 ]]; then
  pass trigger-fired "run $run of $PROCESS appeared with trigger $TRIGGER, starter $BOT; decision $decision; trigger.fired $fired; no tool call started it"
else
  fail trigger-fired "run: $run_row; decision: $decision; fired: $fired; tool calls of the process: $tool_calls"; diagnose; result
fi

# ---- run-visible (TRG-2, UI-8) ---------------------------------------------------------------------
alice_view="$(user_mcp alice get_process_run "{\"run_id\":\"$run\"}")"
bob_view="$(user_mcp bob get_process_run "{\"run_id\":\"$run\"}")"
alice_page="$(page_login alice "/app/processes/$run" 2>&1)" || { fail run-visible "page login: $alice_page"; result; }
bob_page="$(page_login bob "/app/processes/$run" 2>&1)" || { fail run-visible "page login: $bob_page"; result; }
page_alice="$(page_api "$alice_page" process-run "$run" 2>&1 || true)"
page_bob="$(page_api "$bob_page" process-run "$run" 2>&1 || true)"
if [[ "$(json "$alice_view" '.structuredContent.trigger')" == "$TRIGGER" && "$(json "$alice_view" '.structuredContent.run_id')" == "$run" &&
  -z "$(json "$bob_view" '.structuredContent.run_id')" && "$(json "$page_alice" '.status')" == 200 && "$(json "$page_alice" '.body.trigger')" == "$TRIGGER" &&
  "$(json "$page_alice" '.body.steps[0].wait')" == time && "$(json "$page_bob" '.status')" == 404 ]]; then
  pass run-visible "alice: get_process_run → trigger $TRIGGER, page 200 (step settle is a wait for a time); bob: no run, page 404"
else
  fail run-visible "alice: ${alice_view:0:400}; bob: ${bob_view:0:300}; alice page: ${page_alice:0:400}; bob page: ${page_bob:0:200}"
fi

# ---- wait-step (PRC-11) and write-submitted (TRG-2, PRC-6) -----------------------------------------
cs=""
if poll_run "$run" "r.steps[3]?.changeset_id" 240; then
  cs="$(json "$RUN" '.structuredContent.steps[3].changeset_id')"
  poll_cs_db "$cs" '^(pending_approval|failed|cancelled|expired)$' 180 || true
fi
waited="$(psql_q "select string_agg(details->>'status', ',' order by seq) || '|' || floor(extract(epoch from max(ts) - min(ts))) from audit_event where correlation_id = '$cid' and action = 'process.step' and details->>'step' = 'settle'")"
wait_statuses="${waited%%|*}"
wait_seconds="${waited##*|}"
if [[ "$wait_statuses" == "waiting,completed" && "$wait_seconds" =~ ^[0-9]+$ ]] && ((wait_seconds >= 60 && wait_seconds < 200)); then
  pass wait-step "step settle: $wait_statuses, $wait_seconds s between the two (wait: 60 seconds)"
else
  fail wait-step "step settle: '$wait_statuses' after '$wait_seconds' s; run: ${RUN:0:500}"; diagnose
fi
dave="$(page_login dave 2>&1)" || { fail write-submitted "page login: $dave"; result; }
view="$(page_api "$dave" changeset "${cs:-none}" 2>&1 || true)"
targets="$(json "$view" '.body.stats.included')"
hash="$(json "$view" '.body.hash')"
alice_cs="$(json "$(user_mcp alice get_changeset "{\"changeset_id\":\"${cs:-none}\"}")" '.structuredContent.changeset.id')"
requester="$(psql_q "select requester from change_set where id = '${cs:-00000000-0000-0000-0000-000000000000}'" 2>/dev/null || true)"
if [[ -n "$cs" && "${POLL_STATUS:-}" == pending_approval && "$targets" == 5 && "$hash" =~ ^sha256:[0-9a-f]{64}$ && "$requester" == "$BOT" && -z "$alice_cs" && "$(gitea_labels "$ISSUES")" == "$SEEDED" ]]; then
  pass write-submitted "step defer: change-set $cs of $requester is $POLL_STATUS ($targets items on dave's approval page, hash $hash) without anybody submitting it; alice, who sees the run, is not shown the account's change-set; Gitea unchanged"
else
  fail write-submitted "change-set '$cs' status '${POLL_STATUS:-}' items '$targets' hash '$hash' requester '$requester' shown to alice: '$alice_cs'; run: ${RUN:0:500}; Gitea $(gitea_labels "$ISSUES")"; diagnose; result
fi

# ---- unattended-stopped (NTF-1, TRG-2) -------------------------------------------------------------
# What the listener was sent so far, as a JSON list of bodies; [] when it cannot be read.
hook_messages() { compose exec -T webhook-listener node -e "fetch('http://127.0.0.1:8080/messages').then((r) => r.text()).then((t) => console.log(t), () => console.log('[]'))" 2>/dev/null || echo '[]'; }
# How many of the bodies name $1.
hook_count() { node -e 'const m=JSON.parse(process.argv[1]);console.log(m.filter((b)=>b.includes(process.argv[2])).length)' "$(hook_messages)" "$1" 2>/dev/null || echo 0; }
urun=""
if poll_sql "select id from process_run where trigger = '$UTRIGGER' and status <> 'running' order by created_at limit 1" 300 '^[0-9a-f-]{36}$'; then urun="$SQL_VALUE"; fi
urow="$(psql_q "select status || '|' || coalesce(stop_code,'') || '|' || (starter->>'subject') from process_run where id = '${urun:-00000000-0000-0000-0000-000000000000}'" 2>/dev/null || true)"
ustep="$(psql_q "select status || '|' || coalesce(code,'') from process_run_step where run_id = '${urun:-00000000-0000-0000-0000-000000000000}' and step_id = 'mark'" 2>/dev/null || true)"
# The step's change-set: the one that names the run.
ucs_status="$(psql_q "select string_agg(status, ',') from change_set where process_run_id = '${urun:-00000000-0000-0000-0000-000000000000}'" 2>/dev/null || true)"
ulink="$API/app/processes/$urun"
deadline=$((SECONDS + 90))
until [[ "$(hook_count "$ulink")" != 0 ]] || ((SECONDS >= deadline)); do sleep 3; done
# The dispatcher looks every five seconds: four more looks must add nothing.
sleep 20
told="$(hook_count "$ulink")"
message="$(node -e 'const m=JSON.parse(process.argv[1]).find((b)=>b.includes(process.argv[2]));console.log(m===undefined?"":(JSON.parse(m).text??""))' "$(hook_messages)" "$ulink" 2>/dev/null || true)"
leaked="$(hook_count "$MARKER")"
outbox="$(psql_q "select string_agg(kind || ':' || state, ',') from notification_outbox where process_run_id = '${urun:-00000000-0000-0000-0000-000000000000}'" 2>/dev/null || true)"
notified="$(psql_q "select details->>'notified' from audit_event where action = 'process.ended' and details->>'run_id' = '$urun'" 2>/dev/null || true)"
if [[ "$urow" == "stopped|unconfirmed_write|service:unattended-bot" && "$ustep" == "stopped|no_approval_required" && "$ucs_status" == prepared &&
  "$told" == 1 && "$message" == *"$UTITLE"* && "$message" == *unconfirmed_write* && "$message" == *"at step mark"* && "$leaked" == 0 &&
  "$outbox" == "run_stopped:sent" && "$notified" == 1 && "$(gitea_labels "$ISSUES")" == "$SEEDED" ]]; then
  pass unattended-stopped "run $urun of $UPROCESS: $urow, step mark $ustep (change-set $ucs_status); the webhook was told once: \"$message\"; no message holds the input's marker; outbox $outbox; process.ended notified $notified; Gitea unchanged"
else
  fail unattended-stopped "run '$urun': '$urow'; step mark: '$ustep' (change-set '$ucs_status'); messages naming the run: $told; message: '${message:0:300}'; messages holding the marker: $leaked; outbox: '$outbox'; notified: '$notified'; Gitea $(gitea_labels "$ISSUES")"; diagnose
fi

# ---- runs-listed (UI-11, PRC-13) -------------------------------------------------------------------
# ids of the runs an answer lists, sorted, space-separated; $2 is the path to the list.
ids_of() { node -e "try{console.log((JSON.parse(process.argv[1])$2??[]).map((r)=>r.run_id??r.id).sort().join(' '))}catch{console.log('?')}" "$1"; }
both="$(printf '%s\n' "$run" "$urun" | sort | tr '\n' ' ' | sed 's/ $//')"
alice_tool="$(user_mcp alice list_process_runs '{"limit":50}')"
alice_stopped="$(user_mcp alice list_process_runs '{"status":"stopped"}')"
bob_tool="$(user_mcp bob list_process_runs '{}')"
bob_tools="$(user_client bob --list)"
alice_list="$(page_api "$alice_page" process-runs 2>&1 || true)"
alice_list_stopped="$(page_api "$alice_page" process-runs status=stopped 2>&1 || true)"
alice_bad="$(page_api "$alice_page" process-runs status=bogus 2>&1 || true)"
alice_startable="$(page_api "$alice_page" processes 2>&1 || true)"
bob_list="$(page_api "$bob_page" process-runs 2>&1 || true)"
urow_tool="$(node -e 'try{const r=JSON.parse(process.argv[1]).structuredContent.runs.find((x)=>x.run_id===process.argv[2]);console.log([r.status,r.stop_code,r.trigger,r.mine,r.pageUrl].join("|"))}catch{console.log("")}' "$alice_tool" "$urun")"
# Every run alice is shown is one a trigger started for a process her role lists; the two are among them.
has_both() { [[ " $1 " == *" $run "* && " $1 " == *" $urun "* ]]; }
if has_both "$(ids_of "$alice_tool" '.structuredContent.runs')" && has_both "$(ids_of "$alice_list" '.body.runs')" &&
  [[ "$urow_tool" == "stopped|unconfirmed_write|$UTRIGGER|false|$ulink" &&
  " $(ids_of "$alice_stopped" '.structuredContent.runs') " == *" $urun "* && " $(ids_of "$alice_stopped" '.structuredContent.runs') " != *" $run "* &&
  " $(ids_of "$alice_list_stopped" '.body.runs') " == *" $urun "* && " $(ids_of "$alice_list_stopped" '.body.runs') " != *" $run "* &&
  "$(json "$alice_list" '.status')" == 200 && "$(json "$alice_bad" '.status')" == 400 &&
  "$(json "$alice_startable" '.body.processes.map((p)=>p.id).sort().join(",")')" == "$PROCESS,$UPROCESS" &&
  -z "$(json "$bob_tool" '.structuredContent')" && "$bob_tools" != *list_process_runs* && "$bob_tools" == *lookup_order* &&
  "$(json "$bob_list" '.status')" == 200 && "$(json "$bob_list" '.body.runs.length')" == 0 ]]; then
  pass runs-listed "alice: list_process_runs and the page list both hold the runs $both; the unattended one reads $urow_tool; status=stopped holds it and not the running one; status=bogus → 400; she can start $PROCESS and $UPROCESS. bob: no such tool, the page lists no run"
else
  fail runs-listed "alice tool: ${alice_tool:0:500}; stopped: ${alice_stopped:0:300}; page: ${alice_list:0:500}; page stopped: ${alice_list_stopped:0:300}; bad: ${alice_bad:0:120}; startable: ${alice_startable:0:300}; bob tool: ${bob_tool:0:200}; bob page: ${bob_list:0:200}"
fi

# ---- firing-skipped (TRG-3) ------------------------------------------------------------------------
poll_sql "select count(*) from audit_event where action = 'trigger.skipped' and subject = '$TRIGGER' and details->>'reason' = 'previous_run_running'" 150 '^[1-9][0-9]*$' || true
skipped="$SQL_VALUE"
runs_now="$(psql_q "select count(*) from process_run where trigger = '$TRIGGER'")"
if [[ "$skipped" =~ ^[1-9][0-9]*$ && "$runs_now" == 1 ]]; then
  pass firing-skipped "$skipped firing(s) audited as trigger.skipped (previous_run_running) while run $run waits; still one run of the trigger"
else
  fail firing-skipped "trigger.skipped rows: '$skipped'; runs of the trigger: $runs_now"; diagnose
fi

# ---- skipped-told-once (TRG-2, NTF-1) --------------------------------------------------------------
# One notice per trigger, reason, UTC day and channel: a run of this script over midnight UTC is told
# once per day, so the days are counted, and there must be more skipped firings than days.
SKIPS="from audit_event where action = 'trigger.skipped' and subject = '$TRIGGER' and details->>'reason' = 'previous_run_running'"
NOTICE="($TRIGGER) did not happen: its previous run is still running (previous_run_running)"
poll_sql "select count(*) > count(distinct (ts at time zone 'UTC')::date) $SKIPS" 200 '^t$' || true
deadline=$((SECONDS + 90))
until [[ "$(hook_count "$NOTICE")" != 0 ]] || ((SECONDS >= deadline)); do sleep 3; done
# The dispatcher looks every five seconds: four more looks must add nothing.
sleep 20
skips="$(psql_q "select count(*) || '|' || count(distinct (ts at time zone 'UTC')::date) || '|' || string_agg(distinct details->>'notified', ',') $SKIPS" 2>/dev/null || true)"
IFS='|' read -r skip_rows skip_days skip_notified <<<"$skips"
told="$(hook_count "$NOTICE")"
message="$(node -e 'const m=JSON.parse(process.argv[1]).find((b)=>b.includes(process.argv[2]));console.log(m===undefined?"":(JSON.parse(m).text??""))' "$(hook_messages)" "$NOTICE" 2>/dev/null || true)"
leaked="$(hook_count "$MARKER")"
notices="$(psql_q "select count(*) || '|' || string_agg(distinct state, ',') from trigger_notification where trigger_id = '$TRIGGER' and reason = 'previous_run_running'" 2>/dev/null || true)"
sent="$(psql_q "select count(*) from audit_event where action = 'notification.sent' and subject = '$TRIGGER' and details->>'kind' = 'trigger_not_started' and details->>'reason' = 'previous_run_running'" 2>/dev/null || true)"
still="$(psql_q "select status from process_run where id = '$run'" 2>/dev/null || true)"
if [[ "$skip_rows" =~ ^[0-9]+$ && "$skip_days" =~ ^[12]$ ]] && ((skip_rows > skip_days)) &&
  [[ "$skip_notified" == 1 && "$told" == "$skip_days" && "$notices" == "$skip_days|sent" && "$sent" == "$skip_days" && "$message" == *"$API/app/processes" && "$message" != *acme/website* && "$leaked" == 0 && "$still" == running ]]; then
  pass skipped-told-once "$skip_rows firings skipped behind run $run on $skip_days UTC day(s); the webhook was told $told time(s): \"$message\"; trigger_notification $notices; notification.sent $sent; the message holds nothing of the input"
else
  fail skipped-told-once "skipped rows|days|notified: '$skips'; messages: $told; message: '${message:0:300}'; trigger_notification: '$notices'; notification.sent: '$sent'; messages holding the marker: $leaked; run: '$still'"; diagnose
fi

# ---- run-completed (PRC-6, PRC-7) ------------------------------------------------------------------
view="$(page_api "$dave" changeset "$cs" 2>&1 || true)"
approve_hash="$(json "$view" '.body.hash')"
approve_count="$(json "$view" '.body.stats.included')"
approve="$(page_api "$dave" decide "$cs" approve "${approve_hash:-x}" "${approve_count:-0}" 2>&1 || true)"
poll_cs_db "$cs" "$TERMINAL" 300 || true
poll_run "$run" "r.status !== 'running'" 120 || true
labels="$(gitea_labels "$ISSUES")"
if [[ "$approve_hash" == "$hash" && "$approve_count" == 5 && "$(json "$approve" '.status')" == 200 && "$POLL_STATUS" == completed &&
  "$(json "$RUN" '.structuredContent.status')" == completed && "$labels" == "$DEFERRED" ]]; then
  pass run-completed "dave: decide approve $approve_hash 5 → $approve; change-set $POLL_STATUS; run completed; Gitea $labels"
else
  fail run-completed "decide=$approve (hash $approve_hash, count $approve_count); change-set=$POLL_STATUS; run=${RUN:0:500}; Gitea $labels"; result
fi

# ---- next-firing-guarded (TRG-3, PRC-7) ------------------------------------------------------------
if poll_sql "select id from process_run where trigger = '$TRIGGER' and id <> '$run' and status <> 'running' order by created_at limit 1" 300 '^[0-9a-f-]{36}$'; then
  run2="$SQL_VALUE"
  second="$(psql_q "select status || '|' || coalesce(stop_code,'') from process_run where id = '$run2'")"
  code2="$(psql_q "select code from process_run_step where run_id = '$run2' and step_id = 'defer'")"
  if [[ "$second" == "stopped|requirement_failed" && "$code2" == already_deferred && "$(gitea_labels "$ISSUES")" == "$DEFERRED" ]]; then
    pass next-firing-guarded "the next firing started run $run2, which waited and then stopped: $second, step defer code $code2; Gitea unchanged"
  else
    fail next-firing-guarded "run $run2: $second, step defer code '$code2'"; diagnose
  fi
else
  fail next-firing-guarded "no second run of the trigger ended within 300 s"; diagnose
fi

# ---- trigger-removed (TRG-3, CFG-2) ----------------------------------------------------------------
# Both processes without their `triggers` blocks, applied as one new revision.
node -e '
  const fs = require("fs");
  for (const file of process.argv.slice(1)) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const from = lines.findIndex((l) => l === "    triggers:");
    const to = lines.findIndex((l) => l === "    steps:");
    if (from < 0 || to < from) process.exit(1);
    lines.splice(from, to - from);
    fs.writeFileSync(file, lines.join("\n"));
  }
' "$MANDATE_ACCEPT_CONFIG_DIR/processes.yaml" "$MANDATE_ACCEPT_CONFIG_DIR/unattended.yaml" || { fail trigger-removed "could not take the triggers out of the generated configuration"; result; }
apply="$(compose exec -T api node dist/cli.js config apply /etc/mandate/config --actor acceptance 2>&1 || true)"
deleted=""
deadline=$((SECONDS + 150))
while :; do
  deleted="$(compose logs --no-color worker 2>/dev/null | grep -c '"deleted":2.*trigger schedules changed' || true)"
  [[ "$deleted" =~ ^[1-9] ]] && break
  ((SECONDS >= deadline)) && break
  sleep 3
done
# Two full minutes of the every-minute schedule: nothing may fire any more.
before="$(psql_q "select count(*) from audit_event where action like 'trigger.%'")"
sleep 130
after="$(psql_q "select count(*) from audit_event where action like 'trigger.%'")"
if [[ "$deleted" =~ ^[1-9] && "$before" == "$after" && "$before" =~ ^[1-9][0-9]*$ ]]; then
  pass trigger-removed "config apply ($(tr '\n' '|' <<<"${apply:0:200}")); the worker deleted both schedules; trigger rows before and after 130 s: $before = $after"
else
  fail trigger-removed "config apply: ${apply:0:400}; worker log lines for the deletion: '$deleted'; trigger rows $before → $after"; diagnose
fi

result
