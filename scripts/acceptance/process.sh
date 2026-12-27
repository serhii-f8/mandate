#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Acceptance of the process layer (SPEC section 5.13, ADR 0080) on the composed stack against the
# Gitea sandbox, with the example process `examples/processes/defer-triage.yaml` bound to the preset
# @mandate/gitea-issues:
#   sandbox-gitea-ready, stack-healthy;
#   process-listed      alice (role issue_manager lists the process) is listed `triage.defer` and the
#                       run tools; bob (support) is not, and his call is answered as an unknown tool
#                       and audited as a denial (PRC-3, PRC-4, SEC-11);
#   gitea-credential    carol enters the token on the credential page and the connection test passes;
#   run-waits           alice starts the process; the run reads the open `wontfix` issues through the
#                       preset's paging (no issue here, five in the second run: never more than one
#                       page with items, so walking several pages is proven by unit tests, not here),
#                       the guard holds, the write step is prepared as her change-set with the
#                       five open `triage` issues and submitted for approval as her (PRC-6); nothing
#                       is written to Gitea before the approval;
#   run-page            the run's page answers alice 200 with the steps and dave 404; the change-set
#                       page names the run (UI-8, APR-5);
#   run-completed       dave approves on the page with the hash and count he sees; the change-set
#                       executes, the run ends `completed`, and Gitea has the labels (PRC-7);
#   run-data-cleared    the finished run holds no input and no step result in the database (PRC-10);
#   run-guard-stops     a second start stops `requirement_failed` with the code `already_deferred`
#                       and prepares no change-set (PRC-7);
#   step-rolled-back    alice rolls the step back on the page; Gitea has the seeded labels again (PRC-8);
#   run-audit           the first run's audit rows share the correlation ID of its start, the starter
#                       as actor, and hold no input value (PRC-9, SEC-3);
#   run-cancel          a third run, waiting for approval, is cancelled by its starter: the run ends
#                       `cancelled`, its change-set stays hers and she cancels it (PRC-7).
# Tests the committed HEAD (a fresh clone sees only commits), with a Compose override that mounts a
# generated configuration and joins the api and the worker to the sandbox network `mandate-sandbox`.
# The Gitea sandbox (port MANDATE_GITEA_PORT, default 4391) is brought up and seeded idempotently;
# the seed resets issues 1-6 and 30 only, so the script restores what it changed itself.
# Prints one PASS/FAIL line per check and `# RESULT: PASS|FAIL`; exits non-zero if any fails.
# Runs in CI (job `acceptance`): it builds the images and brings the sandbox up itself.
# Secrets: access tokens, the Gitea tokens and session cookies travel through variables, stdin and the
# environment of node only, never argv; they are never printed or written to a file.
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
PROJECT="mandate-accept-process-$$"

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

compose() { docker compose -p "$PROJECT" -f compose.yaml -f scripts/acceptance/process.compose.yaml "$@"; }

# Set before the trap, so that an exit before the sandbox is up finds them empty, not unset.
GTOKEN=''
SEED_TOKEN=''

cleanup() {
  # A CI job names a directory to keep the stack's logs in: after the trap nothing else is left of it.
  if [[ -n "${MANDATE_ACCEPT_LOG_DIR:-}" ]]; then (cd "$WORK/mandate" 2>/dev/null && mkdir -p "$MANDATE_ACCEPT_LOG_DIR" && compose logs --no-color >"$MANDATE_ACCEPT_LOG_DIR/process.log" 2>&1) || true; fi
  (cd "$WORK/mandate" 2>/dev/null && compose down -v --remove-orphans >/dev/null 2>&1) || true
  # Whatever stopped the script, the sandbox gets its seeded labels back: the other acceptance
  # scripts expect them. After the stack is down, so a worker that is still executing cannot write
  # after the restore. Best effort; without a token there is nothing to restore with.
  if [[ -n "$GTOKEN" ]]; then restore_labels >/dev/null 2>&1 || true; fi
  unset GTOKEN SEED_TOKEN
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
PROCESS=triage.defer
START_ARGS='{"scope":"acme/website"}'

echo "# Process acceptance of ${SHA:0:12} (project $PROJECT, api port $MANDATE_API_PORT)"

git clone --quiet --no-local --no-checkout "$REPO" "$WORK/mandate"
git -C "$WORK/mandate" checkout --quiet --detach "$SHA"
cd "$WORK/mandate"

# The configuration: deploy/config, the example process as it is in the repository, the Gitea
# binding, and roles for the bundled users (alice content, bob support, carol admins, dave content-leads).
mkdir -p "$MANDATE_ACCEPT_CONFIG_DIR"
cp deploy/config/*.yaml "$MANDATE_ACCEPT_CONFIG_DIR/"
cp examples/processes/defer-triage.yaml "$MANDATE_ACCEPT_CONFIG_DIR/processes.yaml"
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
roles:
  - id: issue_manager
    grants:
      - { operation: issues.search, id: website-issues, scope: { scope: [acme/website] } }
      - { operation: issues.get_many, id: website-get, scope: { scope: [acme/website] } }
      - { operation: issues.set_labels, id: website-labels, scope: { scope: [acme/website] } }
    approval: { required: always, steps: [{ role: content_lead }], allow_widget: false }
    processes: [triage.defer]
  - id: content_lead
    grants: []
  - id: support_agent
    grants:
      - { operation: support.lookup_order }
  - { id: gitea_admin, grants: [], manage_credentials: [gitea-integration] }
role_mapping:
  - { group: content, roles: [issue_manager] }
  - { group: content-leads, roles: [content_lead] }
  - { group: support, roles: [support_agent] }
  - { group: admins, roles: [gitea_admin] }
YAML

# The Gitea sandbox is up and seeded (both idempotent); GTOKEN is a write:issue token.
if bash "$REPO/deploy/sandbox/gitea/up.sh" >"$WORK/gitea.log" 2>&1 &&
  SEED_TOKEN="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:organization,write:repository,write:issue 2>>"$WORK/gitea.log")" &&
  GITEA_SANDBOX_TOKEN="$SEED_TOKEN" node "$REPO/deploy/sandbox/gitea/seed.mjs" "$GITEA" >>"$WORK/gitea.log" 2>&1 &&
  GTOKEN="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:issue 2>>"$WORK/gitea.log")" && [[ "$GTOKEN" =~ ^[0-9a-f]{40}$ ]] &&
  restore_labels 2>>"$WORK/gitea.log" && [[ "$(gitea_labels "$ISSUES")" == "$SEEDED" ]]; then
  unset SEED_TOKEN
  pass sandbox-gitea-ready "$(grep -o 'GITEA UP.*' "$WORK/gitea.log" | tail -1); $(grep -o 'SEEDED gitea.*' "$WORK/gitea.log" | tail -1); issues $ISSUES carry [bug, triage]"
else
  fail sandbox-gitea-ready "see sandbox output below"; tail -30 "$WORK/gitea.log"; result
fi

if compose up -d --build --wait >"$WORK/up.log" 2>&1; then
  pass stack-healthy "docker compose up -d --build --wait"
else
  fail stack-healthy "see compose output below"; tail -40 "$WORK/up.log"; compose ps -a; compose logs --no-color api worker | tail -60; result
fi

# ---- process-listed (PRC-3, PRC-4, SEC-11) --------------------------------------------------------
tools_alice="$(user_client alice --list)"
tools_bob="$(user_client bob --list)"
denied="$(user_mcp bob "$PROCESS" "$START_ARGS")"
# The client throws on an unknown tool, so there is no correlation ID to look the row up by.
deny_rows="$(psql_q "select count(*) from audit_event where action = 'policy.decision' and decision = 'deny' and details->>'reason' = 'no_grant' and (subject = '$PROCESS' or details::text like '%$PROCESS%')" 2>&1 || true)"
if [[ "$(json "$tools_alice" ".tools.includes(\"$PROCESS\")")" == true && "$(json "$tools_alice" '.tools.includes("get_process_run")')" == true &&
  "$(json "$tools_alice" '.tools.includes("cancel_process_run")')" == true && "$(json "$tools_bob" ".tools.includes(\"$PROCESS\")")" == false &&
  "$(json "$tools_bob" '.tools.includes("get_process_run")')" == false && "$denied" == *"Tool $PROCESS not found"* && "$deny_rows" == 1 ]]; then
  pass process-listed "alice lists $PROCESS, get_process_run, cancel_process_run; bob lists none of them; bob's call → Tool $PROCESS not found, audited as one denial with the reason no_grant"
else
  fail process-listed "alice: $(json "$tools_alice" '.tools'); bob: $(json "$tools_bob" '.tools'); bob's call: ${denied:0:400}; no_grant denials for the process: $deny_rows"
  result
fi

# ---- gitea-credential ------------------------------------------------------------------------------
carol="$(page_login carol /app/credentials 2>&1)" || { fail gitea-credential "page login: $carol"; result; }
put="$(page_api "$carol" put-credential gitea-integration <<<"$GTOKEN" 2>&1 || true)"
conn_test="$(page_api "$carol" test gitea 2>&1 || true)"
if [[ "$put" == '{"status":204}' && "$(json "$conn_test" '.body.ok')" == true ]]; then
  pass gitea-credential "carol: put-credential gitea-integration → $put; test gitea → $(json "$conn_test" '.body')"
else
  fail gitea-credential "put-credential: $put; test: ${conn_test:0:800}"; result
fi

# ---- run-waits (PRC-4, PRC-5, PRC-6) ---------------------------------------------------------------
started="$(user_mcp alice "$PROCESS" "$START_ARGS")"
run="$(json "$started" '.structuredContent.run_id')"
start_cid="$(json "$started" '.correlationId')"
cs=""
if [[ -n "$run" ]] && poll_run "$run" "r.steps[2]?.changeset_id" 120; then
  cs="$(json "$RUN" '.structuredContent.steps[2].changeset_id')"
  poll_cs "$cs" '^(pending_approval|failed|cancelled|expired)$' 180 || true
fi
# Target IDs are strings and listed in string order; the check compares them as numbers.
targets="$(json "${POLL:-}" '.structuredContent.items.map((i)=>Number(i.targetId)).sort((a,b)=>a-b).join(" ")')"
hash="$(json "${POLL:-}" '.structuredContent.changeset.hash')"
poll_run "${run:-none}" "r.status" 10 || true
if [[ -n "$run" && -n "$cs" && "${POLL_STATUS:-}" == pending_approval && "$targets" == "$ISSUES" &&
  "$(json "$RUN" '.structuredContent.status')" == running && "$(json "$RUN" '.structuredContent.steps.map((s)=>s.id+":"+s.status).join(",")')" == "deferred:read_done,untriaged:read_done,defer:waiting" &&
  "$(gitea_labels "$ISSUES")" == "$SEEDED" ]]; then
  pass run-waits "alice: $PROCESS $START_ARGS → run $run; steps deferred:read_done, untriaged:read_done, defer:waiting on change-set $cs ($POLL_STATUS, targets $targets, hash $hash); Gitea unchanged"
else
  fail run-waits "start: ${started:0:300}; run: $(json "$RUN" '.structuredContent'); change-set $cs status ${POLL_STATUS:-} targets '$targets'; Gitea $(gitea_labels "$ISSUES")"
  compose logs --no-color worker api | grep -iE 'process|error|warn' | tail -30 | cut -c1-600
  restore_labels || true
  result
fi

# ---- run-page (UI-8, APR-5) ------------------------------------------------------------------------
alice_page="$(page_login alice "/app/processes/$run" 2>&1)" || { fail run-page "page login: $alice_page"; result; }
dave="$(page_login dave 2>&1)" || { fail run-page "page login: $dave"; result; }
page_alice="$(page_api "$alice_page" process-run "$run" 2>&1 || true)"
page_dave="$(page_api "$dave" process-run "$run" 2>&1 || true)"
cs_page="$(page_api "$dave" changeset "$cs" 2>&1 || true)"
if [[ "$(json "$page_alice" '.status')" == 200 && "$(json "$page_alice" '.body.title')" == "Defer untriaged issues" &&
  "$(json "$page_alice" '.body.steps.map((s)=>s.id+":"+s.operation+":"+s.status).join(",")')" == "deferred:issues.search:read_done,untriaged:issues.search:read_done,defer:issues.set_labels:waiting" &&
  "$(json "$page_alice" '.body.steps[2].changeset.id')" == "$cs" && "$(json "$page_dave" '.status')" == 404 &&
  "$(json "$cs_page" '.body.run.id')" == "$run" && "$(json "$cs_page" '.body.run.step')" == defer && "$(json "$cs_page" '.body.run.visible')" == false ]]; then
  pass run-page "alice: GET process-runs/$run → 200, steps $(json "$page_alice" '.body.steps.map((s)=>s.id+":"+s.status).join(",")'); dave → 404; dave's change-set page names the run: $(json "$cs_page" '.body.run')"
else
  fail run-page "alice: ${page_alice:0:600}; dave: ${page_dave:0:200}; change-set page run: $(json "$cs_page" '.body.run')"
fi

# ---- run-completed (PRC-6, PRC-7) ------------------------------------------------------------------
view="$(page_api "$dave" changeset "$cs" 2>&1 || true)"
approve_hash="$(json "$view" '.body.hash')"
approve_count="$(json "$view" '.body.stats.included')"
approve="$(page_api "$dave" decide "$cs" approve "${approve_hash:-x}" "${approve_count:-0}" 2>&1 || true)"
poll_cs "$cs" "$TERMINAL" 300 || true
poll_run "$run" "r.status !== 'running'" 120 || true
labels="$(gitea_labels "$ISSUES")"
if [[ "$approve_hash" == "$hash" && "$approve_count" == 5 && "$(json "$approve" '.status')" == 200 && "$POLL_STATUS" == completed &&
  "$(json "$RUN" '.structuredContent.status')" == completed && "$(json "$RUN" '.structuredContent.steps.map((s)=>s.id+":"+s.status).join(",")')" == "deferred:read_done,untriaged:read_done,defer:completed" &&
  "$labels" == "$DEFERRED" ]]; then
  pass run-completed "dave: decide approve $approve_hash 5 → $approve; change-set $POLL_STATUS; run completed (deferred:read_done, untriaged:read_done, defer:completed); Gitea $labels"
else
  fail run-completed "decide=$approve (hash $approve_hash, count $approve_count); change-set=$POLL_STATUS; run=${RUN:0:500}; Gitea $labels"
  restore_labels || true
  result
fi

# ---- run-data-cleared (PRC-10) ---------------------------------------------------------------------
kept="$(psql_q "select r.input::text || '|' || (select count(*) from process_run_step s where s.run_id = r.id and s.result is not null) || '|' || (select count(*) from process_run_step s where s.run_id = r.id) from process_run r where r.id = '$run'" 2>&1 || true)"
if [[ "$kept" == '{}|0|3' ]]; then
  pass run-data-cleared "run $run after its end: input {}, 0 of 3 steps with a stored result"
else
  fail run-data-cleared "input|steps with a result|steps = ${kept:0:300} (want {}|0|3)"
fi

# ---- run-guard-stops (PRC-7) -----------------------------------------------------------------------
second="$(user_mcp alice "$PROCESS" "$START_ARGS")"
run2="$(json "$second" '.structuredContent.run_id')"
poll_run "${run2:-none}" "r.status !== 'running'" 120 || true
if [[ -n "$run2" && "$(json "$RUN" '.structuredContent.status')" == stopped && "$(json "$RUN" '.structuredContent.stop_code')" == requirement_failed &&
  "$(json "$RUN" '.structuredContent.steps[2].code')" == already_deferred && -z "$(json "$RUN" '.structuredContent.steps[2].changeset_id')" ]]; then
  pass run-guard-stops "second run $run2 → stopped, requirement_failed, step defer code already_deferred, no change-set"
else
  fail run-guard-stops "start: ${second:0:400}; run: ${RUN:0:600}"
fi

# ---- step-rolled-back (PRC-8) ----------------------------------------------------------------------
deadline=$((SECONDS + 60))
while :; do
  rb="$(user_mcp alice rollback_changeset "{\"changeset_id\":\"$cs\",\"hash\":\"$hash\"}")"
  [[ "$(json "$rb" '.structuredContent.rollback.available')" == true ]] && break
  ((SECONDS >= deadline)) && break
  sleep 2
done
alice_fresh="$(page_login alice "/app/changesets/$cs" 2>&1)" || { fail step-rolled-back "page login: $alice_fresh"; restore_labels || true; result; }
page_rb="$(page_api "$alice_fresh" rollback "$cs" "$hash" 2>&1 || true)"
poll_cs "$cs" '^(rolled_back|failed)$' 300 || true
restored="$(gitea_labels "$ISSUES")"
if [[ "$(json "$page_rb" '.status')" == 200 && "$POLL_STATUS" == rolled_back && "$restored" == "$SEEDED" ]]; then
  pass step-rolled-back "alice: rollback $cs on the page → $page_rb; then $POLL_STATUS; Gitea $restored equals the seeded labels"
else
  fail step-rolled-back "offer: $(json "$rb" '.structuredContent.rollback'); page: $page_rb; status=$POLL_STATUS; Gitea $restored"
  restore_labels || true
fi

# ---- run-audit (PRC-9, SEC-3) ----------------------------------------------------------------------
audit="$(psql_q "select string_agg(action || case when action = 'process.step' then ':' || (details->>'step') || ':' || (details->>'status') else '' end, ',' order by seq) from audit_event where correlation_id = '${start_cid:-none}' and action like 'process.%'" 2>&1 || true)"
actors="$(psql_q "select string_agg(distinct actor, ',') from audit_event where correlation_id = '${start_cid:-none}' and action like 'process.%'" 2>&1 || true)"
alice_sub="$(psql_q "select requester from change_set where id = '$cs'" 2>&1 || true)"
leaked="$(psql_q "select count(*) from audit_event where correlation_id = '${start_cid:-none}' and action like 'process.%' and details::text ~ '(acme|website)'" 2>&1 || true)"
want_audit="process.started,process.step:deferred:read_done,process.step:untriaged:read_done,process.step:defer:waiting,process.step:defer:waiting,process.step:defer:completed,process.ended"
if [[ "$audit" == "$want_audit" && -n "$actors" && "$actors" == "$alice_sub" && "$leaked" == 0 ]]; then
  pass run-audit "correlation $start_cid: $audit; one actor, the requester of the change-set; no input value in the rows"
else
  fail run-audit "rows: $audit (want $want_audit); actors: $actors; requester: $alice_sub; rows with an input value: $leaked"
fi

# ---- run-cancel (PRC-7) ----------------------------------------------------------------------------
third="$(user_mcp alice "$PROCESS" "$START_ARGS")"
run3="$(json "$third" '.structuredContent.run_id')"
cs3=""
if [[ -n "$run3" ]] && poll_run "$run3" "r.steps[2]?.changeset_id" 120; then
  cs3="$(json "$RUN" '.structuredContent.steps[2].changeset_id')"
  poll_cs "$cs3" '^(pending_approval|failed|cancelled|expired)$' 180 || true
fi
cancel="$(user_mcp alice cancel_process_run "{\"run_id\":\"${run3:-none}\"}")"
poll_run "${run3:-none}" "r.status !== 'running'" 120 || true
left="$(json "$(user_mcp alice get_changeset "{\"changeset_id\":\"${cs3:-none}\"}")" '.structuredContent.changeset.status')"
cancel_cs="$(user_mcp alice cancel_changeset "{\"changeset_id\":\"${cs3:-none}\"}")"
poll_cs "${cs3:-none}" "$TERMINAL" 60 || true
if [[ -n "$cs3" && "$(json "$cancel" '.structuredContent.cancel')" == requested && "$(json "$RUN" '.structuredContent.status')" == cancelled &&
  "$left" == pending_approval && "$POLL_STATUS" == cancelled && "$(gitea_labels "$ISSUES")" == "$SEEDED" ]]; then
  pass run-cancel "third run $run3 waiting on $cs3: cancel_process_run → requested, run cancelled, change-set still $left; alice cancels it → $POLL_STATUS; Gitea unchanged"
else
  fail run-cancel "start: ${third:0:300}; cancel: ${cancel:0:300}; run: ${RUN:0:400}; change-set $cs3 was '$left', now '$POLL_STATUS', cancel answer ${cancel_cs:0:300}"
  restore_labels || true
fi

result
