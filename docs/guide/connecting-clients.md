# Connecting Claude and ChatGPT

This page lists what each client needs to connect, what Mandate tells a client about its tools, and how
that compares with what the two client directories ask of a server. Any other MCP client connects to
the same address; see [Using the server](usage.md#connect-an-ai-client).

## What has been checked

The connection settings below come from a check with claude.ai and ChatGPT on the web on 2026-11-16. It
used an experimental stack, not the one this repository ships. Claude identified itself with its client
metadata document. ChatGPT used a client of that stack, `spike-mcp-client`; `mandate-mcp` in the table
below is the client the bundled realm has in its place, and no check of it with ChatGPT is on record.

The titles and hints of 1.7.0 are tested against the
server, and were compared with the published requirements on 2026-12-28. **Nobody has yet looked at this
tool list in Claude or in ChatGPT.** How a client shows it, and which calls it asks about, is therefore
not stated here as a fact.

## Before you connect

Both are hosted clients: they reach the MCP endpoint and Keycloak over public HTTPS. Put a TLS proxy in
front of the stack ([Production hardening](production.md)) and set:

| Variable | Value |
| --- | --- |
| `MANDATE_PUBLIC_URL` | The public origin, for example `https://mandate.example.com` |
| `MANDATE_MCP_RESOURCE` | `<public origin>/mcp`: exactly the address you give the client |
| `MANDATE_KEYCLOAK_PUBLIC_URL` | The public HTTPS address of Keycloak |
| `API_ALLOWED_HOSTS` | The public host name of the api |
| `MANDATE_TRUST_PROXY` | The number of proxies in front of the api |
| `MANDATE_DOCUMENTATION_URL` | Optional: a page for your users. Anyone can read this address without a login, so give one without credentials |

Let the proxy pass the whole origin to the api. If yours filters by path, do not block `/mcp` with
`/mcp/server-card`, `/.well-known/oauth-protected-resource` with everything below it, `/app` (the pages
that answers link to), `/api/v1` (what those pages call) and `/auth` (their login).

## Claude

Add a custom connector with the MCP address. No client ID is needed: Claude identifies itself with
its client metadata document, which the bundled realm accepts from the domains in
`MANDATE_CIMD_CLIENT_DOMAINS` (`claude.ai` by default). Claude also asks for `offline_access`, which the
bundled realm grants; a Keycloak of your own must allow it, or the login ends with an error.

## ChatGPT

Add the MCP server with these settings. The automatic registration fails against the bundled realm.

| Setting | Value |
| --- | --- |
| Authentication | **OAuth**, not "OAuth or no authentication" |
| Registration method | **User-Defined OAuth Client** |
| Client ID | `mandate-mcp` |
| Client secret | none |
| Token endpoint auth method | `none` |

## What a client is told about a tool

Each tool has a title and three hints. The hints describe the change a tool sets in motion, not only
what the call itself does.

| Tool | Read-only | Destructive | Reaches other systems |
| --- | --- | --- | --- |
| An operation that reads | yes | no | yes |
| An operation of risk `write` that creates records | no | no | yes |
| Every other operation that writes (`write`, `write_opaque`, `destructive`) | no | **yes** | yes |
| A process with a step that writes | no | **yes** | yes |
| A process that only reads and waits | no | no | yes |
| A report | yes | no | yes |
| `submit_for_approval`, `decide_changeset`, `cancel_changeset`, `cancel_process_run` | no | **yes** | yes |
| `create_plan`, `exclude_changeset_items` | no | no | no |
| The other built-in tools, `rollback_changeset` among them | yes | no | no |

The three columns are `readOnlyHint`, `destructiveHint` and `openWorldHint`.

**When a tool is destructive**, the client may ask the user before it calls the tool. Whether it does is
the client's decision; for Claude, its documentation says that it can depend on the user's settings, the
organization's settings and the permission setting of the conversation. An update is marked destructive
because it replaces a value, although the call only prepares a change-set. A cancel is marked destructive
because it can stop an execution part way: what is written stays written, and the rest is not. So a user can be asked twice:
by the client before the call, and by Mandate where the role's approval rule wants a person.

A hint is advice to the client and protects nothing. Grants, approvals and limits are enforced by the
server whatever a client does with it ([Roles and approvals](roles-and-approvals.md)).

**When a call is refused**, the answer says why, ends with what can be done next, and carries a fixed
code in `structuredContent.code` for scripts.

**After a change of the configuration or an upgrade**, reconnect the client or refresh its tool list. The
server builds the list on every request, but a client may keep the one it has.

## The directories' requirements

A selection of the published requirements about tools and answers, read on 2026-12-28, with where each is
met and what is open. Read the originals before a submission:
[Claude's pre-submission checklist](https://claude.com/docs/connectors/building/review-criteria.md) and
[ChatGPT's submission guidelines](https://developers.openai.com/apps-sdk/app-submission-guidelines).
Both also ask for things of the submitter, such as public documentation or a test account; those are not
in this table. Mandate has not been submitted to either directory.

| Requirement | Asked by | Where it is met |
| --- | --- | --- |
| Every tool has a title | Claude | MCP-12. Without a configured `title` the ID is served as words, and the load warns |
| `readOnlyHint` or `destructiveHint`, whichever applies | Claude | MCP-12 |
| All three hints as explicit booleans | ChatGPT | MCP-12 |
| `destructiveHint: true` for what modifies or deletes data | Claude | MCP-12, except that a create, and `create_plan` and `exclude_changeset_items`, which change only Mandate's own record, say `false` |
| `destructiveHint: true` for deletion, overwriting and cancellation, also when it can be undone | ChatGPT | MCP-12, for operations, processes and the two built-in tools that cancel |
| `readOnlyHint: false` for starting a job or workflow | ChatGPT | MCP-12: a process is never read-only |
| Names of at most 64 characters | Claude | MCP-13 |
| Reads and writes in separate tools | Claude | An operation has one risk class. What you configure decides this: bind one upstream call per operation |
| Names unique, human-readable, without "internal jargon, unexplained acronyms, and opaque identifiers" | ChatGPT | Unique: the load refuses two tools of one name. The rest is a matter of wording: the names of operations, processes and reports, and `operation_prefix`, are yours to choose |
| A description states "precisely what the tool does and when to invoke it" (Claude); it explains "its purpose and behavior, when to use it, and any relevant limitations or side effects" (ChatGPT) | both | What it does: the built-in descriptions. **Open:** when to use it. Several built-in descriptions do not say, for example those of `ping` and `list_my_operations`. For your tools, write it in `description`; nothing checks it |
| A description does not tell the model how to behave (Claude), or to prefer the tool over others (ChatGPT) | both | SEC-6 for the built-in tools; for yours, the load warns about five phrases. That is a hint, not a review: read your descriptions |
| The description of a tool that takes "freeform endpoint paths, query strings, or request bodies" names the target API or links to it | Claude | No built-in tool takes one. If an operation of yours does, name the API in its `description`; nothing checks it |
| "Keep responses reasonably sized for the task" | Claude | In part: a read whose binding names its list in `response.items` answers at most `response.max_items` records (100 by default, 500 at most), `get_changeset` at most 100 items a page, `list_process_runs` at most 50 runs a page and `list_staged_files` at most 200 files. The other answers of your operations, and the size of one record, depend on what you configure |
| Errors are clear (both), and say what to do (Claude) | both | SEC-11 |

**Dots in names.** Operation names contain dots (`catalog.search_products`). Neither document allows or
forbids them. Whether each client accepts them is open until somebody has looked. If a client refuses
one, set `tool_name` in `overrides` to a name without a dot.

## The server card

`GET /mcp/server-card` answers a short public description of the server: its name, version, MCP address,
protocol versions and, when set, your documentation address. It names no operation, role, connection or
upstream system. Requests count against `rate_limits.unauthenticated_per_minute`.

```bash
curl -fsS "http://localhost:${MANDATE_API_PORT:-8400}/mcp/server-card"
```

## Background

- [ADR 0096](../decisions/0096-directory-ready-tool-surface.md): why the hints are what they are, and what
  is not verified yet.
- [ADR 0004](../decisions/0004-authorization-and-client-registration.md) and
  [ADR 0009](../decisions/0009-offline-access-and-observed-client-registration.md): how clients register,
  and what the check with claude.ai and ChatGPT found.
