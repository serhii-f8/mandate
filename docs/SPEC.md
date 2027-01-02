# Mandate — Technical Specification

Version 1.0. This document specifies the product. Requirement identifiers from sections 5 and 6
(`MCP-1`, `POL-3`, `NFR-7`, ...) are cited in code comments, test names and commit messages. Decisions
cited as "ADR NNNN" are in the [decision records](decisions/README.md). For a guided introduction,
start with the [guide](guide/README.md).

## 1. Scope and design principles

The system is a self-hosted, open-source MCP server that sits between AI clients and a company's business systems. It decides who may run which operation, prepares write operations as reviewable change-sets, routes them through human approval, executes them reliably, and records everything.

It is one MCP endpoint per installation. Employees connect their AI client to it and to nothing else. Credentials for business systems are stored only on the platform.

### Design principles

- **Default deny.** A role sees and can call only the operations explicitly granted to it. Operations that are not granted are not listed to the client.
- **The model is not trusted.** The model translates a request into a tool call. Permission checks, diffs, approval screens and execution are server code with no model in the path.
- **Approve a fixed artifact.** An approval applies to an immutable change-set identified by a content hash. Any change produces a new change-set.
- **Configuration as code.** Roles, connections, operations and limits are YAML files validated at load time. There is no general-purpose admin panel.
- **Small trusted UI.** The pages show (a change-set, the approval queue, the audit log, process runs, reports), approve and take credentials. They do not configure, and they start no work: a change-set is prepared and a process is started from an AI client or by a trigger. The same components are delivered as in-chat widgets and as standalone pages.
- **Reuse upstream APIs.** Business systems are reached through their existing REST APIs or MCP servers. No direct database access.
- **Generic adapters, curated presets.** Any MCP server or OpenAPI spec can be attached without code. Preview, batching and rollback for an operation are added through a declarative manifest.
- **Client independent.** Authorization, change-sets, approvals and execution behave identically for any MCP client. Presentation follows what the client declares: clients that cannot render widgets receive text plus a link, and clients without the Tasks extension follow a change-set with `get_changeset` (MCP-7).
- **Single-tenant installation.** One deployment serves one organization.

## 2. Architecture

The platform runs as two processes built from one codebase, plus three infrastructure services. An optional third-party MCP gateway may sit in front of it; nothing sits between it and the business systems.

### Components

| Component | Kind | Responsibility |
| --- | --- | --- |
| `api` | Our process | MCP endpoint, tool registry, policy checks, change-set creation, widget resources, REST API for trusted pages |
| `worker` | Our process | Temporal worker: operation lifecycle workflows and activities that call upstream systems |
| `web` | Our static bundle | Trusted pages; also the source of widget bundles |
| PostgreSQL | Infrastructure | Configuration snapshot, connections, encrypted credentials, change-sets, approvals, audit |
| Temporal | Infrastructure | Durable execution of operation workflows |
| Identity provider | External | User login and group membership (Keycloak bundled; Okta or Entra supported) |
| AI client | External | Claude, ChatGPT, terminal or custom MCP clients |
| Business systems | External | Reached through their REST APIs or MCP servers |

### Request path for a write operation

1. The AI client calls a `prepare` tool on the `api` MCP endpoint with a bearer token issued by the identity provider.
2. `api` validates the token, resolves the user's role, and evaluates policy against the operation and its arguments.
3. `api` starts an operation workflow in Temporal, keyed by the new change-set ID.
4. A `worker` activity reads current state from the upstream system through the adapter and stores the computed diff as a change-set in PostgreSQL.
5. `api` returns a text summary that contains the fallback URL, plus structured content for the widget. The widget itself is linked from the tool definition (`_meta.ui.resourceUri`), not from the result.
6. The requester submits the change-set for approval, from the widget or by calling a tool.
7. The workflow waits until the change-set is approved, cancelled or expired. An approver decides on the trusted page; decisions are stored rows, and after the last approval `api` starts execution, which wakes the workflow with a signal that carries no data (ADR 0030). Deciding in a widget is an opt-in per role, through an approval tool declared with `_meta.ui.visibility: ["app"]`, and is never available for operations that require step-up authentication or are `destructive`: hiding that tool from the model is enforced by the host, not by the server (ADR 0008). The audit records the channel of every decision.
8. On approval, `worker` activities write to the upstream system in batches, storing prior values for rollback.
9. Progress is exposed through workflow queries. The final result is written to audit and sent to notification channels.

Read-only and low-risk operations skip steps 3 to 8: `api` checks policy, calls the adapter directly, and writes an audit entry.

### Boundaries

| Concern | Owner |
| --- | --- |
| Understanding the user's request, choosing a tool | AI client and model |
| Authentication, group membership | Identity provider |
| Authorization, change-sets, approvals, execution, audit, widgets | Platform |
| Business validation of written data | Upstream system |
| Catalog and federation of unrelated MCP servers | Optional external gateway |

## 3. Technology stack and repository layout

The whole system is TypeScript in one pnpm monorepo. Payload CMS is not used.

| Layer | Choice |
| --- | --- |
| Language and build | TypeScript, Node LTS, pnpm workspaces, Turborepo |
| API server | NestJS |
| MCP | Official TypeScript SDK v2 (`@modelcontextprotocol/server` and `@modelcontextprotocol/node`; not `@modelcontextprotocol/sdk` 1.x), `createMcpHandler` mounted in a NestJS controller, protocol 2026-07-28 (stateless by protocol); Tasks extension implemented in `api`; MCP-Nest not used (ADR 0003); MCP upstreams reached with `@modelcontextprotocol/client` from `packages/adapters` (ADR 0050) |
| Workflows | Temporal, TypeScript SDK |
| Database | PostgreSQL with Drizzle ORM and SQL migrations |
| Authorization | In-house RBAC evaluator behind a `PolicyEngine` interface |
| Identity | OAuth 2.1 resource server; Keycloak 26.8.x bundled as the default authorization server, started with `--features=cimd,resource-indicators` (both experimental in Keycloak) |
| Secrets | Envelope encryption in PostgreSQL; master key from environment or KMS |
| Widgets and pages | React, Vite with `vite-plugin-singlefile`, `@modelcontextprotocol/ext-apps` 2.x (its peers are the split SDK packages `@modelcontextprotocol/server`, `/client`, `/core` ^2.0.0) |
| Configuration | YAML validated with Zod schemas |
| OpenAPI adapter | OpenAPI parser plus Ajv for argument validation |
| Observability | OpenTelemetry traces and metrics, structured JSON logs |
| Tests | Vitest, Testcontainers, Temporal test environment |
| Packaging | Docker images, Docker Compose |
| License | Apache 2.0 |

### Repository layout

```
apps/
  api/              NestJS: MCP endpoint, REST API for pages, auth guards
  worker/           Temporal worker: workflows and activities
  web/              React: trusted pages
packages/
  core/             domain model, policy evaluation, manifest engine, diff
  db/               Drizzle schema, SQL migrations, migrator, repositories (ADR 0011)
  adapters/         mcp-upstream adapter, openapi adapter
  widgets/          React components built as MCP Apps and as page parts
  connector-sdk/    types and helpers for presets and code operations
  config/           YAML schemas, loader, validation, CLI
  testing/          in-memory executor, fake upstream, fixtures
  temporal/         payload codec, Temporal executor and workflow starter, workflow contract (ADR 0027)
  upstream/         configuration load options and the upstream reader shared by api and worker
presets/
  magento2-catalog/ curated operations and manifests for Magento 2
  gitea-issues/     second preset: Gitea issues, built only through public interfaces (ADR 0050)
deploy/
  docker-compose.yml  api, worker, postgres, temporal, keycloak
docs/
```

`packages/core` has no dependency on NestJS, Temporal, a database driver or any adapter. `api` and `worker` depend on `core`, `db` and the infrastructure packages (`config`, `connector-sdk`, `adapters`, `upstream`, `temporal`); `db` implements the repository interfaces owned by `core`; adapters depend on `connector-sdk` only.

## 4. Domain model

Nine entities carry the system. Configuration entities are loaded from YAML; runtime entities live in PostgreSQL.

| Entity | Source | Key fields | Notes |
| --- | --- | --- | --- |
| Connection | YAML | `id`, `adapter`, `base_url` or `mcp_url`, `credential_ref`, `preset` | One per upstream system instance |
| Credential | Database | `ref`, `ciphertext`, `key_version` | Entered on a trusted page; never in YAML |
| Operation | YAML or preset | `id`, `connection`, `upstream`, `risk`, `input_schema`, optional `manifest` | The unit that is granted, called and audited |
| Manifest | YAML or preset | `id_arg`, `scope_args`, `read_before`, `batch_size`, `rollback`, `fields` | Makes an operation previewable and reversible |
| Role | YAML | `id`, `grants[]`, `limits`, `approval` | Mapped from identity provider groups |
| Grant | YAML | `operation`, `scope`, `deny_fields` | Belongs to a role |
| ChangeSet | Database | `id`, `operation`, `requester`, `args`, `hash`, `status`, `stats` | Immutable after `prepared` |
| ChangeItem | Database | `changeset_id`, `target_id`, `before`, `after`, `status`, `error` | One row per affected record |
| AuditEvent | Database | `id`, `ts`, `actor`, `action`, `subject`, `decision`, `correlation_id`, `prev_hash` | Append-only, hash-chained |

Approvals are stored as rows linked to a change-set: `approver`, `decision`, `comment`, `ts`, `auth_time`, plus the round, step, the hash and number of changes the approver saw, and the channel (ADR 0030).

### Operation risk classes

| Class | Meaning | Default handling |
| --- | --- | --- |
| `read` | No state change upstream | Policy check, direct call, audit |
| `write` | State change with a manifest | Change-set, approval per role rules, workflow execution |
| `write_opaque` | State change without a manifest | Approval shows raw arguments; no diff, no rollback |
| `destructive` | Deletes or irreversible effects | Always requires approval and step-up authentication; the only risk class for a manifest `delete` (ADR 0071) |

### Change-set lifecycle

`preparing` → `prepared` → `pending_approval` → `approved` → `executing` → `completed` or `completed_with_errors` or `failed`.

Side exits: `rejected`, `expired`, `cancelled` from any state before `executing`; `failed` from `preparing` when preparation cannot complete; `cancelled` from `executing` when a cancellation stops the execution after its current batch (EXE-7); `rolling_back` → `rolled_back` (or `failed`) after execution, from `completed`, `completed_with_errors`, and from `cancelled` or `failed` when execution had started and written items, while the rollback window is open (ADR 0042); `pending_approval` → `prepared` when an approver returns the change-set with a comment, after which the requester may submit it again (a new approval round) or cancel it (ADR 0030). A change-set that does not require approval moves from `prepared` to `executing` when the requester confirms (ADR 0024).

## 5. Functional requirements

Requirements are grouped by module. Each has a stable ID for reference in issues and tests.

### 5.1 MCP server

- **MCP-1** Expose one Streamable HTTP MCP endpoint conforming to protocol version 2026-07-28, which is stateless by protocol: no `initialize` handshake, no `Mcp-Session-Id`, every request carries its version and capabilities. Clients that still speak the 2025-era protocol are served through the SDK's stateless legacy fallback (ADR 0003); Phase 1 verifies per-user tool lists on that path; such clients get the non-Tasks result of MCP-7 (ADR 0027).
- **MCP-2** Return a per-user tool list built from the user's role grants. Tools not granted are absent from the list, and a call to one is rejected as an unknown tool. `tools/list` results are marked `cacheScope: "private"`.
- **MCP-3** Validate every tool call's arguments against the operation's input schema before any policy or upstream call. An argument declared as a file (OPS-8) carries the ID of the caller's staged file; the change-set stores its descriptor in its place (CS-10).
- **MCP-4** Return structured tool results with a short text summary suitable for clients without widget support.
- **MCP-5** Serve widget bundles as MCP Apps UI resources (`ui://` URI, MIME `text/html;profile=mcp-app`, one self-contained HTML document) and link them from tool definitions with `_meta.ui.resourceUri`; results carry the widget's data in `structuredContent`.
- **MCP-6** Include a fallback HTTPS URL to the trusted page in the text content of every result of a tool that declares a widget, when the result refers to a change-set; a refusal that names no change-set has no page to link (ADR 0035). The same text goes to every client; the server does not vary results by client capability.
- **MCP-7** Expose long-running operations through the MCP Tasks extension (`io.modelcontextprotocol/tasks`): to a client that declares the extension on the request, `tools/call` returns a task handle (`resultType: "task"`) and `tasks/get`, `tasks/update`, `tasks/cancel` are served by any `api` instance from durable task state in PostgreSQL, with an ownership check on every task request. A client that does not declare the extension, including a 2025-era client on the legacy path, receives a result carrying the change-set ID after a bounded wait: the outcome when the work finished within it, otherwise the current status, which it follows with `get_changeset` (ADR 0027).
- **MCP-8** Provide built-in tools independent of connections: `list_my_operations`, `get_changeset`, `submit_for_approval`, `cancel_changeset`, `rollback_changeset`. (The tools of processes, `get_process_run`, `cancel_process_run` and `list_process_runs`, are PRC-7 and PRC-13.) `rollback_changeset` checks that a rollback is possible and returns the trusted-page link where the rollback is confirmed (SEC-8, ADR 0042); it changes nothing and is announced read-only (MCP-12).
- **MCP-9** Tool names and descriptions come from the operation definition and can be overridden in configuration.
- **MCP-10** Provide the built-in tool `create_plan`, listed to every authenticated caller, which puts 2 to 20 change-sets the caller prepared in order (CS-9) and answers the plan with each step's position, ID, operation and status. Its arguments (a title of 1 to 200 characters without control characters, and change-set UUIDs) are validated before anything runs; a refusal names its fixed reason and, when there is one, the change-set. A change-set the caller did not request is answered as `not_found`, exactly as an unknown one (SEC-1). `get_changeset` of a plan step carries `plan: { id, title, step, of, steps }`, where a sibling step shows only its position, ID, operation and status (ADR 0074).
- **MCP-11** Provide the built-in tool `list_staged_files`, which takes no arguments and is read-only. It is visible to the callers who may stage files (a role with a grant on an operation that declares file arguments, CS-10); to any other caller it does not exist and a call is answered as an unknown tool (MCP-2). It answers `{ uploadUrl, files }` where `uploadUrl` is `<public URL>/app/files` and `files` is the caller's own staged files that still have content, newest first, at most 200, with ID, name, media type, size, `sha256`, preview kind and creation and expiry times. It never returns file content, nor the name, hash or ID of another user's file (SEC-1, SEC-3). A tool call that passes a file argument as a UUID is refused before anything is created when the file is unknown, someone else's or purged (`file_not_found`), above the operation's limit (`file_too_large`) or of a type the operation does not allow (`file_type_not_allowed`); the answer names the path of the argument, and the `tool.call` audit row carries `errorCode` and `pointer`, never a file name. A value that is not a UUID is refused by argument validation (MCP-3) before policy.
- **MCP-12** Every tool in `tools/list` has a title that is not empty and states `readOnlyHint`, `destructiveHint` and `openWorldHint` as booleans. The title is the configured one; when none is configured, or it holds only white space, control characters or invisible format characters, it is the ID read as words (`catalog.search_products` is "Catalog search products"). A hint describes the change a tool sets in motion, not only what the call itself does; it never depends on the caller, and where the truth is unknown it is the less safe one (ADR 0096):

  | Tool | `readOnlyHint` | `destructiveHint` | `openWorldHint` |
  | --- | --- | --- | --- |
  | Operation, risk `read` | true | false | true |
  | Operation, risk `write`, action `create` | false | false | true |
  | Operation, any other `write`, `write_opaque`, `destructive` | false | true | true |
  | Process with a step that calls an operation whose risk is not `read` | false | true | true |
  | Process without such a step | false | false | true |
  | Report | true | false | true |
  | `ping`, `list_my_operations`, `get_changeset`, `review_changeset`, `list_staged_files`, `get_process_run`, `list_process_runs`, `rollback_changeset` | true | false | false |
  | `create_plan`, `exclude_changeset_items` | false | false | false |
  | `submit_for_approval`, `decide_changeset`, `cancel_changeset`, `cancel_process_run` | false | true | true |

- **MCP-13** No tool is listed under a name longer than 64 characters. An ID and a `tool_name` are limited to 64 by the configuration schema. `operation_prefix` is applied after that check and can make an operation ID longer; no grant, override, process or report can name such an operation, so it is served to nobody, and the load warns (`tool_name_too_long`, CFG-2). The order of `tools/list` is fixed: built-in tools, operations, processes, reports, each in configuration order.
- **MCP-14** The server describes itself and says nothing of its configuration. `serverInfo` carries the product version. `GET <MCP endpoint>/server-card` answers, without a token, the server card of SEP-2127 as `application/mcp-server-card+json` with the keys `$schema`, `name`, `title`, `version`, `description`, `remotes` (the type `streamable-http`, the address of the MCP endpoint and the protocol versions the conformance suites prove) and, when `MANDATE_DOCUMENTATION_URL` is set, `websiteUrl`; an address with user information is refused at start. It is computed from the environment and constants only: no tool, operation, role, connection or upstream host. Any origin may read it (CORS), it may be cached for an hour and it is revalidated with an `ETag`. A read counts against the per-address limit for unauthenticated requests (SEC-10) (ADR 0096).

### 5.2 Identity and authentication

- **AUTH-1** Act as an OAuth 2.1 resource server: validate signature, issuer, audience and expiry of every access token; the audience must equal the MCP endpoint's canonical URL (the RFC 8707 resource).
- **AUTH-2** Publish RFC 9728 protected resource metadata at the root and the path-suffixed well-known URL, and answer unauthenticated MCP requests with 401 and a `WWW-Authenticate` header carrying `resource_metadata`. The metadata carries `resource_documentation` when `MANDATE_DOCUMENTATION_URL` is set.
- **AUTH-3** Resolve roles from identity provider group claims through a configurable mapping.
- **AUTH-4** Support service accounts for non-interactive clients through the client credentials grant, each mapped to a role.
- **AUTH-5** Authenticate trusted pages through OIDC login against the same identity provider.
- **AUTH-6** Enforce step-up authentication on approval when the operation or role requires it, by checking `auth_time` against a configured maximum age.
- **AUTH-7** Never forward the user's access token to an upstream system.
- **AUTH-8** The realm configuration shipped for the bundled Keycloak accepts pre-registered clients and Client ID Metadata Documents from configured trusted domains by default; anonymous Dynamic Client Registration is off by default and can be enabled with a redirect-URI host allow list. PKCE with S256 is enforced for every client, however it was registered. The shipped realm lets a user obtain a refresh token when the client requests `offline_access` (claude.ai does): users hold the realm default roles and the `offline_access` client scope is mapped to its role (ADR 0009). The platform itself issues no tokens.

### 5.3 Policy

- **POL-1** Deny by default. A call is allowed only when a grant in the caller's role matches the operation.
- **POL-2** Evaluate scope constraints against call arguments, for example allowed brands or categories.
- **POL-3** Reject calls that touch fields listed in `deny_fields` or outside an allow-list when one is set. For an operation whose manifest takes `records_arg`, the touched fields are the union of the records' keys without `id_field`, so one denied field in one record denies the call (ADR 0070).
- **POL-4** Enforce limits per role: records per operation, records per day, calls per minute, concurrent executions.
- **POL-5** Determine whether approval is required from operation risk class, record count thresholds and role rules. A grant may carry its own rule, which replaces the role's for the calls it allows, and a rule may list field rules: the first one naming a field the call touches replaces it. The same resolution applies at submission, at execution start and in `config explain`; when the touched fields cannot be read and the rule has field rules, the change is unroutable and is not approved or executed (ADR 0066).
- **POL-6** Re-evaluate policy at execution start, so a role change after preparation is honoured.
- **POL-7** Provide a dry evaluation entry point that returns the decision and the matching rule without side effects.
- **POL-8** Record every decision, allow or deny, as an audit event with the rule that produced it.

### 5.4 Connections and adapters

- **CONN-1** MCP upstream adapter: connect to a remote MCP server by URL, fetch its tool list, and register each tool as a disabled operation.
- **CONN-2** OpenAPI adapter: load a spec from URL or file and register each endpoint as a disabled operation with a derived input schema. The adapter accepts Swagger 2.0 as well as OpenAPI 3 and supports importing a filtered subset of operations.
- **CONN-3** Inject the stored credential into upstream calls. Supported schemes: bearer token, API key header, basic, OAuth client credentials and, for upstreams that offer nothing else, the OAuth password grant (RFC 6749 §4.3; the client authenticates by Basic header or by body fields, a token is fetched again on expiry or a 401 and no refresh token is used; ADR 0065) and OAuth 1.0a request signing (RFC 5849; HMAC-SHA256 by default, HMAC-SHA1 on request; each attempt is signed over its method, URL and query with a fresh nonce; not available on MCP connections; ADR 0065).
- **CONN-4** Pin upstream MCP servers by recorded tool-list hash. A changed tool name, schema or description disables the affected operations until re-approved in configuration.
- **CONN-5** Restrict outbound calls to hosts declared in connections. Block private and link-local address ranges unless explicitly allowed per connection.
- **CONN-6** Apply per-connection timeout, retry policy, concurrency limit and, when `rate.requests_per_second` is set, a minimum interval between requests (retries included). A `Retry-After` the client honours also holds later requests of the connection. A request whose turn is further away than the connection timeout fails as `busy`. The interval is kept per process (ADR 0064).
- **CONN-7** Provide a connection test that performs one declared read call and reports the result.
- **CONN-8** Load presets as versioned packages that contribute operations and manifests for a connection. A preset may declare typed parameters with defaults (`params`); a connection that binds it may set their values (`preset_params`), which replace every `{ $param: <name> }` node in the preset's operations and test for that binding before the operation schema is checked. Unknown names and values of another type are refused at the connection, values are never coerced, and code operations receive the values as `ctx.params` (ADR 0067).
- **CONN-9** An opaque HTTP operation may send its file arguments as parts of a `multipart/form-data` request (the connector SDK's call target `http_multipart`). The text fields are the entries of the mapping's `body` template (each a string, number or boolean, else nothing is sent), then one part per file with its name and declared type; a file name is sent as UTF-8 with `"`, CR and LF percent-escaped, so it cannot inject a header or a part; the boundary is random per request. The call is sent once, with the idempotency header and the outcome rules of an ordinary opaque call, and OAuth 1.0a signs method, URL and query only. An adapter that does not know the call target sends nothing (`not_sent`) (ADR 0076).

### 5.5 Operations and manifests

- **OPS-1** An operation is enabled only when declared in configuration or in an applied preset.
- **OPS-2** A manifest declares: identifier argument, scope arguments, the read operation that returns current state, the fields subject to diff, batch size, and the rollback strategy. The values come either as one object for every target (`values_arg`) or as an array of records, each with its own values (`records_arg`, which names the targets itself); exactly one of the two (ADR 0070). `action: update | create | delete` (default `update`) says what the call does to its targets: a `create` needs `records_arg`, and a `delete` needs `ids_arg` or `selector`, takes no values and needs risk `destructive` (ADR 0071). The `read_before` of a create or delete must find a record by identifier whatever its scope: it must not pass a scope argument, and the platform checks the scope on the returned record. A create binding should refuse an existing identifier upstream; that a create never overwrites an existing record is claimed only under such a read. A manifest may also declare `verify_after`, the verify-after stage with its own checks and lookups (EXE-12).
- **OPS-3** Supported rollback strategies: `replay_previous_state`, `inverse_operation`, `none`.
- **OPS-4** Support a selector form of input, for example brand plus filter, that the platform resolves to a concrete list of target IDs during preparation.
- **OPS-5** Allow an operation to be implemented in code through the connector SDK when a manifest is insufficient.
- **OPS-6** Mark upstream bulk endpoints in the manifest so the executor uses them instead of per-record calls. The manifest declares the bulk route, the status route and how per-item results are mapped (index or key).
- **OPS-7** A manifest may declare up to 5 `lookups`: reads of an enabled read operation with `fields_arg` on any connection, keyed per item by the target ID, a field of the item's `after` or `before`, or a field of the current record. During preparation each lookup reads the distinct keys of the pending items of a read chunk; its results feed the preparation checks (CS-3) and are never stored, shown, audited or returned (SEC-3). A failed lookup read fails the preparation with `lookup_failed` and the upstream status; a truncated one, or a page with fewer records than the total the upstream reports, fails it with `incomplete_read`; neither is read as "not found". The write operation's policy decision covers its lookups; the requester needs no grant on the lookup operation. A lookup read uses the egress rules, pacing and credential of its own connection (ADR 0072).
- **OPS-8** An opaque operation with an HTTP binding (`write_opaque`, or `destructive` without a manifest; not MCP-backed, not code) may declare 1 to 5 `files`: each entry names where a file sits in the arguments (`at`, a path of 1 to 8 property names, no array index; paths distinct and none a prefix of another), how it is sent (`send`: `base64` or `multipart`, the same for every entry of the operation), 1 to 20 `media_types`, an optional `max_bytes` (1 to `files.max_bytes`, default `files.max_bytes`) and, for `multipart` only, a unique `part` (default: the argument name; one-segment paths only). The operation needs an explicit `input_schema` in which every parent along the path is an object requiring the next name and the leaf is exactly `{ type: string, format: uuid }`, so a file argument is always present. A grant `scope` must not name a one-segment file path. The global `files` settings, at most one document, are `max_bytes` (1 to 26214400, default 10485760), `staged_ttl_hours` (1 to 720, default 24), `keep_days` (0 to 365, default 7), `per_user_count` (1 to 1000, default 50) and `per_user_bytes` (1 to 10737418240, default 262144000) (ADR 0075).

### 5.6 Change-sets

- **CS-1** Preparation performs no writes upstream.
- **CS-2** Store one ChangeItem per target with `before` and `after` values for the manifest's fields that the call changes (ADR 0024). With `records_arg` an item's `after` holds exactly the fields its record gave (ADR 0070).
- **CS-3** Exclude targets that fail validation or lack required data, and record the reason per item. A manifest may declare ordered preparation `checks`, each a code and a list of predicates from a closed set (`present`, `absent`, `equals`, `in`, `found`, `not_found`) over the item's `after` and `before`, the current upstream record, the call arguments and lookup results; no expressions. An item that passed the built-in exclusions and fails a check is excluded with the first failing check's code. Checks run at preparation only; their outcome is in the hash through each item's status and reason, and their inputs are never stored (ADR 0072).
- **CS-4** Compute a SHA-256 hash over operation ID, normalized arguments and ordered items. The hash is shown on approval and verified before execution. Each change-set stores the version of the hash format it was sealed with and, from version 2, its manifest action, which version 2 binds into the hash. Both are fixed with the hash. Every verification recomputes with the stored version; an unknown version is a hash mismatch. New preparations use the current version; a derived change-set keeps its source's version and action (ADR 0069). Version 3 is used only for a change-set with files (CS-10): its header carries the format name `mandate.changeset.v3` and its arguments hold the file descriptors, so the file content hashes are sealed with them; a change-set without files keeps version 2. A process that does not know version 3 treats it as unknown and fails closed.
- **CS-5** Allow the requester to exclude items before submission. Exclusion produces a new hash. A change-set derived from a plan step (CS-9) that is still `prepared` takes the source's place in the plan in the transaction that seals it, and the source leaves the plan; derived from a source in any other status, or when its preparation fails, it is outside the plan (ADR 0074). A change-set derived from a step of a process run takes that step in the same way, and the source is `cancelled` in the same transaction: outside the run no check of the run would hold it back (PRC-8). When the run does not go on, or the source is no longer `prepared` at that moment, nothing is handed over and the derived change-set ends `failed` with `process_ended` or `source_not_prepared`.
- **CS-6** Expire change-sets after a configurable period. Expired change-sets cannot be approved or executed.
- **CS-7** Detect drift at execution: if an item's current upstream value differs from its stored `before`, skip the item and report it. Absent is `null`: a create item has `before: null`, a delete item `after: null`; a current state equal to `after` is already applied, one equal to neither is drift, and after a write a state not equal to `after` is `failed/not_applied` for a create still absent or a delete still present, while for an update it remains `skipped/drift` (ADR 0071). The stored action must equal the operation's current action, else execution is refused as `policy_denied`; a change-set without a stored action counts as `update`.
- **CS-8** Provide export of a change-set as CSV and XLSX.
- **CS-9** A plan puts 2 to 20 change-sets in order: a title (1 to 200 characters, no control characters) and the change-set IDs, each listed once. Only the requester of every listed change-set may create it, and each must be `prepared`, not expired and in no other plan; the plan is created in one transaction or not at all, with the fixed refusals `not_found`, `not_requester`, `not_prepared`, `already_in_plan`, `duplicate_step`, `too_few_steps` and `too_many_steps`. Each change-set keeps its own hash, approval and workflow; its plan and 1-based step are outside the hash and change only while it is `preparing` or `prepared`. Creating a plan is audited as `plan.created` (ADR 0074).
- **CS-10** A person with a role that grants an operation declaring `files` uploads a file on a trusted page (`POST /api/v1/files`, session, `Origin` and CSRF; body the raw bytes, `Content-Type` the declared media type, `X-File-Name` the percent-encoded name of 1 to 255 code points without control characters, `/`, `\` and not `.` or `..`) with the fixed refusals `forbidden` (403), `invalid_name`, `invalid_media_type`, `empty_file` (400), `payload_too_large` (413) and `quota_exceeded` (409; counted over the owner's files with content, under a per-owner lock, so two uploads at once cannot both pass). The file belongs to its uploader and is stored with the SHA-256 of its content; the server decides its preview kind (`image`, `text` or `none`) from the bytes, never from the declared type, and the media type is never trusted for serving. A tool call names the file by UUID at each declared path; `createChangeSet` refuses, before creating anything, a file that is unknown, someone else's, purged or not a UUID as `file_not_found`, one above the entry's limit as `file_too_large` and one whose declared type is not listed as `file_type_not_allowed`, naming the path and never the file. The stored arguments then carry `{ "$file": { id, name, media_type, size, sha256 } }` at the path and nothing else, the change-set and its file links are created in one transaction, and a change-set with files is sealed with hash version 3 (header `mandate.changeset.v3`); one without files keeps version 2. Before execution the guard requires the operation's declared paths to equal the stored links and each stored argument to be the descriptor of its linked file (`policy_denied` otherwise), and each file's stored content to be present and to hash to the sealed `sha256` (`hash_mismatch` otherwise). Content is removed by an hourly job when the file has no change-set and is older than `staged_ttl_hours`, or when every change-set using it is final and the latest ended more than `keep_days` ago; a file is never purged under a live change-set. Uploads are audited as `file.staged` and purges as `files.purged`, never with a name or content (SEC-3) (ADR 0075).

### 5.7 Approvals

- **APR-1** Route approval requests to users holding the approver role named in the requester's role configuration.
- **APR-2** Enforce separation of duties: the requester cannot approve their own change-set.
- **APR-3** Support single and multi-step approval chains.
- **APR-4** Support approve, reject, and return with comment.
- **APR-5** The approval view, on the page and in a widget alike, is rendered from data the server reads from storage, never from content supplied by the model or the client: original request text, requester, client, policy check results, statistics, a random sample of items with re-sampling, and full item access. For a change-set that names staged files (CS-10), the view also lists them (pointer, name, media type, size, hash, whether content is still available) in the detail answer, in `get_changeset` and in `review_changeset`, never with content; the approver may download each file, and preview an image or text one, through routes guarded like the change-set page. A purged file answers `purged` (410), a file without a safe preview `no_preview` (404); every such answer is `no-store`, `nosniff` and sandboxed, and a download is always an attachment. For a change-set that is a step of a process run (PRC-6), the view names the run, the step and its position.
- **APR-6** The approve action states the number of changes being approved.
- **APR-7** Approval links are single-purpose, require login, and carry no authority by themselves.
- **APR-8** Approval decisions are made on the trusted page. Deciding in a widget is an opt-in per role, off by default, and never available for operations that require step-up authentication or are `destructive`. The channel of every decision (`page` or `widget`) is recorded in audit.

### 5.8 Execution

- **EXE-1** One Temporal workflow per change-set, with the change-set ID as workflow ID. A process run has its own workflow (PRC-7), which starts no change-set workflow as a child and awaits none.
- **EXE-2** Workflow inputs and activity arguments carry identifiers only. Item data is read from PostgreSQL inside activities.
- **EXE-3** Execute in batches of the manifest's size. Each batch is one activity with a retry policy.
- **EXE-4** Every upstream write carries an idempotency key derived from change-set ID and item ID where the upstream supports it; otherwise the activity checks current state before writing. For asynchronous upstream bulk endpoints the activity records the upstream batch identifier before polling and, on retry, resumes polling it instead of resubmitting. An opaque call whose change-set has files (CS-10) first loads each file and compares its hash with the descriptor sealed in the change-set; content that is missing, purged or different, or links that are not exactly what the operation's `files` declare, end the item `failed` with `file_unavailable`, nothing is recorded as sent and no request leaves. For `send: base64` the descriptor at each path is replaced by the content as standard base64 with padding, and the call then goes out through the same single send, with the same idempotency key and the same resend rule. Content is loaded inside the activity: workflow inputs, signals, activity arguments and results, logs and audit carry no content, base64 or file name (SEC-3).
- **EXE-5** Record per-item outcome. A failed item does not stop the remaining batches unless the failure rate exceeds a configured threshold.
- **EXE-6** Expose progress through a workflow query: total, done, failed, skipped. During the verify-after stage (EXE-12) the status stays `executing` and the change-set's statistics carry the verification counts (pending, confirmed, unconfirmed); the final status counts unconfirmed items as errors (`completed_with_errors`).
- **EXE-7** Support cancellation before and during execution. Cancellation during execution stops after the current batch. A cancellation during the verify-after stage (EXE-12) stops the verification at its next look: pending items become `unconfirmed` with `verify_cancelled`, and the change-set ends with the status its items give, not `cancelled`, because every write already happened.
- **EXE-8** Rollback runs as a compensation phase of the same workflow, restoring `before` values for successfully written items. For a create the inverse operation is a delete of the same identifier field, for a delete a create that restores the manifest's `fields` only (ADR 0071). The workflow accepts a rollback request until a configured window after execution ends (ADR 0042). A plan step (CS-9) cannot be rolled back while a later step of its plan is `executing` or `rolling_back`, or has written items (`stats.written > 0`) and is not `rolled_back`; a later step that started but wrote nothing does not block it. Such a request is refused as not rollbackable with `plan_order`, decided in the request's transaction under the plan's lock so a later step cannot start meanwhile (ADR 0074).
- **EXE-9** Use child workflows or continue-as-new for change-sets above a configured item count.
- **EXE-10** Define workflow versioning rules (patch IDs, lifecycle, mandatory replay tests against recorded histories) so that workflows waiting for approval survive a deployment; a patch may be deprecated no earlier than the approval expiry period plus the longest execution time after its deployment, and removed only once those executions have left retention (ADR 0006).
- **EXE-11** The executor is accessed through an interface with a Temporal implementation and an in-memory implementation for tests.
- **EXE-12** A manifest may declare `verify_after`: `after_seconds` (0 to 86400, default 0), `every_seconds` (10 to 3600, default 30), `timeout_seconds` (10 to 604800, default 600, not below `after_seconds`, at most 1000 looks), 1 to 20 `checks` with the predicates of CS-3 and up to 5 own `lookups` (OPS-7); `{ record }` means the record as read at the look through `read_before` (without the scope filter for a create or delete). When the batch loop ended with nothing left, the change-set stays `executing` and every item that ended `written` is looked at, first after `after_seconds` and then every `every_seconds`, in chunks of the batch size: an item whose checks all hold is `confirmed`; otherwise it stays pending with the first failing check's code, or `verify_read_failed` when a read of its chunk failed, was truncated or was short. At `timeout_seconds` after the last batch pending items become `unconfirmed` with that code, or `verify_timeout`; a cancel during verification makes them `unconfirmed` with `verify_cancelled`, and the change-set ends with the status its items give. An unconfirmed item stays `written`, can be rolled back and makes the change-set `completed_with_errors`. Verification only reads upstream; per item only a status and a code are kept, never a record or lookup value (SEC-3), and one audit event `changeset.verification` records how it ended and the counts (ADR 0073).
- **EXE-13** A plan step (CS-9) above step 1 starts only when the step before it is `completed` (no item failed and, with `verify_after`, none is unconfirmed; skipped items (drift, gone) do not stop a plan); otherwise the start is refused with `plan_blocked` and the step stays `prepared` or `approved`. When a step ends `completed`, its workflow starts the next step if that one is `approved`, through the same executor start the approver's start uses (start checks, limits, move to `executing`, wake), with the stored submission's identity, the role's limits from the worker's current configuration and actor `system`, before the finished step's rollback window opens; a next step that is only `prepared` is not started, even when it needs no approval. A refusal that changes nothing (a limit, `plan_blocked`, `not_approved`, `hash_mismatch`) leaves the next step `approved`, the limit refusal audited as today; the requester or the approver can start it later. A start whose change-set is past its expiry moves it to `expired`, as any start does. When the start cannot reach Temporal, the next step ends `failed` with `executor_unavailable`, exactly as an approver's start does under the same failure, and the plan stops there. Every refusal and that failure are logged by the worker (`plan step not started`, with the fixed code); the finished step settles as usual. A step that ends in any other status (`completed_with_errors`, `failed`, `cancelled`, `rejected`, `expired`, `rolled_back`) stops the plan: every later step stays blocked until it expires or is cancelled (ADR 0074).

### 5.9 Widgets and trusted pages

- **UI-1** Each view is one React component, receiving data and actions as props, built twice: as a single-file MCP Apps bundle whose entry uses `@modelcontextprotocol/ext-apps/react`, and as a route in `web` whose entry uses the REST API.
- **UI-2** Views: change-set preview, change-set detail, approval, execution progress and result, credential entry, audit search, and the staged-files upload page. A change-set whose call sends files shows a Files section above the raw arguments on the preview, approval and result views: name, type, size and full hash; on a trusted page also the image or text preview (invisible and bidi characters escaped) and a download link, and a removal note when the content was purged. A widget shows the metadata only and points to the page.
- **UI-3** Preview shows statistics, an item table with before and after, exclusion controls, export, and submit.
- **UI-4** Result shows counts, per-item errors, and a rollback action when the manifest allows it.
- **UI-5** Credential entry and audit search are available only as trusted pages, never as widgets (ADR 0042).
- **UI-6** Widgets call back only to the platform's own tools, through the host (`tools/call` over the MCP Apps bridge), make no direct network requests (empty `_meta.ui.csp`), and adopt the host client's theme from the standard MCP Apps CSS variables with their own fallbacks. The server cannot tell a widget-originated tool call from a model-originated one, so every call is authorized server-side on its own.
- **UI-7** Pages show only data the logged-in user is allowed to see under policy. A change-set's files, their content and previews are visible to exactly those who may see the change-set; a file not linked to it, an unknown one and a malformed ID answer the same 404.
- **UI-8** A trusted page shows a process run: its process, status, stop code, and each step with its operation, status, code and, for a write step, the change-set that holds it now. The page is served to the run's starter, to those who may view the audit log and, when a trigger started the run, to those one of whose roles lists its process (TRG-2); anyone else, an unknown ID and a malformed ID get the same 404. It shows no input and nothing a step read. A change-set that is a step of a run names the run, the step and its position on its page, in `get_changeset` and in `review_changeset`, so an approver sees that the change is one step of a sequence (APR-5); the link to the run's page is offered only to a viewer the page is served to. The page marks where each step stands (done, skipped, the step the run stands at, stopped, not reached) beside the words that say it, and counts the steps done. While the run is running the page reads it again on the schedule of the live views (every 3 seconds for a minute, then every 10 seconds, and not after 30 minutes, when it offers to check again); a read that fails keeps what the page shows. The page also says when the run last moved and, for the step a run waits at, what it waits for (PRC-14): until when a wait for a time lasts, and for a wait for a condition how often it is read and when the run gives up.
- **UI-9** Trusted pages list the reports a role of the viewer lists and show one report: a form generated from its input schema (text, a choice, a number, a checkbox; anything else as JSON) and the computed report. The report is computed with a POST under the CSRF check, so its input is never in an address (SEC-3, SEC-8), by the path of the report tool (RPT-5), and counts against the user's MCP endpoint limit. An unlisted, an unknown and a malformed report ID get the same 404; a refusal shows a code and no part of a report. Numbers that follow each other in a report are shown in one row, in the report's order. An average says over how many records it is and is shown as no number when it is over none. Under a table that has rows the page offers `Download CSV` (RPT-8): the file is of the input the report on the page was computed with, a refusal is said in words beside the table, and a file over a source that was cut is saved with a notice that it is not whole.
- **UI-10** Every trusted page carries the same frame: the product name, linked to `/app`; links to the approval queue, the reports and the credential page, to the list of process runs (UI-11) only for a session that may view the log or one of whose roles lists a process, and to the audit page only for a session that may view the log; and the name of the signed-in user (the user name, or the subject when the session has none). The frame decides nothing: the api authorizes every page and every call regardless (SEC-1). Without a session the frame names nobody and the page below it starts the login. The approval queue shows when a change-set expires as a date and time a person reads, with the exact time on the element.
- **UI-11** A trusted page, `/app/processes`, lists process runs and the processes the viewer can start. A viewer sees the runs the viewer started and, of the runs a trigger started, those of a process one of the viewer's roles lists (TRG-2); a viewer who may view the audit log sees every run, each with its starter. The list is newest first by start, in pages of 50 (at most 100) continued by an opaque cursor, and can be narrowed by status and by process. A row carries the process, the status and stop code, when the run started and last moved, the trigger and whether the run is the viewer's; never an input or anything a step read (SEC-3). A malformed status, process, cursor or limit and an unknown query parameter are a 400. The second list names each process a role of the viewer lists and may start (PRC-3) with its title, description, input schema and triggers. The page is read-only: it starts and cancels nothing. The page of a run is refused exactly as before (UI-8); the list changes who can find a run, not who may open one.

### 5.10 Audit

- **AUD-1** Record: authentication events, tool-list requests, policy decisions, tool calls, change-set transitions, approvals, per-batch execution results, configuration loads, credential changes.
- **AUD-2** Each event carries actor, client identifier, correlation ID, and the change-set ID when applicable.
- **AUD-3** The audit table is append-only. Each row stores the hash of the previous row. Rows are chained in insertion order by a single sealer shortly after they are written; verification reports the unsealed tail (ADR 0042).
- **AUD-4** Redact credentials and fields marked sensitive in manifests before writing.
- **AUD-5** Provide a verification command that checks the hash chain.
- **AUD-6** Provide filtered search on the audit page and JSON Lines export.
- **AUD-7** Apply a configurable retention period, implemented as archive-then-delete with a chain anchor.

### 5.11 Configuration

- **CFG-1** Load roles, connections, operations, presets, limits and notification targets from a directory of YAML files.
- **CFG-2** Validate on load with precise file, path and reason for each error. Invalid configuration is rejected as a whole and the previous one stays active. A valid configuration may carry warnings, located like errors: they do not stop the load, `validate` prints them and fails on them only when asked (`--strict`), and each load records their number. Among them, for a tool an enabled operation is served as: no title that can be read (`operation_without_title`, MCP-12) and a name over 64 characters (`tool_name_too_long`, MCP-13); and for the description of an enabled operation, a process or a report, a phrase of SEC-6 (`description_reads_as_instruction`).
- **CFG-3** Provide a CLI: `validate`, `diff` against the active configuration, `apply`, `test-connection`, `explain` for a user and operation.
- **CFG-4** Record each applied configuration with its content hash in audit.
- **CFG-5** Secrets never appear in configuration files; files reference credentials by name.

### 5.12 Notifications

- **NTF-1** Send approval requests, execution results and the results of process runs to configured channels: email and Slack-compatible webhook. A run that ends `completed`, `stopped` or `cancelled` tells the `results` channels of those roles of its starter that list the process, under the configuration active when it ends, each channel once. A start by the process tool that was refused tells nobody, because the caller holds the answer; a run of a trigger whose workflow could not be started is told like any other stopped run. The notification is queued in the transaction that ends the run, so a run is told of exactly once, and it carries the process title, the outcome, the stop code and the step the run stopped at, and a link to the run's page (NTF-2). A scheduled firing that became no run (TRG-3) because the trigger's previous run is still running (`previous_run_running`), its service account may not start the process (`policy_denied`) or the process does not accept its input (`invalid_input`) tells the `results` channels of the account's role, when the role lists the process: one notice per trigger, reason, UTC day and channel, with the process title, the trigger, the reason and a link to `/app/processes`, never the input. A firing of a trigger the configuration no longer has (`unknown_trigger`), and one whose account's role no longer lists the process, tell nobody. The notice is queued after the audit row of the firing; a failure to queue is logged and changes neither the firing nor its audit row. A notification about a change-set that is a step of a run names the process and the step's position.
- **NTF-2** Notifications contain a summary and a link, never item data.
- **NTF-3** Channel delivery failures are retried and do not block the workflow.

### 5.13 Processes

A process is a declared, ordered list of steps, each a call of one operation, prepared when it is reached. Every write step is an ordinary change-set with its own hash, approval, workflow, audit and rollback (ADR 0080). A process holds no state of the business system: it reads through operations and writes through change-sets.

- **PRC-1** The configuration may declare processes under `processes`: an ID, a title, an input schema and 1 to 20 steps, each with an ID, the operation it calls, arguments, requirements and `submit` (`manual` or `auto`). The loader refuses a process that calls an operation that is not defined or is disabled, a duplicate process or step ID, a process whose ID is the tool name of an operation or of a built-in tool, and an input schema that is not an object schema.
- **PRC-2** A step's arguments are literals and references from a closed set: a process input; the list of one field over the items of an earlier list read; one field of an earlier single-record read; the number of items of an earlier list read; the target IDs an earlier write step wrote. A requirement uses the predicates `present`, `absent`, `equals` and `in` over references and literals; `in` asks whether a value is one of a list of literals (`values`) or one of a field over the items of an earlier list read (`of`). A list is not a value: `equals` and `in` over a list reference never hold, and the loader warns about one. There are no expressions. The loader refuses a reference to a step that is not before the referring one, a reference of the wrong kind for the step it names (the items or count of a write, the targets of a read, one value of a read that declares paging), a field outside the operation's closed field list or outside the fields the read step names, an input the process does not declare, and an argument taken from an input that is not required. It refuses an argument the operation does not have, a missing required argument and, when no argument is a reference, arguments its input schema refuses. Resolution fails closed: an argument is never left out, a step whose list is empty is skipped together with every later step that takes a list from it, and no requirement over a skipped step holds.
- **PRC-3** A role lists the processes it may start (`processes`). A caller may start a process when one of the caller's roles lists it and grants every operation its steps call. `mandate config explain --process` answers this for a set of groups or a service account.
- **PRC-4** A process a role of the caller lists is a tool named by its ID; a caller none of whose roles lists it gets the answer of an unknown tool. Starting it validates the input against the process's input schema, then writes one policy decision with the rule `role:<role>/process:<id>`; a role that lists the process without granting every operation its steps call is denied before a run exists. The start is not counted against `calls_per_minute`. Each step is authorized as the run's starter when it is reached, under the configuration that is current then, by the same path as a tool call (ADR 0079): argument validation, the policy decision with its audit row, and `calls_per_minute`. A denial stops the run; a `calls_per_minute` refusal delays the step and does not stop the run. The steps a run takes are those of the definition stored when it started; a run goes on only while a role of its starter still lists the process, and stops `policy_denied` at its next look otherwise.
- **PRC-5** A read operation may declare how it pages (`paging`): `none` when the upstream answers the whole list at once, its page and page-size arguments, or its cursor and page-size arguments (ADR 0099). The loader refuses a step that takes the items or the count of a read whose operation declares none of them, so a process never acts on part of a list as if it were all of it. A read step of a run is walked by that declaration. By page number the walk ends at an empty page; a page shorter than the declared size does not end it, because an upstream may cap its pages below it. By cursor the first page is asked for without a cursor and each next one with the cursor the page before it answered, and the walk ends at the page that answers none; a short or empty page that answers one does not end it. By page number, a page that equals the one before it, and whose records differ from one another, stops the run `read_failed` with the code `paging_ignored`: the upstream ignored the page argument, and the list would hold each record many times. A page whose records are alike (a read that asks for no field that tells them apart) proves nothing and is read on. A walk by cursor stops the same way when a page answers a cursor that was already sent in this walk, or when five empty pages in a row each answer a next cursor; equal pages under different cursors are read on. A run keeps at most 5000 records of a read step, reduced to the fields later steps refer to; more records, an answer that was cut short (also one that names a next cursor, because the records cut off are not behind it), a walk by cursor that ends below the largest total the upstream named, or a read whose operation no longer declares its paging while a later step takes its items or their count, stop the run instead of being used in part. A step whose list argument is empty is skipped without a call.
- **PRC-6** A write step is an ordinary change-set requested by the run's starter: prepared by its own workflow, with its own hash, approval, execution, audit and rollback. It records the run and the step it belongs to; a change-set derived from it by an exclusion takes its place in the run, and the source is cancelled (CS-5). With `submit: manual` the run waits for the starter to submit or confirm it. With `submit: auto` the run submits it as the starter when approval is required for it, after evaluating policy again; when no approval is required it stays prepared for the starter to confirm, so nothing executes that no person confirmed or approved. A change-set an approver returned is the starter's to submit again; the run does not submit it a second time. A step repeated after a failure creates no second change-set.
- **PRC-7** A run has one Temporal workflow with the run ID as workflow ID. It owns no change-set workflow: it is told that a change-set of the run changed by a signal without data, and looks again by itself every 15 minutes, so a lost signal delays a run and never strands it. A run is `running`, then `completed`, `cancelled` or `stopped` with one code: `step_not_completed` (its change-set was rejected, cancelled, expired or failed), `policy_denied`, `invalid_arguments`, `requirement_failed`, `read_truncated`, `read_failed`, `operation_missing`, `preparation_failed`, `expired`, `wait_timeout` (PRC-12) or `unconfirmed_write` (TRG-2). A stopped run prepares no later step. The starter may look at a run (`get_process_run`) and request its cancellation (`cancel_process_run`), and so may, for a run a trigger started, a caller one of whose roles lists the process (TRG-2); a cancelled run stops before its next step and leaves a change-set it already prepared to its requester, to cancel. One that has not started writing is not executed (PRC-8); one that is already writing goes on, and its requester stops it by cancelling the change-set (EXE-7). Any other caller, an unknown ID and a malformed ID get the same "not found". The answer of a start and of `get_process_run` names the address of the run's page (`pageUrl`), built from the configured public URL, so a run that stopped before any write step can still be found. A run without progress for `process_runs.expire_after_hours` stops as `expired`: at the run's own next look, and by a sweep of the worker every 15 minutes, which also covers a run whose workflow never started or is gone.
- **PRC-8** Rollback stays per change-set (EXE-8). A step of a run may be rolled back only when no later step of the run is executing or holds writes that were not rolled back; otherwise the request is refused with `process_order`. In the other direction, a step of a run starts executing only while every earlier write step of the run is `completed` (refused with `process_blocked` otherwise, and checked again by the worker before the first write), and no step is prepared after an earlier write step was rolled back: the run stops `step_not_completed`. A step of a run starts executing only while the run is `running` and nobody asked to cancel it; otherwise the start is refused with `process_ended`, and so are its submission for approval and an exclusion from it: neither could lead to an execution. The change-set then keeps its status: it can be cancelled, or it expires, and an approval that was requested before is still recorded. Its page and `get_changeset` say that it will not be executed and why. The worker asks the same again before the first write (PRC-15); a change-set that is `executing` by then ends `failed` with the error code `process_ended`, nothing written, or with the code of the stop when the run was stopped at that same step with `requirement_failed`, `policy_denied`, `read_truncated` or `operation_missing` (reported as `policy_denied`). Once it writes, the end of the run does not stop it. A change-set of a run cannot be put in a plan (CS-9), and its membership of the run does not change after it left `prepared`.
- **PRC-9** The start, every step change and the end of a run are audited (`process.started`, `process.step`, `process.ended`) with the starter as actor and the correlation ID of the start, which the policy decisions and the change-sets of its steps share. These rows carry the process ID, the run ID, step IDs, statuses, codes and counts; never an input, an argument or anything a step read (SEC-3).
- **PRC-10** A run keeps its input and what its read steps returned only while it runs. When a run ends (`completed`, `cancelled` or `stopped`), its input and the stored results of its steps are cleared in the same transaction as the end; the run, the status and code of each step, and the change-sets remain. A run is not deleted: its change-sets refer to it, and they have no retention period.
- **PRC-11** A step may be a wait: `wait: { seconds }` (1 second to 30 days). The run stays at the step until that time has passed since it reached the step, then goes on. A wait survives a restart of every process, calls no operation and needs no grant. A run that waits is not idle: a wait longer than `process_runs.expire_after_hours` does not expire it. A cancel of a run that waits at a wait step ends it at once.
- **PRC-12** A step may wait for a condition: `wait_until: { call, args, require, every_seconds, timeout_seconds }`. `call` names a read of one record (an operation that declares no `paging` of any form); `require` is a list of predicates over that record (`{ record: <field> }`) and the references of PRC-2. The run reads every `every_seconds` (60 to 86 400, default 300), each time as the starter through the full authorization of PRC-4, and goes on when every predicate holds; later steps may refer to the record as to any single-record read. When `timeout_seconds` (60 seconds to 30 days) pass first, the run stops with `wait_timeout`. A read that is denied or fails stops the run as it does for any step.
- **PRC-13** The built-in tool `list_process_runs` lists the runs the caller may look at with `get_process_run` (PRC-7): the caller's own and, of the runs a trigger started, those of a process one of the caller's roles lists. It never lists every run, whatever the caller may view on the pages. It takes `status`, `limit` (1 to 50, default 20) and `cursor`, answers newest first with `run_id`, `process`, `title`, `status`, `stop_code`, `started_at`, `progressed_at`, `trigger`, `mine` and `pageUrl` for each, and `next_cursor` while there is more. It is listed to a caller one of whose roles lists a process, and is an unknown tool to anyone else. An operation, process or report that already has the name keeps it, with a loader warning, and the built-in tool is then not offered (NFR-18). The page (UI-11) and the tool read through one query and one rule of visibility.
- **PRC-14** A run records when it last moved, and `get_process_run` and the run's page answer it (`progressed_at`). For the step a run waits at they answer what it waits for: a wait for a time (PRC-11) with the time it ends (`until`); a wait for a condition (PRC-12) with the time the run gives up (`until`) and the pause between two reads (`every_seconds`). A step that does not wait carries neither.
- **PRC-15** A write step of a run writes only if its requirements hold immediately before its first write. They are evaluated when the step is prepared and again by the worker's guard when the change-set starts executing, before the first batch and after the checks that need no upstream call. Once a batch of the change-set was claimed they are not evaluated again, also when its workflow is reset or started afresh: its own writes may have changed what they ask about. For the second evaluation the earlier reads and `wait_until` steps that the step's own `require` refers to are read again: with the arguments they were first read with (from the run's input and the stored results), by the walk, by page number or by cursor, and the limits of PRC-5, and as the run's starter through the full authorization of PRC-4, so each is audited and counts against `calls_per_minute`. An earlier read no requirement of the step names is not repeated, and what an earlier write wrote is taken from the record. The stored results are not replaced. A requirement that fails, a read that is denied and a read that is cut short or exceeds the limit end the change-set `failed` with the error code `requirement_failed`, `policy_denied` or `read_truncated`, nothing written, and stop the run with the same code (`operation_missing` when the read's operation is gone, which the change-set reports as `policy_denied`); a read whose arguments no longer resolve or are no longer valid for its operation counts as denied, and a list read whose operation no longer declares its paging as cut short; for a failed requirement the step carries its code. A read that fails upstream or is refused by `calls_per_minute` is retried with the activity, five attempts in all, one refused by `calls_per_minute` not before the next minute; after that the change-set ends `failed` with `executor_error` and the run stops `step_not_completed` at its next look. A change-set outside a run has no such guards.

### 5.14 Triggers

A trigger starts a process without a person calling a tool. It starts nothing a caller could not have started: the run is created by the same code, under the same checks, as a service account the configuration declares (ADR 0081).

- **TRG-1** A process may declare up to 10 triggers under `triggers`: an ID unique across the configuration, a schedule (`cron` of five numeric fields: minute, hour, day of month, month, day of week; and a canonical IANA `timezone` name, default `UTC`), the service account the run starts as (`as`, the `client_id` of an entry of `service_accounts`) and an input of literals. The loader refuses a trigger whose service account is not declared, whose account's role does not list the process or does not grant every operation its steps call, whose input does not match the process's input schema, whose cron or time zone is not valid, and a process with triggers that has a write step that is not `submit: auto`. A process a package holds takes its triggers from the `presets` entry of the package (EXT-7); the same checks apply.
- **TRG-2** A run a trigger started records the trigger. Its starter is the service account, so every step is authorized, limited and audited as that account, and a write step is a change-set of that account, submitted for the approval its role's rule asks for; a service account never approves. A write step that needs no approval, or whose approval nobody can give, stops the run with `unconfirmed_write`, because nobody is there to confirm it; the run writes nothing, and its change-set, which stays `prepared`, can no longer be started (PRC-8). Such a run, its page and its cancellation are open to callers one of whose roles lists the process under the active configuration, besides those who may view the audit log; a run a person started stays that person's.
- **TRG-3** Each trigger of the active configuration has one Temporal schedule, kept in step with the configuration by the worker within a minute of a change; a trigger that is removed loses its schedule. The schedule carries the trigger ID only: the process, the account and the input are read from the active configuration at each firing. A trigger has at most one running run: a firing while a run of the same trigger is still running is skipped, and a firing missed while the system was down is not made up. Each firing writes one audit row: `trigger.fired` with the run ID, `trigger.skipped`, or `trigger.refused` with a reason (`unknown_trigger`, `policy_denied`, `invalid_input`, `executor_unavailable`). A firing that is tried again after a failure knows the run it created itself and is `fired`, not skipped; its row may then be there twice, with the same run ID. A firing that starts a run first writes the policy decision of PRC-4. A `trigger.skipped` row, and a `trigger.refused` row with the reason `policy_denied` or `invalid_input`, carries `notified`: the number of channels such a firing is told to (NTF-1). It is not the number of notices queued: every firing of a day carries the same number, although only the first of them queues a notice, and `notification.sent` is the record of a delivery. None of these rows carries the input (SEC-3).

### 5.15 Reports

A report is a declared, read-only view computed on request from read operations its viewer is granted. It shows nothing the viewer could not read by calling those operations, and nothing it reads is stored (ADR 0082).

- **RPT-1** The configuration may declare reports under `reports`: an ID that is not the name of an operation, a process or a built-in tool, a title, an input schema, 1 to 5 sources and 1 to 12 blocks. A source names an enabled read operation, arguments of literals and `{ input: <name> }` (a required property of the input schema) and `max_records` (1 to 5000, default 5000), or it reads the installation's own record (RPT-7). A block is a `stat` (`count: true`, `sum: <field>` or `avg: <field>`), `bars` (`count_by: <field>`) or a `table` (`columns`, at most 20) over one source, with an optional `where` of at most 20 predicates (`present`, `absent`, `equals`, `in`) over `{ record: <field> }` and `{ input: <name> }`. The loader refuses a report that names an unknown, disabled or non-read operation, an operation bound to a tool of an upstream MCP server (it answers no records), an argument the operation does not have or lacks, a reference other than an input, an unknown source, and a field a block uses that the source does not ask for when it names its fields as a literal list. There is no expression language and no custom component.
- **RPT-2** A role lists the reports it may see (`reports`). A caller may see a report when one of their roles lists it and grants every operation its sources read; the decision is audited with the rule `role:<role>/report:<id>`. A report no role of the caller lists is not listed to them and is answered as an unknown tool or page.
- **RPT-3** A report is computed from what its sources read and from nothing else. `where` filters first. A `stat` is the number of records, or the sum or the average of a numeric field (records whose field is not a number are left out and counted as `skipped`; an average says over how many records it is, `counted`, and over none it is shown as no number); `bars` count records per value, once per value of a list, largest first, at most 50 with the rest summed as `other` (over a day or a week of the installation's own record they are in the order of time, the latest 50, RPT-7); a `table` shows at most 500 rows and says how many there are. Every label and cell is text: control and format characters are removed, text is cut to 100 characters, a mapping is shown as `(object)` (SEC-5). The same records give the same report. Nothing a report reads is stored.
- **RPT-4** A report never presents part of a list as all of it. A source over an operation that declares paging is walked as PRC-5 says, by page number until an empty page or by cursor until a page without a next cursor, or until `max_records`; one that declares `paging: none` is one call; one that declares no paging is one call and always incomplete. No source is read for more than 100 pages in one view. A source that reached a limit, whose answer the upstream cut, or whose upstream named a total above what was read, keeps the first records and marks every block over it, and the report, `complete: false`, and gives each such block `read`, the number of records it is over. By page number a page equal to the page before it, and by cursor a cursor already sent in the walk or five empty pages in a row that each answer a next cursor fail the report (`read_failed`, `paging_ignored`): a record is never counted twice. The text, the widget and the page say so.
- **RPT-5** A report runs as its viewer. Each source is a call of its operation through the authorization of a tool call with the viewer's identity and the real arguments: grant, scope, denied fields and `calls_per_minute`, one audited decision each, all before anything is read. A source that is denied, whose arguments are invalid or whose read fails answers the whole report with a code (`policy_denied`, `invalid_arguments`, `read_failed`, `rate_limited`, `unavailable`) and no part of it. A caller may view `rate_limits.reports_user_per_minute` reports a minute (default 30), by the tool and the page together; the next is answered `rate_limited` before any decision or read, and a limit that cannot be counted refuses the view (SEC-10). A view that lacks an input which an `equals` or `in` condition of a `where` compares with is refused `invalid_arguments` before any decision or read; `present` and `absent` over an input are answered without it. A failure nobody foresaw (the reader, the authorization or the computation throws) is answered `unavailable`. Every view writes one `report.viewed` audit row: a computed report with the number of sources and whether it was complete, a refused or failed one with outcome `error`, its code, the source where one is to blame and, for an unforeseen failure, the class of the error. The one exception is a view over the viewer's own report limit, which writes none. No audit row holds the input or anything read (SEC-3).
- **RPT-6** A report a caller may see is a tool named by its ID, unless it reads the installation's own record (RPT-7), announced read-only, whose answer is the report as text and as structured content with the link to its page, and which links the `report` widget when its bundle is present (MCP-5, MCP-6). The widget and the page render the same view from the same answer.
- **RPT-7** A source may read the installation's own record instead of an operation: `records: changesets` or `records: approvals`, with `window: { from, to }` and `max_records` (1 to 50 000, default 50 000). A source has `call` or `records`, never both. `from` and `to` are each a date (`2026-12-01`, midnight UTC) or an instant with its zone, as a literal or as `{ input: <name> }` of a required property of the input schema; `from` is inclusive and `to` exclusive, and a window is at most 366 days. The loader refuses a literal bound that is no date and a literal window that is empty, inverted or longer; a view whose inputs give such a window is refused `invalid_arguments` before any decision or read. The fields of a record are a closed list. Of a change-set: `id`, `operation`, `connection`, `requester`, `client_id`, `action`, `status`, `error_code`, `items`, `items_written`, `items_failed`, `process`, `created_at`, `created_day`, `created_week`, `submitted_at`, `decided_at`, `approval_seconds`, `execution_started_at`, `rolled_back`. Of an approval decision: `changeset_id`, `operation`, `round`, `step`, `role`, `approver`, `decision`, `channel`, `items`, `ts`, `day`, `week`. `items`, `items_written` and `items_failed` are the change-set's counts, `process` the process when the change-set is a step of a run, `created_day` and `created_week` the day in UTC and the ISO week (`2026-W53`), `rolled_back` whether its status is `rolled_back`. `submitted_at`, `decided_at` and `approval_seconds` follow the last approval round of the change-set: `decided_at` is the time of the decision that ended the round (a rejection, a return, or the approval of its last step) and `approval_seconds` the time from the submission to it; both are absent while the round is open, after it ran out undecided, and when the decisions of the round are older than the submission (a change-set returned and then started without approval, POL-6). A bound that names a day or an hour that does not exist is no date. A decision's `approver` is the subject, `items` the number of items decided on, `day` and `week` those of `ts`. None is an argument, an item value, a comment, a display name or a file name, and the loader refuses a block that names any other field. Such a source is read from the installation's database, the first `max_records` records of the window by time, and is cut as RPT-4 says. It is no operation call: it writes no decision and spends no `calls_per_minute`. A report with such a source is computed only for a viewer one of whose roles has `view_audit`, the rule of the audit log (AUD-6): anyone else is refused `policy_denied` (`audit_view_required`) before anything is decided or read, and the loader warns about a role that lists such a report without `view_audit`. A record that cannot be read answers `unavailable`. Such a report is a page only: it is not offered as a tool and has no widget, for a viewer of the audit log either, because who did what does not enter a model's context (UI-5). On the page it is listed, described and computed for a viewer of the audit log; for anyone else, and as a tool for everyone, it answers as a report that is not declared.
- **RPT-8** A table of a report can be downloaded as a CSV file on its page: `POST /api/v1/reports/:id/export` with the session, `Origin` and the CSRF token, and a body of `input` and `block`, the position of the table among the report's blocks from 0. The report is computed by the path of a view (RPT-5, RPT-7): the same visibility, input check, limits, view decision and authorization of every source, so a file holds nothing a view would not show. The file has every record the table matches, not the 500 rows a view shows, each cell the text a view shows: UTF-8 with a byte order mark, a header line of the columns, every cell quoted and guarded against formulas (SEC-5), CRLF. The header `Mandate-Report-Complete` is `false` and the last line of the file says how many records were read when the table's source was cut (RPT-4). A block that is not a table is `400 invalid_block`, refused like a body that cannot be read, before the report runs and without an audit row; any other refusal or failure is the answer a view gets, a code and no part of a file, and nothing is sent before the report is computed. A download is audited as `report.exported`, with the report, the block and the number of rows, or with the code of its failure, in place of `report.viewed`; no row holds the input or anything read (SEC-3). Nothing is stored. A widget offers no download: it has no network (UI-6).

### 5.16 Extension packages

A package extends an installation with operations, processes and reports. The installation decides what it trusts: it pins the content it reviewed, binds what the package calls to its own connections, and grants what the package holds through its own roles (ADR 0083).

- **EXT-1** The connector SDK range a package declares (`mandate.sdk`) is checked before anything else in its manifest. A package written for an SDK this platform does not provide is refused with `preset_sdk_incompatible`, also when its manifest holds keys this platform does not know.
- **EXT-2** A `presets` entry may pin the content of its package: `integrity: sha256-<base64>`, the hash of `package.json` and of every file under the entries of the package's `files` list (without `files`: every file except `node_modules` and directories whose name starts with a dot), taken over the sorted paths, each with its length and bytes. The hash is taken before anything else of the package is read. A pinned package is refused with `preset_integrity_mismatch` when its installed content gives another hash; when its content cannot be hashed (a symbolic link, a path that leads through one, a pattern in `files`, a path outside the package, more than 5000 files, more than 64 MiB); when the hash leaves out a file the platform loads from it (the preset file, the spec, a file of processes or reports, any file in the directory of its code); and when it holds code and a `node_modules` directory, which the hash never covers. Nothing of a refused package is run. The configuration does not load, and a refused `config apply` leaves the active revision unchanged; the api and the worker check the pin again whenever they load a revision. `presets_require_integrity: true` refuses every entry without `integrity` with `preset_integrity_required`, and such a package is not read.
- **EXT-3** What an installation is about to trust is visible before it is trusted, and looking does not run it. `mandate preset inspect <package>` prints the package, its version and SDK range, its content hash or why it cannot be pinned, whether it holds code, and the processes, reports and slots it carries, without a configuration and without importing the package's code. `mandate validate` prints for each preset its version, whether it holds code and whether it is pinned, and the configuration diff shows a change of `integrity`, of the installed version, and of whether a preset is pinned or holds code.
- **EXT-4** A package may carry processes and reports (`mandate.processes`, `mandate.reports`): files in the format of the configuration's `processes` and `reports`, at most 50 each, in which a call names its operation through a slot (`call: { slot, operation }`) and a process has no trigger: when it runs is the installation's decision (EXT-7). The `presets` entry binds every slot to a connection (`bind`); the call becomes the operation that connection's preset gives the name, with the connection's operation prefix, and an operation the connection does not offer is refused. `id_prefix` is put before the IDs the package contributes. A package may hold processes and reports only; it has no operations and no connection may bind it. Packaged processes and reports are checked like the configuration's own, and a package grants nothing: they can be used only by a role that lists them and holds the grants their calls need (PRC-2, RPT-2).
- **EXT-5** A preset package can be written, tested and accepted outside this repository with two installed packages: `@mandate/connector-sdk` and `@mandate/extension-kit`. The kit loads a package the way the server loads it, runs its contract tests against recordings through the adapter the server uses, writes a new package from a template (`mandate-kit init`; `--content` for a package of processes and reports, EXT-4) and accepts a package or names what refuses it (`mandate-kit check`). A package of processes and reports has no operations of its own, so the check binds each of its slots to a preset the author names (`--with <slot>=<preset dir>`) and runs the configuration loader an installation runs: an operation the preset lacks, a risk that does not fit the step, an argument its schema refuses and a list taken from a read without declared paging are refused there. Without a binding the check says what it did not look at. No type of an internal platform package appears in the kit's interface, which is versioned like the SDK's (NFR-18), and the kit depends on no platform package but the SDK. CI proves this in a directory outside the repository.
- **EXT-6** `@mandate/connector-sdk` and `@mandate/extension-kit` are the only packages of the platform that may be published. Publication is a manually started workflow that builds, runs the proof of EXT-5 and publishes only when explicitly asked, from `main`, in a job of its own behind a deployment environment; without that it is a dry run. The job that runs third-party install scripts holds no publishing identity.
- **EXT-7** The `presets` entry of a package may declare up to 10 `triggers` for the processes the package holds: each is a trigger of TRG-1 plus `process`, the ID the process has in this installation (after `id_prefix`). The loader refuses a trigger that names a process the package does not hold, and applies every check of TRG-1 as if the trigger stood on the process: the service account, its role, the input, the schedule, `submit: auto` on every write step, and an ID unique across processes and entries. A firing, its schedule and its audit rows do not differ from those of a process's own trigger (TRG-2, TRG-3). A package still carries no trigger; the refusal names this place.

## 6. Security and non-functional requirements

### 6.1 Security

- **SEC-1** Authorization is enforced server-side on every tool call and every page request. Nothing relies on the client hiding a control.
- **SEC-2** Upstream credentials are encrypted at rest with envelope encryption and support key rotation. They are decrypted only inside adapter calls.
- **SEC-3** Credentials, tokens and fields marked sensitive never appear in logs, audit, tool results, workflow history or notifications.
- **SEC-4** Temporal payloads use a data converter with encryption (the `_tracer-data` header carries only W3C trace context and is not encoded; ADR 0047).
- **SEC-5** Content returned from upstream systems is treated as data. It is never interpreted as instructions, and widgets render it escaped.
- **SEC-6** Tool descriptions from upstream MCP servers are not passed to clients unreviewed. Operations use descriptions from configuration or presets. A description says what the tool does and does not address the model; the built-in ones keep to this, and the load warns about a configured one (operation, process or report) that contains, as whole words in any case, one of: `ignore`, `you must`, `always call`, `before any other tool`, `do not tell` (`description_reads_as_instruction`, CFG-2).
- **SEC-7** Each upstream credential is expected to carry least privilege in the upstream system. The connection test reports the scopes it can detect.
- **SEC-8** Approval, rollback and credential actions require a fresh authenticated session and are protected against CSRF. The only exception is an approval made in a widget under APR-8, which is authenticated by the approver's access token on the MCP endpoint. A rollback is therefore confirmed on the trusted page; the `rollback_changeset` tool links to it (ADR 0042).
- **SEC-9** A change-set executes only when its stored hash matches the hash recorded on the approval.
- **SEC-10** Rate limits apply per user and per service account at the MCP endpoint.
- **SEC-11** The repository ships a security policy, dependency scanning in CI, and automated tests for every denial path in section 5.3 and for every refusal of sections 5.13 to 5.16: every stop code of a process run, every reason a process start or a report view is denied for, every refusal of a trigger firing, every code a report view fails with, a rollback refused by the order of a run, and the refusals of a package (its SDK range and its pin). One catalogue names the test of each, and a code without an entry fails the build. Every tool result with `isError: true` carries a fixed code in `structuredContent.code`, and its text ends with one of five sentences: "Call it again with other arguments.", "Prepare the change-set again.", "Wait N seconds and call it again.", "Ask whoever administers this installation.", "Give the correlation ID … to the operator." The sentence adds no identifier but the correlation ID, and a policy denial names nothing more than its reason and rule. "Prepare the change-set again." is said only of a change-set that can no longer be used, whose execution never started and which is a step of no process run and no plan; where none of the five fits, the sentence is "Call it again with other arguments." A refusal that is a JSON-RPC error stays one: an unknown tool and one the caller may not use both carry `error.data.code` `unknown_tool` (MCP-2), and `tools/list` without an audit log carries `audit_unavailable` (ADR 0096).

### 6.2 Reliability

- **NFR-1** A restart of `api`, `worker`, PostgreSQL or Temporal at any point does not lose, duplicate or corrupt a change-set execution.
- **NFR-2** All upstream writes are safe to retry.
- **NFR-3** `api` is stateless and can run as multiple instances behind a load balancer.
- **NFR-4** `worker` can run as multiple instances on the same task queue.
- **NFR-5** Database schema changes ship as forward migrations that run on start.

### 6.3 Performance

- **NFR-6** Policy evaluation and tool-list construction add no upstream calls and complete from in-memory configuration.
- **NFR-7** Preparation and execution of large change-sets stream items in pages; no step loads a whole change-set into memory.
- **NFR-8** Item tables in widgets and pages are paginated server-side.

### 6.4 Operability

- **NFR-9** A standard installation starts from released images with one Docker Compose command and requires no Kubernetes and no proprietary cloud service.
- **NFR-10** Health and readiness endpoints exist for `api` and `worker`.
- **NFR-11** Traces propagate one correlation ID from the MCP call through workflow, activities and upstream calls.
- **NFR-12** Metrics cover tool calls, policy denials, change-set counts by status, batch latency, upstream error rates.
- **NFR-13** Backup and restore of PostgreSQL is documented, including the Temporal database.
- **NFR-20** Each release publishes the `api` and `worker` images for `linux/amd64` and `linux/arm64`, built by a workflow from the release's tag, with build provenance, an SBOM and a signed attestation. Nothing is published unless the tag, the product version, the version the image answers and its version label, the default image tags of the Compose file and the top released heading of the changelog agree. The Compose file of a release names the images of that release and can still build them from the checkout. The job that may publish runs no script of the repository (ADR 0097).
- **NFR-21** An installation started with `MANDATE_DEMO=1` says that it is a demo: `api` answers `demo: true` in the readiness answer, logs one warning at start, and every trusted page with a session shows a line that it is a demo installation with development secrets, not for real data. The flag changes what is said and nothing else: no policy, approval, route or configuration loading reads it, and the readiness status is the same. It is off unless set, and neither the main Compose file nor `.env.example` names it. One command with a second Compose file, `compose.demo.yaml`, starts such an installation under a project name of its own: the stack, a Gitea with seeded data, and a configuration in which one person asks (`alice`) and another approves (`dave`). Its one-shot seed can be run again; it prints once, labelled, as its last line, a token of the narrowest scope the preset needs, and prints no other secret. The seed holds no credential of Mandate and does not enter the token: a person does, on the credential page (ADR 0098).
- **NFR-22** `api` and `worker` report that they run on a development secret the repository ships: one warning at start that names the variables, and `development_secrets: true` in the readiness answer. Neither carries a value, and neither changes the readiness status or what is allowed. Every shipped default of `DATABASE_URL`, `MANDATE_MASTER_KEYS`, `MANDATE_TEMPORAL_KEYS` and `OIDC_WEB_CLIENT_SECRET` carries the marker `dev-only-`, by which it is recognised.

### 6.5 Quality

- **NFR-14** `packages/core` is covered by unit tests without infrastructure.
- **NFR-15** Integration tests run against real PostgreSQL and a Temporal test server.
- **NFR-16** An MCP conformance suite runs against the endpoint in CI.
- **NFR-17** Each preset ships contract tests that run against a recorded or sandbox upstream.
- **NFR-18** Public interfaces of `connector-sdk` and the configuration schema are versioned; breaking changes require a major version.
- **NFR-19** The repository ships an extension kit for AI coding agents: binding preset standards (`docs/conventions/presets.md`), agent skills for writing and reviewing a preset, and a check command that accepts a preset only when its package and input schemas meet the mechanical standards, no file outside the package changed except the lockfile, its type-check, lint and contract test pass and `mandate validate` accepts a configuration that binds it. The kit changes no behaviour of the server (ADR 0077).

## 7. Implementation sequence

Work proceeds in eleven phases, numbered 0 to 10. Each phase ends in a runnable system and has acceptance criteria that must pass before the next phase starts.

### Phase 0. Technical spikes

Resolve the five unknowns that shape the architecture. Output is a short written finding per spike and throwaway code.

1. MCP SDK: stateless Streamable HTTP, a different tool list per authenticated user, a Tasks-based long-running call.
2. Authorization: an MCP client completes the OAuth flow against Keycloak and reaches a protected endpoint. Repeat with Claude Desktop and ChatGPT.
3. MCP Apps: one widget renders in Claude Desktop and ChatGPT, calls a tool back, and falls back to a URL elsewhere.
4. Temporal: a workflow waits for a signal, runs three activities, and survives a code change deployed while it waits.
5. Magento 2 REST: schema import size, the bulk endpoints for product updates, and an idempotency approach for writes.

Acceptance: each spike has a pass or fail result and a chosen approach. A failed spike changes the affected section of this document before Phase 1.

### Phase 1. Skeleton

- Monorepo with all packages from section 3, lint, type-check, test runner, CI.
- Docker Compose with `api`, `worker`, PostgreSQL, Temporal, Keycloak.
- `api` serves a stateless MCP endpoint with one hard-coded tool (MCP-1, NFR-3); `worker` runs one trivial workflow.
- Database migrations that run on start (NFR-5) and the base schema for audit.

Acceptance: a fresh clone starts with one command; an MCP client calls the tool; the call appears in audit; CI is green (the CI script passes when run locally; a hosted run is confirmed after the first push).

### Phase 2. Identity, configuration and policy

- Token validation, protected resource metadata and default client registration in the bundled realm (AUTH-1, AUTH-2, AUTH-3, AUTH-7, AUTH-8).
- Configuration loader, schemas and CLI `validate` (CFG-1, CFG-2, CFG-5).
- `PolicyEngine` with grants, scope, denied fields (POL-1, POL-2, POL-3, POL-7, POL-8).
- Per-user tool list (MCP-2) and argument validation (MCP-3).
- Server-side enforcement on every tool call, evaluated from in-memory configuration, with `core` unit-tested without infrastructure (SEC-1, NFR-6, NFR-14).

Acceptance: two users in different groups see different tool lists; an out-of-scope call is denied and audited with the matching rule; an invalid YAML file is rejected with file and path.

### Phase 3. Connections and read operations

- Credential storage and the credential entry page (SEC-2, UI-5, AUTH-5).
- OpenAPI adapter (CONN-2, CONN-3, CONN-5, CONN-6, CONN-7).
- Operation registry with enable and override (OPS-1, MCP-9).
- Direct execution path for `read` operations with audit (MCP-4, AUD-1, AUD-2).
- First cut of `presets/magento2-catalog` with read operations.
- Redaction of credentials and tokens, upstream content handled as data, and detected scopes in the connection test (SEC-3, SEC-5, SEC-7).

Acceptance: with a Magento sandbox attached, a content-manager role searches products of an allowed brand through an AI client and is denied for another brand; the credential is absent from logs and audit.

### Phase 4. Change-sets

- Manifest schema and engine (OPS-2, OPS-3, OPS-4).
- Preparation: resolve targets, read current state, compute diff, store items, hash (CS-1 to CS-4, CS-6), streaming items in pages (NFR-7).
- Built-in tools `list_my_operations`, `get_changeset` and `cancel_changeset` (MCP-8; `submit_for_approval` follows in Phase 6 and `rollback_changeset` in Phase 8).
- Executor interface with the in-memory implementation (EXE-11).
- Add `update_content` with manifest to the Magento preset.

Acceptance: preparing an update for a brand produces a stored change-set with correct before and after values and makes zero write calls to Magento; the same input produces the same hash.

### Phase 5. Execution on Temporal

- Operation workflow and activities (EXE-1 to EXE-7, EXE-9, EXE-10).
- Idempotent batch writes and drift detection (EXE-4, CS-7, NFR-2).
- Multiple `worker` instances on one task queue (NFR-4).
- Limits and re-evaluation at execution (POL-4, POL-6).
- MCP Tasks integration (MCP-7).
- Encrypted Temporal payloads (SEC-4).

- Pulled forward (ADR 0027): the no-approval slice of `submit_for_approval` (MCP-8) and the declarative bulk route of OPS-6 used by the Magento preset.

Acceptance: a change-set of several thousand items executes to completion; killing `worker` mid-run and restarting it produces no duplicate and no missing writes; an item changed upstream after preparation is skipped and reported.

### Phase 6. Approvals and trusted pages

- Approval rules, routing, separation of duties, chains, decision channel (POL-5, APR-1 to APR-4, APR-8).
- Workflow approval wait with expiry.
- Approval and change-set detail pages (APR-5, APR-6, APR-7, UI-2, UI-7).
- Step-up authentication and hash verification (AUTH-6, SEC-8, SEC-9).
- Notifications (NTF-1 to NTF-3).
- Built-in tool `submit_for_approval` (MCP-8), server-side pagination of item tables (NFR-8), and handling of the `destructive` risk class.

Acceptance: a change-set above the role threshold cannot execute without approval; the requester cannot approve it; an approval older than the expiry is refused; a tampered change-set fails the hash check.

### Phase 7. Widgets

- Shared component library and dual build (UI-1, UI-6).
- Preview, progress and result widgets (UI-3, UI-4, MCP-5, MCP-6).
- Item exclusion and export (CS-5, CS-8).

Acceptance: the full flow from request to result works inside an MCP Apps host with widgets (verified locally with the reference host on the ext-apps `AppBridge`; Claude Desktop and ChatGPT implement the same host protocol; ADR 0041), and inside a terminal client with text and links only.

### Phase 8. Rollback and audit hardening

- Rollback as compensation (EXE-8) and `rollback_changeset` tool, wired to the result view's rollback action (UI-4; ADR 0035).
- Hash-chained audit, verification command, search page, export, retention (AUD-3 to AUD-7).
- Configuration `diff`, `apply`, `explain` and audit of applied configuration (CFG-3, CFG-4).
- Observability (NFR-10 to NFR-12).

Acceptance: rolling back a completed change-set restores every written item to its prior value; altering one audit row makes verification fail; one correlation ID links the MCP call, workflow and upstream calls in traces.

### Phase 9. Generic MCP upstream and second system

- MCP upstream adapter with pinning (CONN-1, CONN-4, SEC-6).
- `write_opaque` handling: approval with raw arguments, no diff.
- Preset loading as versioned packages (CONN-8) and the code-operation path in the connector SDK (OPS-5, OPS-6).
- A second preset for a different system, built only through public interfaces.
- Service accounts (AUTH-4).

Acceptance: a third-party MCP server is attached through configuration alone and its tools obey role grants; a changed upstream tool description disables the operation; the second preset required no change to `core`, `api` or `worker`.

### Phase 10. Release readiness

- Security test suite for all denial paths, rate limits (SEC-10, SEC-11).
- Conformance, contract and restart tests in CI (NFR-1, NFR-15 to NFR-17).
- Installation, configuration, preset authoring and backup documentation (NFR-9, NFR-13).
- Versioning policy for SDK and configuration schema (NFR-18).
- Contribution guide, license headers, example configuration.

Acceptance: a newcomer with only the public documentation installs the system, attaches a Magento sandbox, configures one role, and completes an approved bulk update. The walkthrough is done in a clean clone by someone with no knowledge of the repository, reading only the public documentation as rendered; every unclear place found is fixed, and the run is repeated until one passes with no blocking finding (ADR 0059).

## 8. Out of scope and open items

### Out of scope

- A chat interface, a model, or an LLM gateway.
- A general-purpose admin panel for roles and connections.
- A catalog or marketplace of third-party MCP servers.
- Acting as an identity provider or OAuth authorization server.
- Direct database access to business systems.
- Multi-tenancy inside one installation.
- RAG, knowledge indexing and organizational memory.
- A skills or prompt registry served to AI clients, beyond per-operation descriptions. The extension kit's skills are files for coding agents working on the repository (NFR-19).
- Attribute-based policies with arbitrary conditions. The `PolicyEngine` interface allows adding them later without changing callers.
- A visual workflow builder.
- Sandboxed execution of untrusted third-party code. Presets are declarative; code operations are installed by the operator as trusted packages.

### Open items to resolve in Phase 0

- [x] Confirm the TypeScript MCP SDK supports stateless mode, Tasks and per-request tool lists at protocol version 2026-07-28. Confirmed with the v2 SDK; Tasks is an extension whose server side `api` implements (ADR 0003).
- [x] Decide between MCP-Nest and the SDK used directly, based on dynamic per-user tool registration. The SDK is used directly (ADR 0003).
- [x] Confirm Keycloak satisfies the client registration method that Claude Desktop and ChatGPT expect. Claude via CIMD, ChatGPT via a pre-registered public client; ChatGPT's own CIMD attempt is rejected by Keycloak 26.8.2 (ADR 0004). Observed on 2026-11-16 with claude.ai web and ChatGPT web; claude.ai also needs `offline_access` to be grantable (ADR 0009). The Claude Desktop app itself was not used.
- [x] Record which MCP clients render MCP Apps widgets and which need the URL fallback. Recorded in ADR 0005: Claude and ChatGPT render the widget and its Submit call reaches the server, observed on 2026-11-16; the other clients are recorded from vendor documentation; Claude Code and plain MCP clients need the URL fallback.
- [x] Confirm Magento 2 REST schema import size and select the bulk endpoints the preset will use. The schema is Swagger 2.0, about 640 KB; the preset imports a filtered subset and uses `POST /async/bulk/V1/products` (ADR 0007).
- [x] Choose the idempotency approach for Magento writes, since the API has no native idempotency key. Read-before-write against the stored `before` and `after`, plus a persisted upstream bulk identifier per batch (ADR 0007).
- [x] Define the Temporal workflow versioning convention and write it into the contribution guide. Defined in ADR 0006 (`patched` / `deprecatePatch` plus replay tests) and written into CONTRIBUTING.md and docs/conventions/temporal-workflows.md.
