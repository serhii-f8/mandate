# Quick start

This page starts a demo on your machine and follows one change through it: asked for from Claude Code,
approved by another person, visible in a tracker, and rolled back. Mandate, the tracker and Claude Code run
on your machine, and nothing needs a public address.

You need Docker with Compose v2, 4 CPU cores, 8 GB of RAM, git, a browser, and
[Claude Code](https://code.claude.com/docs/en/overview) for steps 3 to 7.

## 1. Start

```bash
git clone --branch v1.8.0 https://github.com/serhii-f8/mandate.git
cd mandate
docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml up -d --wait
```

Run this in a fresh clone, not in a checkout that serves a real installation: Compose would read that
installation's `.env`, with its ports, addresses and passwords.

`up` downloads the images and returns when everything is ready. How long that takes depends on your
connection, and has not been measured. With every image already on the machine it took 44 seconds on the
one machine it was timed on. If the `api` and `worker` images cannot be pulled, Compose builds them from
the checkout, which takes longer.

Keep `-p mandate-demo` in every command of this page: a `COMPOSE_PROJECT_NAME` in your shell or in `.env`
would otherwise put the demo on the data of another installation.

What is running now:

| Port | What | Variable |
| --- | --- | --- |
| 8400 | Mandate: pages at <http://localhost:8400/app/>, MCP endpoint at `http://localhost:8400/mcp` | `MANDATE_API_PORT` |
| 4391 | Gitea, a small tracker with sample issues: <http://localhost:4391> | `MANDATE_GITEA_PORT` |
| 8480 | Keycloak, where everybody logs in | `MANDATE_KEYCLOAK_PORT` |
| 8025 | Mailpit, which catches outgoing mail | `MANDATE_MAILPIT_PORT` |
| 17233 | Temporal | `MANDATE_TEMPORAL_PORT` |
| 15432 | PostgreSQL | `MANDATE_POSTGRES_PORT` |

All ports listen on `127.0.0.1` only. Four people can log in to Mandate, each with the password
`dev-only-password`:

| User | In the demo |
| --- | --- |
| `alice` | Reads issues and asks for changes. Every change she asks for needs an approval by somebody else |
| `dave` | Approves |
| `carol` | Enters the tracker's credential and reads the audit log |
| `bob` | Has no role, and sees none of the tracker's tools |

Every page says "Demo installation with development secrets. Not for real data." Take it at its word.

### If a port is taken

`up` then fails with `port is already allocated`. Create a file `.env` in the repository root with a free
port for the variable in the table above. The port of Mandate or of Keycloak also stands in addresses, so
change these with it:

```bash
# Mandate on 8500 instead of 8400
MANDATE_API_PORT=8500
MANDATE_PUBLIC_URL=http://localhost:8500
MANDATE_MCP_RESOURCE=http://localhost:8500/mcp
# Keycloak on 8580 instead of 8480
MANDATE_KEYCLOAK_PORT=8580
MANDATE_KEYCLOAK_PUBLIC_URL=http://localhost:8580
```

Keycloak takes these addresses over at its first start only. Remove what has started with the `down -v` of
[Start again](#start-again), then run `up` again. Use your ports in the rest of this page.

## 2. Enter the credential and look around

Mandate has a connection to Gitea, but no credential for it. The first start printed a token:

```bash
docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml logs --no-log-prefix demo-seed | grep '^DEMO TOKEN: '
```

The browser keeps one login for all pages of Mandate. Use a private window for `carol` and `dave`, and
close all private windows before you log in as the next person. Keep your ordinary window for `alice`.

1. In a private window open <http://localhost:8400/app/credentials> and log in as `carol`.
2. Under `demo-gitea`, paste the 40 characters after `DEMO TOKEN: ` into the field **token** and press
   **Save**. If the form is disabled, your login is more than five minutes old: follow the link above it.
3. Press **Test demo**. The answer starts with `ok`.

   Pressed before the token is saved, the test answers `upstream_error` with "preset code failed". It means
   here that the credential is missing.
4. Close the private window, open a new one at <http://localhost:8400/app/approvals> and log in as `dave`.
   The queue is empty: "Nothing awaits your decision."

Now look at the tracker. Its repositories are private, so log in to <http://localhost:4391> as
`mandate-admin` with the password `dev-only-Gitea-admin1`, and open
<http://localhost:4391/acme/website/issues>. Two open issues belong to the milestone 1.1: number 11 with the
label `bug`, and number 12 with the label `feature`.

## 3. Connect Claude Code

```bash
claude mcp add --transport http --client-id mandate-mcp --callback-port 33418 mandate http://localhost:8400/mcp
claude mcp login mandate
```

The second command opens the browser. Log in as `alice`. In a session, `/mcp` does the same. The client ID
and the port are those the demo's Keycloak accepts; there is no client secret.

Claude Code adds the server for the current directory only, so start `claude` in the directory where you ran
the command. `/mcp` shows the server `mandate` and its tools, among them `issues.search`,
`issues.set_labels`, the process `triage.defer` and the report `issues.overview`.

If you were logged in as somebody else without being asked, the browser still had that login. Run
`claude mcp logout mandate`, then `claude mcp login mandate --no-browser`. Open the address it prints in a
private window and log in as `alice`. Then copy the full address from that window's address bar and paste it
at the prompt in the terminal.

These commands follow [Claude Code's documentation](https://code.claude.com/docs/en/mcp), read on
2027-01-01. Steps 4 to 6 are tested with a scripted client in the place of Claude Code and of the browser.
Nobody has clicked through the pages by hand for this guide, and step 7 is not tested with the demo.

## 4. Ask for a change

In the session, ask:

> Add the label `wontfix` to the open issues of milestone 1.1 in `acme/website`, and submit the change for
> approval.

Claude Code may ask you before it calls a tool. How the model words its answers, and in which order it calls
the tools, differs from run to run. The result to check is this:

- There are **two change-sets**, each with a link to its page. `issues.set_labels` does not add a label: it
  sets the complete list of labels for all issues of one call. The two issues have different labels, so
  each needs a call of its own: `bug` and `wontfix` for issue 11, `feature` and `wontfix` for issue 12.
- Both wait for approval. If one is only `prepared`, ask Claude Code to submit it, or open its link as
  `alice` and submit it there.
- Nothing has changed in Gitea. Reload the issues and see.

While a change-set waits for approval, its page shows `alice` only how far it is. The labels before and after
are on the page of the person who approves, in the next step.

## 5. Approve

1. In a private window open <http://localhost:8400/app/approvals> and log in as `dave`. Both change-sets are
   in the queue.
2. Open one and compare the labels before and after, under **Items**: issue 11 keeps `bug`, issue 12 keeps
   `feature`, and each gains `wontfix`. This is where a label about to be lost shows. If one is missing
   after the change, press **Reject**, and ask Claude Code again as `alice`, with the existing labels kept.
3. If the labels are right, press **Approve 1 change**. Then do the same with the other change-set.

The page also shows the rule that allowed the request, and who asked. People appear by their Keycloak user ID,
a long identifier, and not by name: **Requester** is the ID of `alice`, and is the same on both change-sets.

Each approval holds for exactly the change-set on the page. `alice` has the approver's role too, and still
cannot approve what she asked for.

Mandate now writes to Gitea. When both change-sets are `completed`, reload the issues in Gitea: 11 has
`bug` and `wontfix`, and 12 has `feature` and `wontfix`.

## 6. Roll back, and read the record

1. In your ordinary window, as `alice`, open the link of a completed change-set and press **Roll back 1 items**.
   If your login is more than five minutes old you are asked to log in again first; then press it once more.
2. Do the same with the other change-set: each has its own rollback. Gitea shows the old labels again.
3. In a new private window open <http://localhost:8400/app/audit> and log in as `carol`. The log has the
   request, the approval, the write and the rollback of each change-set. The column **Actor** has user IDs
   here too. For one change-set, `approval.decision` carries one ID, that of `dave`. `changeset.rollback`
   carries another, the one you saw as **Requester**: that of `alice`. The write itself, `changeset.batch`,
   is done by the worker and carries `system`.

## 7. Where next

**A process.** Ask Claude Code to run `triage.defer` for `acme/website`. A process is a fixed sequence of
steps: this one finds the open issues labelled `triage` and prepares one change-set that gives them `bug` and
`wontfix`. `dave` approves it as before, and <http://localhost:8400/app/processes> shows `alice` where the
run stands. Roll back step 4's change first, as above: the process refuses with `already_deferred` while an
open issue has the label `wontfix`. See [Processes](processes.md).

**A report.** As `alice`, open <http://localhost:8400/app/reports>, choose the report and enter
`acme/website`. See [Reports](reports.md).

**Your own system.** [Presets](presets.md) lists what ships with Mandate,
[MCP upstreams](mcp-upstreams.md) attaches an existing MCP server, and
[Roles and approvals](roles-and-approvals.md) says who may do what. For bulk updates in a shop, follow the
pages from [Installation](installation.md) to [Your first bulk update](first-bulk-update.md).

**Production.** The demo is not a start for it. Read [Installation](installation.md) and
[Production hardening](production.md).

## Start again

This removes the demo with all its data. The next `up` starts from the sample issues, with a new token:

```bash
docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml down -v
```

The same command without `-v` keeps the data. After it the log with the token is gone: `demo-seed` then says
only `DEMO READY`. The credential you saved keeps working. If you have not saved it, this prints a new token
and ends the old one:

```bash
docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml run --rm -e DEMO_NEW_TOKEN=1 demo-seed
```

Take the new token from the output of this command: the `logs` command of step 2 does not show it, and where
it still shows a token, that is the old one, which no longer works.

To take the server out of Claude Code, run `claude mcp remove mandate`.

## Claude or ChatGPT

Claude Code runs on your machine and reaches `localhost`. Claude on the web and ChatGPT do not: their servers
call the MCP endpoint, and both they and your browser must reach Keycloak for the login. So **both** Mandate
and Keycloak need a public HTTPS address. For a try, a tunnel with two host names does: one to port 8400, one
to port 8480. This section has not been run with the demo yet.

**Everybody knows the demo's passwords.** Behind a public address anybody who finds it can log in as
`alice`, `carol` or `dave`, and as Keycloak's administrator. Set an administrator password of your own as
below, change the four users' passwords as soon as the tunnel is open, connect no real system, and close
the tunnel when you are done.

1. Put the two public addresses into `.env` in the repository root:

   ```bash
   MANDATE_PUBLIC_URL=https://mandate.example.com
   MANDATE_MCP_RESOURCE=https://mandate.example.com/mcp
   MANDATE_KEYCLOAK_PUBLIC_URL=https://login.example.com
   API_ALLOWED_HOSTS=mandate.example.com,localhost,127.0.0.1
   KEYCLOAK_ADMIN_PASSWORD=<a password of your own>
   ```

   `MANDATE_TRUST_PROXY` may be needed too: see
   [Connecting Claude and ChatGPT](connecting-clients.md#before-you-connect).
2. Keycloak takes these over at its first start only. Remove the demo with `down -v` and start it again with
   `up`, as above.
3. Open the tunnel. At `https://login.example.com/admin`, as `admin`, give the four users of the realm
   `mandate` new passwords. Then enter the new token as in [step 2](#2-enter-the-credential-and-look-around),
   at `https://mandate.example.com/app/credentials`.
4. Connect the client to `https://mandate.example.com/mcp`:
   - **Claude:** add a custom connector with that address. It needs no client ID.
   - **ChatGPT:** add the MCP server with the settings in
     [Connecting Claude and ChatGPT](connecting-clients.md#chatgpt).
5. Log in as `alice`, and go on with [step 4](#4-ask-for-a-change).
