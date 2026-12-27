#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Mandate Authors
# Acceptance of extension packages (SPEC section 5.16, ADR 0083) on the composed stack, against the
# Gitea sandbox, with the example package `examples/packages/issue-triage` installed beside the
# preset @mandate/gitea-issues and pinned to its content hash:
#   sandbox-gitea-ready, stack-healthy, gitea-credential;
#   inspect           `mandate preset inspect` in the api prints the hash this script computed itself
#                     from the rule of EXT-2, that the package holds no code, and its slot; `mandate
#                     validate` shows the package pinned and @mandate/gitea-issues with code (EXT-3);
#   packaged-listed   alice (her role lists them) has the packaged report and process as tools; bob
#                     has neither: a package grants nothing (EXT-4);
#   report-answer     the packaged report, through the slot bound to the Gitea connection, answers the
#                     numbers Gitea itself gives (EXT-4, RPT-3);
#   tampered          one byte of the installed package changes: `config apply` is refused with
#                     `preset_integrity_mismatch`, no revision is stored and the report still answers;
#                     with the byte restored the same configuration applies (EXT-2);
#   require-pins      `presets_require_integrity: true` refuses the two presets that are not pinned
#                     (@mandate/gitea-issues and the @mandate/magento2-catalog of deploy/config), each
#                     named; with the hashes `preset inspect` prints for them the configuration
#                     applies and all three presets are pinned (EXT-2, EXT-3).
# Tests the committed HEAD (a fresh clone sees only commits). The Gitea sandbox (port
# MANDATE_GITEA_PORT, default 4391) is brought up and seeded idempotently; this script only reads
# from it.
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
PROJECT="mandate-accept-packages-$$"

free_port() { node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"; }
MANDATE_API_PORT="$(free_port)" MANDATE_KEYCLOAK_PORT="$(free_port)" MANDATE_TEMPORAL_PORT="$(free_port)" MANDATE_POSTGRES_PORT="$(free_port)"
MANDATE_MAILPIT_PORT="$(free_port)"
export MANDATE_API_PORT MANDATE_KEYCLOAK_PORT MANDATE_TEMPORAL_PORT MANDATE_POSTGRES_PORT MANDATE_MAILPIT_PORT
export MANDATE_KEYCLOAK_PUBLIC_URL="http://localhost:${MANDATE_KEYCLOAK_PORT}"
export MANDATE_MCP_RESOURCE="http://localhost:${MANDATE_API_PORT}/mcp"
export MANDATE_PUBLIC_URL="http://localhost:${MANDATE_API_PORT}"
export MANDATE_ACCEPT_CONFIG_DIR="$WORK/config"
export MANDATE_ACCEPT_PACKAGE_DIR="$WORK/packages"
GITEA="http://127.0.0.1:${MANDATE_GITEA_PORT:-4391}"
MCP="http://127.0.0.1:${MANDATE_API_PORT}/mcp"
API="$MANDATE_PUBLIC_URL"

compose() { docker compose -p "$PROJECT" -f compose.yaml -f scripts/acceptance/process.compose.yaml -f scripts/acceptance/packages.compose.yaml "$@"; }

cleanup() {
  # A CI job names a directory to keep the stack's logs in: after the trap nothing else is left of it.
  if [[ -n "${MANDATE_ACCEPT_LOG_DIR:-}" ]]; then (cd "$WORK/mandate" 2>/dev/null && mkdir -p "$MANDATE_ACCEPT_LOG_DIR" && compose logs --no-color >"$MANDATE_ACCEPT_LOG_DIR/packages.log" 2>&1) || true; fi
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
diagnose() { compose logs --no-color api | grep -iE 'report|preset|error|warn' | tail -30 | cut -c1-500; }
cli() { compose exec -T api node dist/cli.js "$@"; }
revisions() { psql_q "select count(*) || ' ' || (select hash from config_revision order by seq desc limit 1) from config_revision"; }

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

PACKAGE=@mandate-examples/issue-triage
REPORT=issues.overview
PROCESS=triage.defer
INPUT='{"owner":"acme","repo":"website"}'

echo "# Extension packages acceptance of ${SHA:0:12} (project $PROJECT, api port $MANDATE_API_PORT)"

git clone --quiet --no-local --no-checkout "$REPO" "$WORK/mandate"
git -C "$WORK/mandate" checkout --quiet --detach "$SHA"
cd "$WORK/mandate"

# The package as an installation has it: a directory in a preset directory of its own.
mkdir -p "$MANDATE_ACCEPT_PACKAGE_DIR"
cp -r examples/packages/issue-triage "$MANDATE_ACCEPT_PACKAGE_DIR/issue-triage"
INSTALLED="$MANDATE_ACCEPT_PACKAGE_DIR/issue-triage"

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
' "$INSTALLED")"

# The configuration: deploy/config, the Gitea binding with the package pinned and its slot bound,
# and roles for the bundled users (alice content may use what the package carries; bob support may
# not; carol admins enters the credential).
mkdir -p "$MANDATE_ACCEPT_CONFIG_DIR"
cp deploy/config/*.yaml "$MANDATE_ACCEPT_CONFIG_DIR/"
write_gitea_config() { # $1: extra top-level lines; $2: extra keys of the gitea-issues entry
  cat >"$MANDATE_ACCEPT_CONFIG_DIR/gitea.yaml" <<YAML
version: 1
$1
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^1.1.0'$2 }
  - { id: triage, package: '$PACKAGE', version: '^1.0.0', integrity: '$PIN', bind: { tracker: gitea } }
connections:
  - id: gitea
    adapter: openapi
    base_url: http://gitea-sandbox:3000/api/v1
    credential_ref: gitea-integration
    preset: gitea-issues
    allow_private_network: true
    test: { operation: issues.search, args: { owner: acme, repo: website, fields: [number], limit: 1 } }
YAML
}
write_gitea_config "" ""
cat >"$MANDATE_ACCEPT_CONFIG_DIR/roles.yaml" <<'YAML'
version: 1
roles:
  - id: issue_manager
    grants:
      - { operation: issues.search, id: website-issues, scope: { owner: [acme], repo: [website] } }
      - { operation: issues.get_many, id: website-get, scope: { owner: [acme], repo: [website] } }
      - { operation: issues.set_labels, id: website-labels, scope: { owner: [acme], repo: [website] } }
    approval: { required: always, steps: [{ role: content_lead }], allow_widget: false }
    processes: [triage.defer]
    reports: [issues.overview]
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
if [[ "$(json "$EXPECTED" '.open')" =~ ^[1-9][0-9]*$ && "$(json "$EXPECTED" '.closed')" =~ ^[1-9][0-9]*$ && "$PIN" =~ ^sha256-[A-Za-z0-9+/]{43}=$ ]]; then
  pass sandbox-gitea-ready "$(grep -o 'GITEA UP.*' "$WORK/gitea.log" | tail -1); Gitea says: $(json "$EXPECTED" '.open') open, $(json "$EXPECTED" '.closed') closed; the package is pinned to $PIN"
else
  fail sandbox-gitea-ready "see sandbox output below; expected: ${EXPECTED:0:300}; pin: $PIN"; tail -30 "$WORK/gitea.log"; result
fi

if compose up -d --build --wait >"$WORK/up.log" 2>&1; then
  pass stack-healthy "docker compose up -d --build --wait, with the package in a second preset directory"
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

# ---- inspect (EXT-3) -------------------------------------------------------------------------------
inspected="$(cli preset inspect "$PACKAGE" 2>&1 || true)"
validated="$(cli validate /etc/mandate/config 2>&1 || true)"
if grep -qxF "integrity: $PIN" <<<"$inspected" && grep -qxF "code: no (declarative)" <<<"$inspected" && grep -qxF "slots to bind: tracker" <<<"$inspected" &&
  grep -qxF "preset triage: $PACKAGE 1.0.0, declarative, pinned ($PIN)" <<<"$validated" &&
  grep -qE "^preset gitea-issues: @mandate/gitea-issues [0-9.]+, code, not pinned \(sha256-[A-Za-z0-9+/]{43}=\)$" <<<"$validated"; then
  pass inspect "preset inspect: integrity $PIN (the hash computed here), code: no, slots to bind: tracker; validate: $(grep '^preset ' <<<"$validated" | tr '\n' ';')"
else
  fail inspect "inspect: ${inspected:0:600}; validate: ${validated:0:800}"
fi

# ---- packaged-listed (EXT-4) -----------------------------------------------------------------------
tools_alice="$(user_client alice --list)"
tools_bob="$(user_client bob --list)"
has() { json "$1" ".tools.some((t)=>(t.name??t)==='$2')"; }
if [[ "$(has "$tools_alice" "$REPORT")" == true && "$(has "$tools_alice" "$PROCESS")" == true &&
  "$(json "$tools_bob" '.tools.length')" =~ ^[0-9]+$ && "$(has "$tools_bob" "$REPORT")" == false && "$(has "$tools_bob" "$PROCESS")" == false ]]; then
  pass packaged-listed "alice (her role lists them): tools $REPORT and $PROCESS; bob: neither"
else
  fail packaged-listed "alice tools: ${tools_alice:0:400}; bob tools: ${tools_bob:0:300}"; diagnose
fi

# ---- report-answer (EXT-4, RPT-3) ------------------------------------------------------------------
answers() { # prints "same" when the report in $1 holds Gitea's numbers
  node -e '
    const expected = JSON.parse(process.argv[1]);
    let report;
    try { report = JSON.parse(process.argv[2]).structuredContent.report; } catch { console.log("the tool answered no report"); process.exit(0); }
    const [open, closed, bars, table] = report.blocks;
    const problems = [];
    if (report.complete !== true) problems.push("the report is not complete");
    if (open?.value !== expected.open) problems.push(`open ${open?.value} != ${expected.open}`);
    if (closed?.value !== expected.closed) problems.push(`closed ${closed?.value} != ${expected.closed}`);
    if (JSON.stringify(bars?.bars) !== JSON.stringify(expected.byLabel)) problems.push("by label differs");
    if ((table?.rows ?? []).length !== expected.triage.length) problems.push(`triage rows ${(table?.rows ?? []).length} != ${expected.triage.length}`);
    console.log(problems.length === 0 ? "same" : problems.join("; "));
  ' "$EXPECTED" "$1"
}
tool="$(user_mcp alice "$REPORT" "$INPUT")"
compare="$(answers "$tool")"
if [[ "$compare" == same && "$(json "$tool" '.isError')" != true ]]; then
  pass report-answer "alice: the packaged $REPORT over slot tracker → $(json "$EXPECTED" '.open') open, $(json "$EXPECTED" '.closed') closed, $(json "$EXPECTED" '.triage.length') waiting for triage: Gitea's own numbers"
else
  fail report-answer "$compare; answer: ${tool:0:600}"; diagnose
fi

# ---- tampered (EXT-2) ------------------------------------------------------------------------------
before="$(revisions)"
cp "$INSTALLED/reports.yaml" "$WORK/reports.yaml.orig"
sed -i 's/max_records: 500/max_records: 501/' "$INSTALLED/reports.yaml"
# A change of the configuration itself, so that there is something to apply.
write_gitea_config "# reviewed again" ""
apply_code=0
apply="$(cli config apply /etc/mandate/config --actor acceptance 2>&1)" || apply_code=$?
after="$(revisions)"
still="$(answers "$(user_mcp alice "$REPORT" "$INPUT")")"
cp "$WORK/reports.yaml.orig" "$INSTALLED/reports.yaml"
restored_code=0
restored="$(cli config apply /etc/mandate/config --actor acceptance 2>&1)" || restored_code=$?
if ! cmp -s "$WORK/reports.yaml.orig" <(git show "HEAD:examples/packages/issue-triage/reports.yaml") ; then fail tampered "the installed copy differs from the committed file"; fi
if [[ "$apply_code" == 1 && "$apply" == *"gitea.yaml"*"presets[1].integrity: preset_integrity_mismatch: expected $PIN; the installed package $PACKAGE 1.0.0 is sha256-"* &&
  "$before" =~ ^[0-9]+\ [0-9a-f]{64}$ && "$after" == "$before" && "$still" == same && "$restored_code" == 0 ]]; then
  pass tampered "one byte changed in reports.yaml: config apply → exit 1, $(grep -o 'preset_integrity_mismatch.*' <<<"$apply" | head -1 | cut -c1-200); revisions unchanged ($before), the report still answers; byte restored: apply → exit 0 ($(tail -1 <<<"$restored"))"
else
  fail tampered "apply exit $apply_code: ${apply:0:600}; revisions before '$before' after '$after'; report: $still; restored exit $restored_code: ${restored:0:300}"
fi

# ---- require-pins (EXT-2, EXT-3) -------------------------------------------------------------------
before="$(revisions)"
write_gitea_config "presets_require_integrity: true" ""
required_code=0
required="$(cli config apply /etc/mandate/config --actor acceptance 2>&1)" || required_code=$?
after="$(revisions)"
gitea_pin="$(cli preset inspect @mandate/gitea-issues 2>&1 | sed -n 's/^integrity: //p')"
magento_pin="$(cli preset inspect @mandate/magento2-catalog 2>&1 | sed -n 's/^integrity: //p')"
write_gitea_config "presets_require_integrity: true" ", integrity: '$gitea_pin'"
# The preset of deploy/config is pinned in its own file.
sed -i "s|package: '@mandate/magento2-catalog', version: '1.1.0' }|package: '@mandate/magento2-catalog', version: '1.1.0', integrity: '$magento_pin' }|" "$MANDATE_ACCEPT_CONFIG_DIR/connections.yaml"
pinned_code=0
pinned="$(cli config apply /etc/mandate/config --actor acceptance 2>&1)" || pinned_code=$?
validated="$(cli validate /etc/mandate/config 2>&1 || true)"
if [[ "$required_code" == 1 && "$(grep -c 'presets\[0\].integrity: preset_integrity_required: presets_require_integrity is set and this entry has no integrity$' <<<"$required")" == 2 &&
  "$required" == *"gitea.yaml"* && "$required" == *"connections.yaml"* && "$required" != *"presets[1]"* && "$after" == "$before" &&
  "$gitea_pin" =~ ^sha256-[A-Za-z0-9+/]{43}=$ && "$magento_pin" =~ ^sha256-[A-Za-z0-9+/]{43}=$ && "$(grep -c "integrity: '$magento_pin'" "$MANDATE_ACCEPT_CONFIG_DIR/connections.yaml")" == 1 &&
  "$pinned_code" == 0 && "$pinned" == *"applied revision"* &&
  "$(grep -c '^preset .*, pinned (sha256-' <<<"$validated")" == 3 && "$(grep -c ', not pinned' <<<"$validated")" == 0 && "$(answers "$(user_mcp alice "$REPORT" "$INPUT")")" == same ]]; then
  pass require-pins "presets_require_integrity with two presets unpinned: apply → exit 1, each named ($(grep -o '^[a-z.]*yaml:[0-9:]* presets\[0\].integrity: is required.*' <<<"$required" | tr '\n' ';' | cut -c1-240)), the pinned package not named, no revision; pinned to the hashes preset inspect prints: $(tail -1 <<<"$pinned"); validate shows 3 pinned presets, none unpinned; the report answers"
else
  fail require-pins "unpinned exit $required_code: ${required:0:400}; revisions '$before' → '$after'; gitea pin '$gitea_pin'; magento pin '$magento_pin'; pinned exit $pinned_code: ${pinned:0:400}; validate: ${validated:0:400}"; diagnose
fi

result
