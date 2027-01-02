# ADR 0096: Every tool says what it is, the server describes itself, and a refusal says what to do next

- Status: Accepted
- Date: 2026-12-28
- Requirements: MCP-12, MCP-13, MCP-14, MCP-8, EXE-7, SEC-3, SEC-6, SEC-11, CFG-2, AUTH-2
- Makes an exception to: ADR 0085 (what a warning message may quote)

## Context

Claude and ChatGPT each publish what a server must meet before its directory lists it, and a client can
use a tool's annotations to decide whether to ask its user before a call. Mandate's tool list was built
for correct policy, not for those readers:

- `openWorldHint` was stated nowhere and `destructiveHint` only for operations. The protocol reads an
  absent hint as its default, which is the dangerous one for these two.
- Built-in tools had no title, and an operation only when one was configured.
- `operation_prefix` is applied after the schema's limit of 64 characters, and nothing remarked on it.
- The server said its version was `0.0.0` and had no server card.
- Some refusals carried a reason in the structured content; policy denials and invalid arguments
  carried none, and none said systematically what the caller can do.

## Options considered

What `destructiveHint` means for a tool that prepares a change-set:

- **A. What the call itself does.** It only prepares, so nothing is destructive. Untrue for a role whose
  rules let a change-set run without approval, and for a client that submits in the same turn.
- **B. What the operation does when it runs.** The client may ask once more than is needed. Chosen.
- **C. The caller's approval rule.** One tool would be annotated differently per user, and a list a client
  kept would be wrong after a change of role.

Where a missing title comes from:

- **Refuse the configuration.** Not possible in a minor release (ADR 0085).
- **Serve no title.** The tool then fails a requirement of the Claude directory.
- **Serve the ID read as words, and warn.** Chosen.

A tool name over 64 characters:

- **Refuse the load.** The same rule of ADR 0085 forbids it.
- **Shorten the name.** Two names could become one, and no grant would name what is served.
- **Warn.** Chosen. What it means is under Decision.

## Decision

These choices were made with this increment and are the owner's to overrule: rule B, `rollback_changeset`
as a read, the two cancels as destructive, and a warning for a name that is too long.

**Hints (MCP-12).** Every tool states all three, by the table of MCP-12. No hint depends on the caller, and
where the truth is unknown it is the less safe one:

- Only a create adds without overwriting. An update replaces a value, and that it can be rolled back does
  not change that. What a `write_opaque` does is unknown, so it is destructive.
- A process is never read-only: it starts a run. It is destructive when one of its steps calls an operation
  that is not a read, or one that is not found.
- An operation and a report over upstream reads have `openWorldHint: true`. ChatGPT's guideline permits
  `false` for a bounded private account; Mandate cannot know what a connection is bound to.
- `submit_for_approval` and `decide_changeset` let a change reach the upstream system: destructive and open.
- `cancel_changeset` and `cancel_process_run` are destructive and open too. A cancel during an execution
  stops a bulk write between two batches (EXE-7): part of the change is upstream, part is not, and the
  execution is not resumed. A cancelled run cannot be resumed either, and starting the process again
  repeats the steps that ran. Both decide whether a next write happens. The design had them as neither, for
  changing only Mandate's own record; that is not so, and a tool is never announced safer than it is. The
  cost is one question of the client before a cancel. This departs from the design's table and is open to
  the owner.
- `create_plan` and `exclude_changeset_items` change only Mandate's own record and stop nothing: neither.
- `rollback_changeset` is read-only. It said otherwise, with the reason that it leads to a write which the
  user confirms on the page. It writes nothing itself, the confirmation needs a fresh login on the trusted
  page (SEC-8), and no later call of the client completes it, so rule B gives it nothing to announce.

The title and the hints are required fields of a built-in tool's type, so one without them does not compile.

**Titles.** The configured title is served unless it holds only white space, control characters or invisible
format characters (U+200B and its like). This covers operations, processes and reports. Only an operation
warns, `operation_without_title`.

**Names and order (MCP-13).** An operation whose ID is over 64 characters with its `operation_prefix` loads
with `tool_name_too_long`. It is served to nobody: grants, overrides, process calls and report sources name
an operation by an ID of at most 64, so none can name this one. The limit therefore holds for every tool
that is listed, by the schema and not by the warning, which only tells the administrator why the operation
cannot be granted. The order of `tools/list` was already fixed; it is now stated and tested.

**Warnings (CFG-2, SEC-6).** The three checks look at enabled operations; the check for instructing phrases
(`description_reads_as_instruction`) also looks at processes and reports. ADR 0085 says that a warning
never quotes a configuration value. These do: they name the tool with its prefix, or the title derived from
its ID, and the phrase of the fixed list. None is a secret, and without the name an administrator cannot
find the operation.

**The server about itself (MCP-14, AUTH-2).** `serverInfo.version` is the product version. The server card
is that of SEP-2127, at the path the SEP recommends. The functions that build it and the protected-resource
metadata take the environment and no configuration, so neither can name an operation, role, connection or
upstream host. The SEP has no key for authorization, so the card says nothing about it; the
protected-resource metadata does. It has one key for an address to read, `websiteUrl`, which holds
`MANDATE_DOCUMENTATION_URL`. That address is served to anyone, so one with user information is refused at
start, with a message that does not repeat it. The card uses the per-address limit for unauthenticated
requests: `/healthz` has no limit, and a public route without one is not wanted.

**Refusals (SEC-11).** A tool result with `isError` keeps its text of 1.6.0 as a prefix, character for
character, and gains one of five fixed sentences and `structuredContent.code`. When the answer links a page,
`Open: <address>` stands before the sentence. The last step of the pipeline completes any error that lacks
a code or a sentence (`internal`, and the sentence that names the correlation ID).

- "Prepare the change-set again." is said only of a change-set that can no longer be used, `failed` or
  `expired`, whose execution never started and which is a step of no process run and no plan. One that waits,
  runs or is done must not be prepared a second time, or its writes happen twice; neither must one that failed
  after its execution started, which may have written. A `cancelled` one that a call names is not prepared
  again; only a call whose own preparation was cancelled while it waited is still told to prepare again. A step prepared again on its own would leave its run's
  guards or its plan's order (PRC-8, PRC-15, EXE-13). One that is being prepared is worth a wait of two seconds.
- A hash that is not the change-set's is a wrong argument, on every tool: the change-set is live, and
  `get_changeset` shows its hash. Only a seal that this release cannot recompute (CS-4), and a stored hash that no longer
  matches at the start (SEC-9), are answered by the rule above.
- Where none of the five sentences says what can be done (a step whose run ended or whose earlier step
  failed, a failed execution, a finished change-set), it is "Call it again with other arguments.": it says
  little and leads to nothing harmful. The set stays closed; a sixth sentence is the owner's to add.
- A failed preparation of a call is prepared again, unless the same call would fail the same way: on its
  targets or file (other arguments), on the configuration or a credential (the administrator), on an upstream
  tool that changed or an execution service that is down (the operator).
- A policy denial adds only whom to ask, except for `calls_per_minute`, which names the seconds to wait.
- A JSON-RPC error stays one, with its message, and gains `error.data.code`. It is `unknown_tool` both for
  a tool that does not exist and for one the caller may not use (MCP-2); which one it was is in the audit
  only. A 429 is unchanged.

## Consequences

- Three hints served by 1.6.0 change their value: `destructiveHint` of a `write` that is not a create, from
  `false` to `true`; `destructiveHint` of a `write_opaque`, from `false` to `true`; and `readOnlyHint` of
  `rollback_changeset`, from `false` to `true`. A client may ask before the first two and may stop asking
  before the third. Every other hint is as it was, or is stated where it was absent and a client had to
  assume the protocol's default; for the two cancels the stated value is that default, so a client may ask
  before them.
- **Open:** both directories ask that a description says when to use the tool. Several built-in ones do
  not, `ping` ("Check that Mandate is reachable.") and `list_my_operations` among them, and nothing checks
  it for a configured one. To be written before a submission.
- Claude's "tools that modify or delete data" can be read to include a create, and the two built-in tools
  that change only Mandate's own record. The narrower reading is kept.
- A script that compares a whole refusal text breaks. The start of the text and the code are what to match.
- `io.github.serhii-f8/mandate` is the card's `name` until the owner names another.
- The card's path is fixed at `/mcp/server-card`. A proxy that publishes `/mcp` under another path must map
  this one too.
- `apps/api` gains `ajv` and `ajv-formats` as development dependencies, to check the card against the SEP's
  schema.

Known limits:

- A configured phrase list finds five phrases and is no review of a description.
- Inside a preset bound with `preset_params`, a warning reads "makes preset operation X invalid: id:
  <code>: …", as the older warnings there do, although nothing is invalid.
- No full stop is put between a validator's or a policy's text and the sentence: the old text is kept as it is.
- `tasks/get` names the correlation ID of the request that asks, not of the call that made the task.
- A person reads the next step in the widgets too: they show the text of a refused call as the message of the
  button, and the sentence is written for a caller of tools. Cutting it there needs the sentences in
  `packages/core`, whose one entry point imports Node modules, so a second entry point and a new dependency
  of the widget bundles. Not done here.

2027-01-01: a call that names a `cancelled` change-set is answered "Call it again with other arguments.".
The answer to a preparation that was cancelled while its call waited is unchanged ("Prepare the change-set
again."). This replaces the
known limit of 1.7.0, that a source cancelled because items were excluded from it still said "Prepare the
change-set again.": it left its run, so nothing on it told that another change-set held its items.

## Verified

2026-12-28, from documents:

- **Server card.** [SEP-2127](https://modelcontextprotocol.io/seps/2127) is Final, on the Extensions Track.
  The wire format is in the repository `modelcontextprotocol/ext-server-card` (before:
  `experimental-ext-server-card`). `schema.json` at commit `28db12c9b4a379489d46e49bf1bd4a991f05c9b7` is
  committed as `apps/api/test/fixtures/server-card.schema.json`. A card has ten keys: `$schema`, `name`,
  `version` and `description` are required; `title`, `websiteUrl`, `repository`, `icons`, `remotes` and
  `_meta` are optional. None is for authorization or tools. The path `<endpoint>/server-card` is reserved and
  recommended. CORS headers are a MUST; caching, `ETag` with 304 and rate limiting are SHOULD.
- **Claude**, <https://claude.com/docs/connectors/building/review-criteria.md>: a `title` and the applicable
  hint on every tool, `destructiveHint: true` for tools that modify or delete data, names of at most 64
  characters, descriptions that say "what the tool does and when to invoke it" and do not tell Claude how
  to behave, no generic errors without detail. Nothing about the characters of a name.
- **ChatGPT**, <https://developers.openai.com/apps-sdk/app-submission-guidelines>: all three hints as explicit
  booleans; `readOnlyHint: false` for starting jobs or workflows; `destructiveHint: true` for deletion,
  overwriting and cancellation, and being able to undo does not by itself justify `false`; `openWorldHint` may
  be `false` for a bounded private account; a description explains the tool's "purpose and behavior, when to
  use it, and any relevant limitations or side effects". Nothing about the length or the characters of a name.

2026-12-28, by tests on this branch:

- `apps/api/test/e2e/tool-surface.e2e.test.ts`: the list of an installation with every shipped preset and the
  example packages, over HTTP: a title, three booleans, a name of at most 64 and a description of at most
  2000 characters for every tool, the stated order, and a load without a warning. An operation backed by an
  upstream MCP server is not covered there: it is listed only once its upstream tool was reached.
- `apps/api/src/mcp/tool-hints.test.ts`: the table of MCP-12, with a row for every built-in tool.
- `apps/api/src/mcp/server-card.test.ts`: the card validates against the SEP's schema and holds only its keys.
  The conformance test ties its protocol versions to those the suites run. SDK 2.4.0 does not export
  2026-07-28 in its list of versions, so the card's are a constant.
- `apps/api/test/e2e/security-denials.e2e.test.ts`: the code and next step of the denial paths whose catalogue
  entry names that file, over HTTP. `apps/api/src/security/denial-answers.test.ts`: the same for every entry
  that is answered by a tool result, through the pipeline; an entry that nothing produces fails it.
  `apps/api/src/mcp/tool-pipeline.refusals.test.ts`: refusals start with their text of 1.6.0 and none leaves
  without a code. The refusals of each built-in tool are in its own unit test.
- `scripts/acceptance/`: `phase-2.sh`, `phase-9.sh`, `process.sh`, `reports.sh`, `release.sh` and
  `triggers.sh` pass on a composed stack. `phase-3.sh` and `phase-4.sh` were not completed: a new Magento
  sandbox does not install, because Composer refuses packages with security advisories.

### Not yet verified

Nobody has looked at this tool list in Claude or in ChatGPT. That needs accounts with both and an
installation that can be reached from the internet. To be looked at there:

- the titles as each client shows them;
- whether a name with a dot, such as `catalog.search_products`, is accepted. Neither document allows or
  forbids it. A refusal is a finding for the owner; no tool was renamed for it;
- which of these the client asks about before the call: `catalog.search_products`, a create, an update,
  `submit_for_approval`, `rollback_changeset`.
