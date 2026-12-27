#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Acceptance of reports (SPEC section 5.15, UI-9, ADR 0082) on the composed stack, against the Gitea
# sandbox, with the example report `examples/reports/open-issues.yaml`:
#   sandbox-gitea-ready, stack-healthy, gitea-credential;
#   report-listed     alice (her role lists the report) has it as a read-only tool and on the report
#                     list; bob has neither, and a call by bob is an unknown tool (RPT-2, RPT-6, UI-9);
#   tool-answer       the tool answers the numbers Gitea itself gives: open and closed issues, the open
#                     ones by label, and the open issues labelled triage (RPT-3, RPT-5);
#   page-answer       the page answers the report the tool answered (UI-9, RPT-6);
#   incomplete        a report whose source keeps fewer records than there are says it is over the
#                     first records only (RPT-4);
#   denied-field      dave's role denies a field a source asks for: the whole report is refused with
#                     `policy_denied`, by the tool and by the page, and nothing of it is shown (RPT-5);
#   out-of-scope      a repository outside alice's scope is refused the same way (RPT-5, POL-2);
#   audit             one view of the report left one decision for the report, one per source and one
#                     `report.viewed` row, and none holds the input or anything read (AUD-1, SEC-3);
#   nothing-stored    no table of the database holds a title the report showed (RPT-3).
# Tests the committed HEAD (a fresh clone sees only commits), with the Compose override of the process
# acceptance. The Gitea sandbox (port MANDATE_GITEA_PORT, default 4391) is brought up and seeded
# idempotently; this script only reads from it.
# Prints one PASS/FAIL line per check and `# RESULT: PASS|FAIL`; exits non-zero if any fails.
# Runs in CI (job `acceptance`): it builds the images and brings the sandbox up itself (about five minutes).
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
PROJECT="mandate-accept-reports-$$"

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

cleanup() {
  # A CI job names a directory to keep the stack's logs in: after the trap nothing else is left of it.
  if [[ -n "${MANDATE_ACCEPT_LOG_DIR:-}" ]]; then (cd "$WORK/mandate" 2>/dev/null && mkdir -p "$MANDATE_ACCEPT_LOG_DIR" && compose logs --no-color >"$MANDATE_ACCEPT_LOG_DIR/reports.log" 2>&1) || true; fi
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
psql_q() { compose exec -T postgres psql -U mandate -d mandate -tAc "$1"; }
diagnose() { compose logs --no-color api | grep -iE 'report|error|warn' | tail -30 | cut -c1-500; }

# What Gitea itself says about acme/website, read with GTOKEN: the report as it must be computed.
# Prints {"open":n,"closed":n,"byLabel":[{label,value}…],"triage":[[number,title]…]}.
gitea_expected() {
  GITEA_TOKEN="$GTOKEN" node -e '
    const base = process.argv[1];
    const list = async (query) => {
      const all = [];
      for (let page = 1; ; page++) {
        const res = await fetch(`${base}/api/v1/repos/acme/website/issues?type=issues&limit=50&page=${page}&${query}`, { headers: { authorization: `Bearer ${process.env.GITEA_TOKEN}` } });
        if (!res.ok) throw new Error(`issues ${query}: HTTP ${res.status}`);
        const batch = await res.json();
        if (batch.length === 0) return all;
        all.push(...batch);
      }
    };
    (async () => {
      const all = await list("state=all");
      const open = all.filter((i) => i.state === "open");
      const counts = new Map();
      for (const issue of open) {
        const names = issue.labels.length === 0 ? ["(none)"] : [...new Set(issue.labels.map((l) => l.name))];
        for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      const byLabel = [...counts].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
      const triage = (await list("state=open&labels=triage")).map((i) => [String(i.number), i.title]);
      console.log(JSON.stringify({ open: open.length, closed: all.length - open.length, byLabel, triage }));
    })().catch((e) => console.log(JSON.stringify({ error: String(e.message ?? e) })));
  ' "$GITEA"
}

REPORT=issues.overview
SAMPLE=issues.sample
INPUT='{"scope":"acme/website"}'

echo "# Reports acceptance of ${SHA:0:12} (project $PROJECT, api port $MANDATE_API_PORT)"

git clone --quiet --no-local --no-checkout "$REPO" "$WORK/mandate"
git -C "$WORK/mandate" checkout --quiet --detach "$SHA"
cd "$WORK/mandate"

# The configuration: deploy/config, the example report as it is in the repository, a second report
# that keeps ten records, the Gitea binding, and roles for the bundled users (alice content reads
# acme/website; bob support has no report; carol admins enters the credential; dave content-leads
# is listed the report but his grant denies the field `title`).
mkdir -p "$MANDATE_ACCEPT_CONFIG_DIR"
cp deploy/config/*.yaml "$MANDATE_ACCEPT_CONFIG_DIR/"
cp examples/reports/open-issues.yaml "$MANDATE_ACCEPT_CONFIG_DIR/reports.yaml"
cat >"$MANDATE_ACCEPT_CONFIG_DIR/sample.yaml" <<'YAML'
version: 1
reports:
  - id: issues.sample
    title: The first issues
    input_schema: { type: object, additionalProperties: false, required: [scope], properties: { scope: { type: string } } }
    sources:
      - { id: issues, call: issues.search, args: { scope: { input: scope }, fields: [id] }, max_records: 10 }
    blocks:
      - stat: { title: Issues, source: issues, count: true }
YAML
# RPT-7, RPT-8: the example report over the installation's own record, and one table of every
# change-set of a window, to download.
cp examples/reports/activity.yaml "$MANDATE_ACCEPT_CONFIG_DIR/activity.yaml"
cat >"$MANDATE_ACCEPT_CONFIG_DIR/activity-list.yaml" <<'YAML'
version: 1
reports:
  - id: activity.list
    title: Changes of a period
    input_schema: { type: object, additionalProperties: false, required: [from, to], properties: { from: { type: string, maxLength: 40 }, to: { type: string, maxLength: 40 } } }
    sources:
      - { id: changes, records: changesets, window: { from: { input: from }, to: { input: to } } }
    blocks:
      - table: { title: Changes, source: changes, columns: [id, operation, requester, status] }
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
roles:
  - id: issue_reader
    grants:
      - { operation: issues.search, id: website-issues, scope: { scope: [acme/website] } }
      # Prepared only, for the activity checks: nothing is approved, so nothing is written.
      - { operation: issues.comment, id: website-comment, scope: { scope: [acme/website] } }
    approval: { required: always, steps: [{ role: limited_reader }], allow_widget: false }
    reports: [issues.overview, issues.sample]
  - id: limited_reader
    grants:
      - { operation: issues.search, id: website-no-titles, scope: { scope: [acme/website] }, deny_fields: [title] }
    reports: [issues.overview]
  # bob is listed the activity report but may not view the audit log: it is not his to see (RPT-7).
  - id: support_agent
    grants:
      - { operation: support.lookup_order }
    reports: [activity.overview]
  # carol may view the audit log, and so the reports over the installation's own record.
  - { id: gitea_admin, grants: [], manage_credentials: [gitea-integration], view_audit: true, reports: [activity.overview, activity.list] }
role_mapping:
  - { group: content, roles: [issue_reader] }
  - { group: content-leads, roles: [limited_reader] }
  - { group: support, roles: [support_agent] }
  - { group: admins, roles: [gitea_admin] }
YAML

# The Gitea sandbox is up and seeded (both idempotent); GTOKEN is an issue token for the checks here
# and the credential the server reads with.
: "${GTOKEN:=}"
if bash "$REPO/deploy/sandbox/gitea/up.sh" >"$WORK/gitea.log" 2>&1 &&
  SEED_TOKEN="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:organization,write:repository,write:issue 2>>"$WORK/gitea.log")" &&
  GITEA_SANDBOX_TOKEN="$SEED_TOKEN" node "$REPO/deploy/sandbox/gitea/seed.mjs" "$GITEA" >>"$WORK/gitea.log" 2>&1 &&
  GTOKEN="$(bash "$REPO/deploy/sandbox/gitea/token.sh" write:issue 2>>"$WORK/gitea.log")" && [[ "$GTOKEN" =~ ^[0-9a-f]{40}$ ]]; then
  EXPECTED="$(gitea_expected)"
else
  EXPECTED=""
fi
unset SEED_TOKEN
if [[ "$(json "$EXPECTED" '.open')" =~ ^[1-9][0-9]*$ && "$(json "$EXPECTED" '.closed')" =~ ^[1-9][0-9]*$ && "$(json "$EXPECTED" '.triage.length')" =~ ^[1-9][0-9]*$ ]]; then
  pass sandbox-gitea-ready "$(grep -o 'GITEA UP.*' "$WORK/gitea.log" | tail -1); Gitea says: $(json "$EXPECTED" '.open') open, $(json "$EXPECTED" '.closed') closed, $(json "$EXPECTED" '.triage.length') open with triage"
else
  fail sandbox-gitea-ready "see sandbox output below; expected: ${EXPECTED:0:300}"; tail -30 "$WORK/gitea.log"; result
fi

if compose up -d --build --wait >"$WORK/up.log" 2>&1; then
  pass stack-healthy "docker compose up -d --build --wait"
else
  fail stack-healthy "see compose output below"; tail -40 "$WORK/up.log"; compose ps -a; compose logs --no-color api worker | tail -60; result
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

# ---- report-listed (RPT-2, RPT-6, UI-9) ------------------------------------------------------------
alice_page="$(page_login alice 2>&1)" || { fail report-listed "page login: $alice_page"; result; }
bob_page="$(page_login bob 2>&1)" || { fail report-listed "page login: $bob_page"; result; }
dave_page="$(page_login dave 2>&1)" || { fail report-listed "page login: $dave_page"; result; }
described="$(user_client alice --describe "$REPORT")"
tools_bob="$(user_client bob --list)"
bob_call="$(user_mcp bob "$REPORT" "$INPUT")"
list_alice="$(page_api "$alice_page" reports 2>&1 || true)"
list_bob="$(page_api "$bob_page" reports 2>&1 || true)"
if [[ "$(json "$described" '.tool.name')" == "$REPORT" && "$(json "$described" '.tool.annotations.readOnlyHint')" == true &&
  "$(json "$tools_bob" '.tools.length')" =~ ^[0-9]+$ && "$(json "$tools_bob" ".tools.some((t)=>(t.name??t)==='$REPORT')")" == false &&
  "$bob_call" == *"Tool $REPORT not found"* &&
  "$(json "$list_alice" '.body.reports.map((r)=>r.id).sort().join(",")')" == "$REPORT,$SAMPLE" && "$(json "$list_bob" '.body.reports.length')" == 0 ]]; then
  pass report-listed "alice: tool $REPORT is listed read-only, page list [$REPORT, $SAMPLE]; bob: not listed, a call is 'Tool $REPORT not found', page list empty"
else
  fail report-listed "alice describe: ${described:0:300}; bob tools: ${tools_bob:0:200}; bob call: ${bob_call:0:200}; alice list: ${list_alice:0:300}; bob list: ${list_bob:0:200}"; diagnose
fi

# ---- tool-answer (RPT-3, RPT-5) --------------------------------------------------------------------
tool="$(user_mcp alice "$REPORT" "$INPUT")"
compare="$(node -e '
  const expected = JSON.parse(process.argv[1]);
  let report;
  try { report = JSON.parse(process.argv[2]).structuredContent.report; } catch { console.log("the tool answered no report"); process.exit(0); }
  const [open, closed, bars, table] = report.blocks;
  const problems = [];
  if (report.complete !== true) problems.push("the report is not complete");
  if (open?.value !== expected.open) problems.push(`open ${open?.value} != ${expected.open}`);
  if (closed?.value !== expected.closed) problems.push(`closed ${closed?.value} != ${expected.closed}`);
  if (JSON.stringify(bars?.bars) !== JSON.stringify(expected.byLabel)) problems.push(`by label ${JSON.stringify(bars?.bars)} != ${JSON.stringify(expected.byLabel)}`);
  const rows = (table?.rows ?? []).map((r) => [r[0], r[1]]).sort((a, b) => Number(a[0]) - Number(b[0]));
  const want = [...expected.triage].sort((a, b) => Number(a[0]) - Number(b[0]));
  if (JSON.stringify(rows) !== JSON.stringify(want)) problems.push(`triage rows ${JSON.stringify(rows)} != ${JSON.stringify(want)}`);
  console.log(problems.length === 0 ? "same" : problems.join("; "));
' "$EXPECTED" "$tool")"
if [[ "$compare" == same && "$(json "$tool" '.isError')" != true && "$(json "$tool" '.structuredContent.pageUrl')" == "$API/app/reports/$REPORT" ]]; then
  pass tool-answer "alice: $REPORT → $(json "$EXPECTED" '.open') open, $(json "$EXPECTED" '.closed') closed, by label $(json "$EXPECTED" '.byLabel.map((b)=>b.label+" "+b.value).join(", ")'), $(json "$EXPECTED" '.triage.length') waiting for triage: the numbers Gitea gives"
else
  fail tool-answer "$compare; answer: ${tool:0:600}"; diagnose
fi

# ---- page-answer (UI-9, RPT-6) ---------------------------------------------------------------------
page="$(page_api "$alice_page" report-result "$REPORT" "$INPUT" 2>&1 || true)"
if [[ "$(json "$page" '.status')" == 200 && -n "$(json "$page" '.body.report')" && "$(json "$page" '.body.report')" == "$(json "$tool" '.structuredContent.report')" ]]; then
  pass page-answer "alice: POST /api/v1/reports/$REPORT/result → 200, the report the tool answered"
else
  fail page-answer "page: ${page:0:600}"; diagnose
fi

# ---- incomplete (RPT-4) ----------------------------------------------------------------------------
sample="$(user_mcp alice "$SAMPLE" "$INPUT")"
if [[ "$(json "$sample" '.structuredContent.report.complete')" == false && "$(json "$sample" '.structuredContent.report.blocks[0].value')" == 10 &&
  "$(json "$sample" '.structuredContent.report.blocks[0].complete')" == false && "$(json "$sample" '.structuredContent.report.blocks[0].read')" == 10 &&
  "$(json "$sample" '.text')" == *"incomplete"* && "$(json "$sample" '.text')" == *"first 10 records only"* ]]; then
  pass incomplete "alice: $SAMPLE keeps 10 of $(($(json "$EXPECTED" '.open') + $(json "$EXPECTED" '.closed'))) issues: value 10, marked as over the first records only, in the text too"
else
  fail incomplete "answer: ${sample:0:500}"; diagnose
fi

# ---- denied-field (RPT-5) and out-of-scope (RPT-5, POL-2) ------------------------------------------
dave_tool="$(user_mcp dave "$REPORT" "$INPUT")"
dave_result="$(page_api "$dave_page" report-result "$REPORT" "$INPUT" 2>&1 || true)"
if [[ "$(json "$dave_tool" '.isError')" == true && "$(json "$dave_tool" '.structuredContent.reason')" == policy_denied && "$(json "$dave_tool" '.structuredContent.source')" == untriaged &&
  -z "$(json "$dave_tool" '.structuredContent.report')" && "$(json "$dave_result" '.status')" == 403 && "$(json "$dave_result" '.body.error')" == policy_denied &&
  -z "$(json "$dave_result" '.body.report')" ]]; then
  pass denied-field "dave (his grant denies title): tool → policy_denied at source untriaged ($(json "$dave_tool" '.structuredContent.detail')), page → 403 policy_denied; no part of the report"
else
  fail denied-field "tool: ${dave_tool:0:400}; page: ${dave_result:0:300}"; diagnose
fi
outside="$(user_mcp alice "$REPORT" '{"scope":"acme/internal"}')"
if [[ "$(json "$outside" '.isError')" == true && "$(json "$outside" '.structuredContent.reason')" == policy_denied && -z "$(json "$outside" '.structuredContent.report')" ]]; then
  pass out-of-scope "alice: $REPORT for acme/internal → policy_denied ($(json "$outside" '.structuredContent.detail')); nothing shown"
else
  fail out-of-scope "answer: ${outside:0:400}"; diagnose
fi

# ---- audit (AUD-1, SEC-3) and nothing-stored (RPT-3) -----------------------------------------------
cid="$(json "$tool" '.correlationId')"
rows="$(psql_q "select string_agg(action || ':' || coalesce(subject,'') || ':' || outcome, ',' order by seq) from audit_event where correlation_id = '$cid'")"
# The rule of a decision names the grant, and the grant IDs above contain "website": the rule is
# configuration, not input, so it is left out of the search.
leaks="$(psql_q "select count(*) from audit_event where correlation_id = '$cid' and ((details - 'rule')::text ilike '%website%' or coalesce(subject,'') ilike '%website%')")"
if [[ "$cid" =~ ^[0-9a-f-]{36}$ && "$rows" == "policy.decision:$REPORT:ok,policy.decision:issues.search:ok,policy.decision:issues.search:ok,report.viewed:$REPORT:ok,tool.call:$REPORT:ok" && "$leaks" == 0 ]]; then
  pass audit "one view: $rows; no row holds the repository name or an issue title"
else
  fail audit "correlation '$cid'; rows: $rows; rows holding input or content: $leaks"
  psql_q "select action || ' ' || details::text from audit_event where correlation_id = '$cid' and (details - 'rule')::text ilike '%website%'" | cut -c1-600
fi
title="$(json "$EXPECTED" '.triage[0][1]')"
stored="$(compose exec -T postgres pg_dump -U mandate -d mandate --data-only 2>/dev/null | grep -cF "$title" || true)"
if [[ -n "$title" && "$stored" == 0 ]]; then
  pass nothing-stored "the title '$title' the report showed is in no table of the database"
else
  fail nothing-stored "title '$title' found $stored time(s) in a dump of the database"
fi

# ---- activity (RPT-7): the installation's own record, for those who may view the audit log ---------
ACTIVITY=activity.overview
WINDOW="$(node -e 'const d=(n)=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);console.log(JSON.stringify({from:d(-1),to:d(2)}))')"
before="$(psql_q "select count(*) from change_set")"
prepared=0
for n in 1 2 3; do
  answer="$(user_mcp alice issues.comment "{\"scope\":\"acme/website\",\"id\":\"1\",\"body\":\"acceptance $n\"}")"
  if [[ -n "$(json "$answer" '.structuredContent')" && "$(json "$answer" '.isError')" != true ]]; then prepared=$((prepared + 1)); fi
done
made="$(psql_q "select count(*) from change_set")"
carol_reports="$(page_login carol /app/reports 2>&1)" || { fail activity-count "page login: $carol_reports"; result; }
activity="$(page_api "$carol_reports" report-result "$ACTIVITY" "$WINDOW" 2>&1 || true)"
by_operation="$(json "$activity" '.body.report.blocks.find((b)=>b.title==="Changes by operation")?.bars')"
if [[ "$before" == 0 && "$prepared" == 3 && "$made" == 3 && "$(json "$activity" '.status')" == 200 && "$(json "$activity" '.body.report.complete')" == true &&
  "$(json "$activity" '.body.report.blocks[0].value')" == 3 && "$by_operation" == '[{"label":"issues.comment","value":3}]' &&
  "$(json "$activity" '.body.report.blocks[1].counted')" == 0 && "$(json "$activity" '.body.report.blocks[1].skipped')" == 3 ]]; then
  pass activity-count "alice prepared 3 comments (none submitted); carol: $ACTIVITY for $WINDOW → 3 changes, by operation issues.comment 3, no time to approval yet (0 of 3 decided)"
else
  fail activity-count "change-sets before $before, prepared $prepared, after $made; answer: ${activity:0:700}"; diagnose
fi

# ---- activity-hidden (RPT-7, RPT-6): never a tool; not for a role without view_audit ---------------
tools_carol="$(user_client carol --list)"
carol_call="$(user_mcp carol "$ACTIVITY" "$WINDOW")"
list_carol="$(page_api "$carol_reports" reports 2>&1 || true)"
list_bob2="$(page_api "$bob_page" reports 2>&1 || true)"
bob_result="$(page_api "$bob_page" report-result "$ACTIVITY" "$WINDOW" 2>&1 || true)"
bob_export="$(page_api "$bob_page" report-export "$ACTIVITY" "$WINDOW" 5 "$WORK/bob.csv" 2>&1 || true)"
if [[ "$(json "$tools_carol" '.tools.length')" =~ ^[0-9]+$ && "$(json "$tools_carol" ".tools.some((t)=>(t.name??t).startsWith('activity.'))")" == false && "$carol_call" == *"Tool $ACTIVITY not found"* &&
  "$(json "$list_carol" '.body.reports.map((r)=>r.id).sort().join(",")')" == "activity.list,$ACTIVITY" && "$(json "$list_bob2" '.body.reports.length')" == 0 &&
  "$(json "$bob_result" '.status')" == 404 && "$(json "$bob_export" '.status')" == 404 && ! -e "$WORK/bob.csv" ]]; then
  pass activity-hidden "carol (view_audit): listed on the page, not a tool ('Tool $ACTIVITY not found'); bob (his role lists the report, no view_audit): not in his list, result → 404, export → 404 and no file"
else
  fail activity-hidden "carol tools: ${tools_carol:0:200}; carol call: ${carol_call:0:200}; carol list: ${list_carol:0:300}; bob list: ${list_bob2:0:200}; bob result: ${bob_result:0:200}; bob export: ${bob_export:0:200}"; diagnose
fi

# ---- activity-csv (RPT-8): every change-set of the window, one line each, and the header -----------
file="$(page_api "$carol_reports" report-export activity.list "$WINDOW" 0 "$WORK/changes.csv" 2>&1 || true)"
ids="$(psql_q "select string_agg(id::text, ',' order by id::text) from change_set")"
csv="$(node -e '
  const text = require("fs").readFileSync(process.argv[1]);
  const bom = text[0] === 0xef && text[1] === 0xbb && text[2] === 0xbf;
  const lines = text.subarray(3).toString("utf8").split("\r\n");
  const last = lines.pop();
  const cell = (line, n) => (line.split(",")[n] ?? "").replaceAll("\"", "");
  const ids = lines.slice(1).map((l) => cell(l, 0)).sort().join(",");
  console.log(JSON.stringify({ bom, ended: last === "", header: lines[0], lines: lines.length, ids, operations: [...new Set(lines.slice(1).map((l) => cell(l, 1)))].join(",") }));
' "$WORK/changes.csv" 2>&1 || true)"
empty="$(page_api "$carol_reports" report-export "$ACTIVITY" "$WINDOW" 5 "$WORK/rolled.csv" 2>&1 || true)"
empty_lines="$(node -e 'console.log(require("fs").readFileSync(process.argv[1], "utf8").split("\r\n").filter((l) => l !== "").length)' "$WORK/rolled.csv" 2>&1 || true)"
not_table="$(page_api "$carol_reports" report-export "$ACTIVITY" "$WINDOW" 0 "$WORK/stat.csv" 2>&1 || true)"
exported="$(psql_q "select string_agg(subject || ':' || outcome || ':' || coalesce(details->>'block','-') || ':' || coalesce(details->>'rows','-'), ',' order by seq) from audit_event where action = 'report.exported'")"
leaked="$(psql_q "select count(*) from audit_event where action = 'report.exported' and details::text like '%$(json "$WINDOW" '.from')%'")"
if [[ "$(json "$file" '.status')" == 200 && "$(json "$file" '.contentType')" == 'text/csv; charset=utf-8' && "$(json "$file" '.disposition')" == 'attachment; filename="activity.list-1.csv"' &&
  "$(json "$file" '.complete')" == true && "$(json "$csv" '.bom')" == true && "$(json "$csv" '.ended')" == true && "$(json "$csv" '.header')" == '"id","operation","requester","status"' &&
  "$(json "$csv" '.lines')" == 4 && -n "$ids" && "$(json "$csv" '.ids')" == "$ids" && "$(json "$csv" '.operations')" == issues.comment &&
  "$(json "$empty" '.status')" == 200 && "$empty_lines" == 1 &&
  "$(json "$not_table" '.status')" == 400 && "$(json "$not_table" '.body.error')" == invalid_block && ! -e "$WORK/stat.csv" &&
  "$exported" == "activity.list:ok:0:3,$ACTIVITY:ok:5:0" && "$leaked" == 0 ]]; then
  pass activity-csv "carol: activity.list table 1 → $(json "$file" '.disposition'), a header and 3 lines with the IDs of the 3 change-sets in the database; a table without rows → the header only; a number → 400 invalid_block, no file and no audit row (the request is refused before the report runs); audit: $exported, no row holds the window"
else
  fail activity-csv "file: ${file:0:300}; csv: ${csv:0:400}; ids: $ids; empty: ${empty:0:200} ($empty_lines lines); not a table: ${not_table:0:200}; audit: $exported; rows holding input: $leaked"; diagnose
fi

result
