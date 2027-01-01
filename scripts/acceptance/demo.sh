#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Acceptance of the demo (NFR-21, NFR-20, ADR 0098): `compose.demo.yaml` from a fresh clone to a
# change that alice asked for, dave approved and alice rolled back, with the start timed:
#   demo-built        `compose build` in the clone gives api and worker under the release names;
#   demo-up           `up -d --wait` returns 0 within 300 seconds, on the images just built;
#   demo-readyz       api's /readyz answers 200 with `demo` and `development_secrets`, the worker's
#                     with `development_secrets` only; each process said so once in its log (NFR-22);
#   demo-token        the log of `demo-seed` ends with the one token line, and the password of
#                     Gitea's administrator is in no service's log (SEC-3);
#   demo-credential   carol enters the token on the credential page; the connection test passes;
#   demo-tools        alice lists the reads, the write, the process and the report; bob none of them;
#   demo-prepared     alice finds the open issues of milestone 1.1 and asks for the label `wontfix`.
#                     `issues.set_labels` gives every issue of a call the same complete set, and the
#                     two issues carry different labels: two change-sets. Gitea is unchanged;
#   demo-not-her-own  alice, who holds the approver role too, cannot approve them (APR-2);
#   demo-approved     dave approves each with the hash and count of his page; Gitea has the labels;
#   demo-rolled-back  alice rolls each back on the page after a fresh login; Gitea has the old labels;
#   demo-audit        carol reads all of it on the audit page's API; alice gets 403;
#   demo-up-again     a second `up` changes nothing: no second token, the credential still works;
#   demo-token-kept   after all of it the Gitea token is in no line of the api and worker logs (SEC-3);
#   demo-down-up      `down -v` and `up`: a new token, and a connection without a credential;
#   demo-guide        the commands this script stands for are in docs/guide/quickstart.md, word for
#                     word. SKIP while that page does not exist.
# Tests the committed HEAD (a fresh clone sees only commits), in a project of its own on free ports: a
# demo that runs on this machine is not touched, and neither is the Gitea sandbox.
# It leaves the two images it built, under the release names; `docker compose pull` or `docker image rm`
# undoes that.
# Prints one PASS/FAIL line per check and `# RESULT: PASS|FAIL`; exits non-zero if any fails.
# Runs in CI (job `demo`).
# Secrets: access tokens, the Gitea token and password and session cookies travel through variables,
# stdin and the environment of node only, never argv, and are never printed. In the logs kept in
# MANDATE_ACCEPT_LOG_DIR (`demo.log`, and `demo-first.log` of the stack before `demo-down-up`) every value
# of 40 hex digits and the password of Gitea's administrator are replaced, and nothing else.
# Needs: docker with compose v2, git, node, curl, and `pnpm install` in this checkout.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SHA="$(git -C "$REPO" rev-parse HEAD)"
FAILED=0
MAX_UP_SECONDS=300
(($# == 0)) || { echo "usage: $0" >&2; exit 2; }

pass() { echo "PASS $1${2:+ — $2}"; }
fail() { echo "FAIL $1${2:+ — $2}"; FAILED=1; }
skip() { echo "SKIP $1${2:+ — $2}"; }
result() {
  if [[ "$FAILED" == 0 ]]; then echo "# RESULT: PASS"; else echo "# RESULT: FAIL"; fi
  exit "$FAILED"
}

WORK="$(mktemp -d)"
PROJECT="mandate-accept-demo-$$"

free_port() { node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"; }
MANDATE_API_PORT="$(free_port)" MANDATE_KEYCLOAK_PORT="$(free_port)" MANDATE_TEMPORAL_PORT="$(free_port)" MANDATE_POSTGRES_PORT="$(free_port)"
MANDATE_MAILPIT_PORT="$(free_port)" MANDATE_GITEA_PORT="$(free_port)"
export MANDATE_API_PORT MANDATE_KEYCLOAK_PORT MANDATE_TEMPORAL_PORT MANDATE_POSTGRES_PORT MANDATE_MAILPIT_PORT MANDATE_GITEA_PORT
export MANDATE_KEYCLOAK_PUBLIC_URL="http://localhost:${MANDATE_KEYCLOAK_PORT}"
export MANDATE_MCP_RESOURCE="http://localhost:${MANDATE_API_PORT}/mcp"
export MANDATE_PUBLIC_URL="http://localhost:${MANDATE_API_PORT}"
# The release names of the Compose file, whatever this shell has set.
unset MANDATE_IMAGE_API MANDATE_IMAGE_WORKER
GITEA="http://127.0.0.1:${MANDATE_GITEA_PORT}"
MCP="http://127.0.0.1:${MANDATE_API_PORT}/mcp"
API="$MANDATE_PUBLIC_URL"
# The default of compose.demo.yaml. Read by node and grep from the environment or a file descriptor.
GITEA_PASSWORD="${MANDATE_DEMO_GITEA_PASSWORD:-dev-only-Gitea-admin1}"

# What the quick start tells a person to type; demo-guide looks for it there.
GUIDE=docs/guide/quickstart.md
GUIDE_COMMANDS=(
  'docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml up -d --wait'
  'docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml logs --no-log-prefix demo-seed'
  'claude mcp add --transport http --client-id mandate-mcp --callback-port 33418 mandate http://localhost:8400/mcp'
)
compose() { docker compose -p "$PROJECT" -f compose.yaml -f compose.demo.yaml "$@"; }

# Replaces every token of Gitea (40 hex digits; a change-set's hash has 64) and the password on stdin.
redact() {
  GITEA_PASSWORD="$GITEA_PASSWORD" node -e '
    const lines = require("node:readline").createInterface({ input: process.stdin });
    lines.on("line", (l) => console.log(l.replace(/(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g, "<redacted>").replaceAll(process.env.GITEA_PASSWORD, "<redacted>")));'
}

# A CI job names a directory to keep the stack's logs in: after `down -v` nothing else is left of them.
# Keeps the logs of the running stack there, redacted, in the file $1.
keep_logs() {
  [[ -n "${MANDATE_ACCEPT_LOG_DIR:-}" ]] || return 0
  (cd "$WORK/mandate" 2>/dev/null && mkdir -p "$MANDATE_ACCEPT_LOG_DIR" && compose logs --no-color 2>&1 | redact >"$MANDATE_ACCEPT_LOG_DIR/$1") || true
}

cleanup() {
  keep_logs demo.log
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

# The labels of acme/website issues 11 and 12, read by Gitea's administrator from Gitea's own API, as
# {"11": [sorted names], "12": [...]}; {"error": ...} when a read fails.
gitea_labels() {
  GITEA_PASSWORD="$GITEA_PASSWORD" node -e '
    const [base] = process.argv.slice(1);
    const authorization = `Basic ${Buffer.from(`mandate-admin:${process.env.GITEA_PASSWORD}`).toString("base64")}`;
    (async () => {
      const out = {};
      for (const n of [11, 12]) {
        const res = await fetch(`${base}/api/v1/repos/acme/website/issues/${n}`, { headers: { authorization } });
        if (!res.ok) throw new Error(`issue ${n}: HTTP ${res.status}`);
        out[n] = (await res.json()).labels.map((l) => l.name).sort();
      }
      console.log(JSON.stringify(out));
    })().catch((e) => console.log(JSON.stringify({ error: String(e.message ?? e) })));
  ' "$GITEA"
}
SEEDED='{"11":["bug"],"12":["feature"]}'
CHANGED='{"11":["bug","wontfix"],"12":["feature","wontfix"]}'

seed_log() { compose logs --no-log-prefix --no-color demo-seed; }
token_lines() { grep -c '^DEMO TOKEN: ' <<<"$1" || true; }
# The token of a log whose last line is the token line; nothing when it is not.
token_of() { local last; last="$(tail -n 1 <<<"$1")"; if [[ "$last" =~ ^DEMO\ TOKEN:\ ([0-9a-f]{40})$ ]]; then echo "${BASH_REMATCH[1]}"; fi; }
# How often service $1 logged a line whose message is $2, or starts with it when $3 is `prefix`.
logged() {
  compose logs --no-log-prefix --no-color "$1" | node -e '
    const [want, mode] = process.argv.slice(1);
    let n = 0;
    require("node:readline").createInterface({ input: process.stdin })
      .on("line", (l) => { try { const { msg } = JSON.parse(l); if (mode === "prefix" ? msg?.startsWith(want) : msg === want) n += 1; } catch { /* not a log line of ours */ } })
      .on("close", () => console.log(n));' "$2" "${3:-exact}"
}
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }
running_image() { docker inspect -f '{{.Image}}' "$(compose ps -q "$1")" 2>/dev/null || true; }

echo "# Demo acceptance of ${SHA:0:12} (project $PROJECT, api port $MANDATE_API_PORT)"

git clone --quiet --no-local --no-checkout "$REPO" "$WORK/mandate"
git -C "$WORK/mandate" checkout --quiet --detach "$SHA"
cd "$WORK/mandate"

# ---- demo-built (NFR-20) ---------------------------------------------------------------------------
VERSION="$(json "$(cat package.json)" '.version')"
OWNER="$(sed -nE 's#.*git clone .*https://github\.com/([^/ ]+)/mandate\.git.*#\1#p' README.md | head -1)"
API_IMAGE="ghcr.io/$OWNER/mandate-api:$VERSION"
WORKER_IMAGE="ghcr.io/$OWNER/mandate-worker:$VERSION"
start=$SECONDS
if compose build >"$WORK/build.log" 2>&1; then
  built="$(compose config --images api worker | sort -u | tr '\n' ' ')"
  api_built="$(image_id "$API_IMAGE")" worker_built="$(image_id "$WORKER_IMAGE")"
  if [[ "$built" == *"$API_IMAGE "* && "$built" == *"$WORKER_IMAGE "* && -n "$api_built" && -n "$worker_built" ]]; then
    pass demo-built "docker compose build → $API_IMAGE and $WORKER_IMAGE, in $((SECONDS - start)) s"
  else
    fail demo-built "the Compose files name $built; want $API_IMAGE ($api_built) and $WORKER_IMAGE ($worker_built)"; result
  fi
else
  fail demo-built "see the build's output below"; tail -40 "$WORK/build.log"; result
fi

# ---- demo-up (NFR-21) ------------------------------------------------------------------------------
start=$SECONDS
if compose up -d --wait >"$WORK/up.log" 2>&1; then
  took=$((SECONDS - start))
  if ((took > MAX_UP_SECONDS)); then
    fail demo-up "ready after $took s, more than $MAX_UP_SECONDS s"
  elif [[ "$(running_image api)" != "$api_built" || "$(running_image worker)" != "$worker_built" ]]; then
    fail demo-up "api or worker does not run the image built from this commit"; result
  else
    pass demo-up "docker compose up -d --wait → ready in $took s (limit $MAX_UP_SECONDS s), on the images just built"
  fi
else
  fail demo-up "see compose output below"; tail -40 "$WORK/up.log"; compose ps -a; compose logs --no-color api worker demo-seed 2>&1 | tail -60 | redact; result
fi

# ---- demo-readyz (NFR-21, NFR-22, NFR-10) ----------------------------------------------------------
ready_status="$(curl -s -o "$WORK/readyz.json" -w '%{http_code}' "$API/readyz" || true)"
ready="$(cat "$WORK/readyz.json" 2>/dev/null || true)"
# The worker's port is not published.
worker_ready="$(compose exec -T worker node -e "fetch('http://127.0.0.1:8081/readyz').then(async (r) => console.log(JSON.stringify({ status: r.status, body: await r.json() })))" 2>&1 || true)"
SECRETS_LINE='development secrets in use: '
said="$(logged api 'demo installation') $(logged api "$SECRETS_LINE" prefix) $(logged worker 'demo installation') $(logged worker "$SECRETS_LINE" prefix)"
if [[ "$ready_status" == 200 && "$(json "$ready" '.demo')" == true && "$(json "$ready" '.development_secrets')" == true &&
  "$(json "$worker_ready" '.status')" == 200 && "$(json "$worker_ready" '.body.development_secrets')" == true &&
  "$(json "$worker_ready" '.body.demo===undefined')" == true && "$said" == "1 1 0 1" ]]; then
  pass demo-readyz "api /readyz → 200, demo and development_secrets true; worker → 200, development_secrets true, no demo; each process logged its warnings once"
else
  fail demo-readyz "api: $ready_status $ready; worker: $worker_ready; lines 'demo installation' and 'development secrets' of api, then of worker: $said (want 1 1 0 1)"
fi

# ---- demo-token (NFR-21, SEC-3) --------------------------------------------------------------------
seeded_log="$(seed_log 2>&1 || true)"
TOKEN="$(token_of "$seeded_log")"
compose logs --no-color >"$WORK/all.log" 2>&1 || true
password_lines="$(grep -cF -f /dev/fd/3 "$WORK/all.log" 3<<<"$GITEA_PASSWORD" || true)"
# The same file holds the token line, so an empty or cut file does not pass for a clean one.
if [[ -n "$TOKEN" && "$(token_lines "$seeded_log")" == 1 && "$password_lines" == 0 && "$(grep -c 'DEMO TOKEN: ' "$WORK/all.log")" == 1 ]]; then
  pass demo-token "the log of demo-seed ends with its one line DEMO TOKEN: <40 hex digits>; the administrator's password is in no service's log"
else
  fail demo-token "token line last: $([[ -n "$TOKEN" ]] && echo yes || echo no); token lines: $(token_lines "$seeded_log"); lines with the administrator's password: $password_lines; log: $(redact <<<"$seeded_log")"
fi
rm -f "$WORK/all.log"
[[ -n "$TOKEN" ]] || result

# ---- demo-credential (UI-5, CONN-7) ----------------------------------------------------------------
carol="$(page_login carol /app/credentials 2>&1)" || { fail demo-credential "page login: $carol"; result; }
put="$(page_api "$carol" put-credential demo-gitea <<<"$TOKEN" 2>&1 || true)"
conn_test="$(page_api "$carol" test demo 2>&1 || true)"
if [[ "$put" == '{"status":204}' && "$(json "$conn_test" '.body.ok')" == true ]]; then
  pass demo-credential "carol: put-credential demo-gitea → $put; test demo → $(json "$conn_test" '.body')"
else
  fail demo-credential "put-credential: $put; test: ${conn_test:0:800}"; result
fi

# ---- demo-tools (MCP-1, POL-1) ---------------------------------------------------------------------
DEMO_TOOLS='["issues.search","issues.set_labels","triage.defer","issues.overview"]'
tools_alice="$(user_client alice --list)"
tools_bob="$(user_client bob --list)"
bob_has="$(json "$tools_bob" ".tools.filter((t)=>$DEMO_TOOLS.includes(t)).length")"
if [[ "$(json "$tools_alice" ".tools.filter((t)=>$DEMO_TOOLS.includes(t)).length")" == 4 && "$bob_has" == 0 ]]; then
  pass demo-tools "alice lists issues.search, issues.set_labels, triage.defer and issues.overview; bob lists none of them"
else
  fail demo-tools "alice: ${tools_alice:0:800}; bob: ${tools_bob:0:800}"; result
fi

# ---- demo-prepared (CS-1, EXE-4) -------------------------------------------------------------------
# Asks as alice for the labels $2 (JSON) on issue $1 and submits. Adds the change-set to CS and its hash to HASH.
CS=() HASH=()
ask() {
  local prep id hash sub
  prep="$(user_mcp alice issues.set_labels "{\"scope\":\"acme/website\",\"ids\":[\"$1\"],\"changes\":{\"labels\":$2}}")"
  id="$(json "$prep" '.structuredContent.changeset.id')"
  [[ -n "$id" ]] || id="$(json "$prep" '.structuredContent.changesetId')"
  [[ -n "$id" ]] && poll_cs "$id" '^(prepared|failed|cancelled|expired)$' 120 || { ASKED="issue $1: ${prep:0:800}"; return 1; }
  hash="$(json "$POLL" '.structuredContent.changeset.hash')"
  sub="$(user_mcp alice submit_for_approval "{\"changeset_id\":\"$id\",\"hash\":\"$hash\"}")"
  ASKED="issue $1: $id is $POLL_STATUS, submit → $(json "$sub" '.structuredContent.status')"
  [[ "$POLL_STATUS" == prepared && "$(json "$sub" '.structuredContent.status')" == pending_approval ]] || { ASKED+=" ${sub:0:400}"; return 1; }
  CS+=("$id") HASH+=("$hash")
}
search="$(user_mcp alice issues.search '{"scope":"acme/website","milestone":"1.1","open":true,"fields":["id","labels"]}')"
found="$(json "$search" '.structuredContent.items.map((i)=>i.id+":"+i.labels.join("+")).sort().join(" ")')"
if [[ "$found" != "11:bug 12:feature" ]]; then
  fail demo-prepared "the open issues of milestone 1.1: '$found' (want 11:bug 12:feature); answer: ${search:0:800}"; result
fi
asked=""
if ask 11 '["bug","wontfix"]' && asked="$ASKED" && ask 12 '["feature","wontfix"]' && asked+="; $ASKED" && [[ "$(gitea_labels)" == "$SEEDED" ]]; then
  pass demo-prepared "alice: issues.search milestone 1.1, open → $found; $asked; Gitea still $SEEDED"
else
  fail demo-prepared "$asked / $ASKED; Gitea $(gitea_labels) (want $SEEDED)"; result
fi

# ---- demo-not-her-own (APR-2) ----------------------------------------------------------------------
# Decides as the session $1 on change-set $2 with the hash and count that person's page shows. Leaves
# these two in SEEN and the answer in DECIDED.
decide() {
  local view
  view="$(page_api "$1" changeset "$2" 2>&1 || true)"
  SEEN="$(json "$view" '.body.hash') $(json "$view" '.body.stats.included')"
  # shellcheck disable=SC2086 # two arguments on purpose
  DECIDED="$(page_api "$1" decide "$2" approve $SEEN 2>&1 || true)"
}
alice="$(page_login alice 2>&1)" || { fail demo-not-her-own "page login: $alice"; result; }
ok=yes notes=""
for i in 0 1; do
  decide "$alice" "${CS[i]}"
  notes+="${notes:+; }decide approve ${CS[i]} → $DECIDED"
  [[ "$SEEN" == "${HASH[i]} 1" && "$(json "$DECIDED" '.status')" == 403 && "$(json "$DECIDED" '.body.error')" == separation_of_duties ]] || ok=no
done
if [[ "$ok" == yes && "$(gitea_labels)" == "$SEEDED" ]]; then
  pass demo-not-her-own "alice: $notes"
else
  fail demo-not-her-own "alice: $notes; Gitea $(gitea_labels)"; result
fi

# ---- demo-approved (APR-1, APR-7, EXE-4) -----------------------------------------------------------
dave="$(page_login dave 2>&1)" || { fail demo-approved "page login: $dave"; result; }
ok=yes notes=""
for i in 0 1; do
  decide "$dave" "${CS[i]}"
  poll_cs "${CS[i]}" "$TERMINAL" 180 || true
  notes+="${notes:+; }${CS[i]}: decide approve $SEEN → $DECIDED, then $POLL_STATUS"
  [[ "$SEEN" == "${HASH[i]} 1" && "$(json "$DECIDED" '.status')" == 200 && "$POLL_STATUS" == completed ]] || ok=no
done
labels="$(gitea_labels)"
if [[ "$ok" == yes && "$labels" == "$CHANGED" ]]; then
  pass demo-approved "dave: $notes; Gitea $labels"
else
  fail demo-approved "dave: $notes; Gitea $labels (want $CHANGED)"; result
fi

# ---- demo-rolled-back (EXE-8, UI-4) ----------------------------------------------------------------
ok=yes notes=""
for i in 0 1; do
  # The rollback is offered once the workflow has finished.
  deadline=$((SECONDS + 60))
  while :; do
    offer="$(user_mcp alice rollback_changeset "{\"changeset_id\":\"${CS[i]}\",\"hash\":\"${HASH[i]}\"}")"
    [[ "$(json "$offer" '.structuredContent.rollback.available')" == true ]] && break
    ((SECONDS >= deadline)) && break
    sleep 2
  done
  fresh="$(page_login alice "/app/changesets/${CS[i]}" 2>&1)" || { fail demo-rolled-back "page login: $fresh"; result; }
  back="$(page_api "$fresh" rollback "${CS[i]}" "${HASH[i]}" 2>&1 || true)"
  poll_cs "${CS[i]}" '^(rolled_back|failed)$' 180 || true
  notes+="${notes:+; }rollback ${CS[i]} → $back, then $POLL_STATUS"
  [[ "$(json "$back" '.status')" == 200 && "$POLL_STATUS" == rolled_back ]] || ok=no
done
labels="$(gitea_labels)"
if [[ "$ok" == yes && "$labels" == "$SEEDED" ]]; then
  pass demo-rolled-back "alice: $notes; Gitea $labels"
else
  fail demo-rolled-back "alice: $notes; Gitea $labels (want $SEEDED); last offer: $(json "$offer" '.structuredContent.rollback')"; result
fi

# ---- demo-audit (AUD-6) ----------------------------------------------------------------------------
carol="$(page_login carol /app/audit 2>&1)" || { fail demo-audit "page login: $carol"; result; }
# Of one change-set's rows, oldest first: who prepared, who decided, what was written and who rolled
# back. The requester and the approver are two people. Prints `ok` or what was found.
audit_story() {
  node -e '
    try {
      const events = JSON.parse(process.argv[1]).body.events.reverse();
      const at = (name, test) => ({ name, i: events.findIndex(test) });
      const steps = [
        at("prepare", (e) => e.action === "changeset.transition" && e.details.to === "prepared"),
        at("decision", (e) => e.action === "approval.decision" && e.outcome === "ok" && e.details.decision === "approve"),
        at("execution", (e) => e.action === "changeset.batch" && e.details.written === 1),
        at("completed", (e) => e.action === "changeset.transition" && e.details.to === "completed"),
        at("rollback", (e) => e.action === "changeset.rollback" && e.outcome === "ok"),
        at("rolled_back", (e) => e.action === "changeset.transition" && e.details.to === "rolled_back"),
      ];
      const inOrder = steps.every((s, n) => s.i > (n === 0 ? -1 : steps[n - 1].i));
      const [asked, decided, , , undone] = steps.map((s) => events[s.i]?.actor);
      const people = asked !== undefined && asked === undone && asked !== decided;
      console.log(inOrder && people ? "ok" : JSON.stringify({ steps, asked, decided, undone }));
    } catch (e) { console.log(`unreadable: ${e.message}`); }' "$1"
}
ok=yes notes=""
for i in 0 1; do
  audit="$(page_api "$carol" audit "changeset=${CS[i]}&limit=100" 2>&1 || true)"
  story="$(audit_story "$audit")"
  notes+="${notes:+; }${CS[i]} → $(json "$audit" '.status'), $(json "$audit" '.body.events.length') rows, $story"
  [[ "$(json "$audit" '.status')" == 200 && "$story" == ok ]] || ok=no
done
refused="$(page_api "$alice" audit "changeset=${CS[0]}" 2>&1 || true)"
if [[ "$ok" == yes && "$(json "$refused" '.status')" == 403 ]]; then
  pass demo-audit "carol: prepare, decision, execution and rollback in this order, asked and rolled back by one person and decided by another: $notes; alice → $refused"
else
  fail demo-audit "carol: $notes; alice → ${refused:0:400}"
fi

# ---- demo-up-again (NFR-21) ------------------------------------------------------------------------
start=$SECONDS
if compose up -d --wait >"$WORK/up-again.log" 2>&1; then
  took=$((SECONDS - start))
  again_log="$(seed_log 2>&1 || true)"
  last="$(tail -n 1 <<<"$again_log")"
  conn_test="$(page_api "$carol" test demo 2>&1 || true)"
  if [[ "$(token_lines "$again_log")" == 1 && "$last" == "DEMO READY"* && "$(json "$conn_test" '.body.ok')" == true ]]; then
    pass demo-up-again "a second up -d --wait → exit 0 in $took s; still one token line; last line: $last; test demo passes"
  else
    fail demo-up-again "token lines: $(token_lines "$again_log"); last line: $(redact <<<"$last"); test demo: ${conn_test:0:800}"
  fi
else
  fail demo-up-again "see compose output below"; tail -40 "$WORK/up-again.log"
fi

# ---- demo-token-kept (SEC-3) -----------------------------------------------------------------------
# By now the token was stored, used for reads and writes, and tested.
compose logs --no-color api worker >"$WORK/processes.log" 2>&1 || true
token_logged="$(grep -cF -f /dev/fd/3 "$WORK/processes.log" 3<<<"$TOKEN" || true)"
# Both processes logged something, so an empty or cut file does not pass for a clean one.
api_lines="$(grep -cE '^api-1 +\|' "$WORK/processes.log" || true)" worker_lines="$(grep -cE '^worker-1 +\|' "$WORK/processes.log" || true)"
if [[ "$token_logged" == 0 ]] && ((api_lines > 0 && worker_lines > 0)); then
  pass demo-token-kept "the Gitea token is in none of the $api_lines lines of the api log and the $worker_lines of the worker log"
else
  fail demo-token-kept "lines with the Gitea token: ${token_logged:-not counted} (want 0), of $api_lines api lines and $worker_lines worker lines (want some of each)"
fi
rm -f "$WORK/processes.log"

# ---- demo-down-up (NFR-21, NFR-5) ------------------------------------------------------------------
keep_logs demo-first.log
start=$SECONDS
if compose down -v >"$WORK/down-up.log" 2>&1 && compose up -d --wait >>"$WORK/down-up.log" 2>&1; then
  took=$((SECONDS - start))
  fresh_log="$(seed_log 2>&1 || true)"
  fresh_token="$(token_of "$fresh_log")"
  ready_status="$(curl -s -o /dev/null -w '%{http_code}' "$API/readyz" || true)"
  carol="$(page_login carol /app/credentials 2>&1)" || { fail demo-down-up "page login: $carol"; result; }
  stored="$(page_api "$carol" credentials 2>&1 || true)"
  conn_test="$(page_api "$carol" test demo 2>&1 || true)"
  if [[ -n "$fresh_token" && "$fresh_token" != "$TOKEN" && "$(token_lines "$fresh_log")" == 1 && "$ready_status" == 200 &&
    "$(json "$stored" '.body.map((c)=>c.ref+":"+c.set).join(",")')" == "demo-gitea:false" && "$(json "$conn_test" '.body.ok')" == false ]]; then
    pass demo-down-up "down -v, up -d --wait → $took s; a new token; /readyz 200; the credential demo-gitea is not set, and test demo fails"
  else
    fail demo-down-up "new token: $([[ -n "$fresh_token" && "$fresh_token" != "$TOKEN" ]] && echo yes || echo no), token lines: $(token_lines "$fresh_log"); /readyz $ready_status; credentials (want demo-gitea not set): ${stored:0:400}; test demo (want ok false): ${conn_test:0:400}"
  fi
else
  fail demo-down-up "see compose output below"; tail -40 "$WORK/down-up.log"
fi

# ---- demo-guide (NFR-9) ----------------------------------------------------------------------------
if [[ ! -f "$GUIDE" ]]; then
  skip demo-guide "$GUIDE does not exist yet; its commands were not compared with this script's"
else
  missing=()
  for command in "${GUIDE_COMMANDS[@]}"; do grep -qF -- "$command" "$GUIDE" || missing+=("$command"); done
  if ((${#missing[@]} == 0)); then
    pass demo-guide "$GUIDE has the ${#GUIDE_COMMANDS[@]} commands word for word: up, logs, claude mcp add"
  else
    fail demo-guide "$GUIDE lacks: $(printf '%s | ' "${missing[@]}")"
  fi
fi

result
