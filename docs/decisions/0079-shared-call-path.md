# ADR 0079: One call path for a tool call and a process step

- Status: Accepted
- Date: 2026-12-26

## Context

A tool call becomes a decision, and then a read or a change-set, in `apps/api`: arguments are
validated, policy is evaluated, `calls_per_minute` is counted, one `policy.decision` row is
written, and only then anything runs (MCP-3, POL-1..4, POL-8, SEC-1). Submitting a prepared
change-set computes whether approval is needed and from whom (POL-5).

The process layer (increment 3 of the product direction) prepares each step of a run in the
`worker`, when the step is reached. A step must be authorized exactly as the same call from the
person who started the run would be. The worker had none of that code, and it cannot import
`apps/api`.

## Options considered

| Option | Trade-off |
| --- | --- |
| Write the checks a second time in the worker | Fastest. Two implementations of the trust path, which drift; every denial path would need its test twice (SEC-11) |
| A new package for the call path | Clean name. A new boundary rule, build target and release unit for seven small modules |
| **Move the transport-neutral part to `packages/upstream`** | The package already holds what `api` and `worker` share towards upstream systems (the read path, pins, writers) and may import `core`, `config` and `connector-sdk`, which is all the call path needs. Its name says less than its content now |

## Decision

The transport-neutral part of a call lives in `packages/upstream/src/call` and is used by both
processes:

- `authorizeOperationCall`: validation, decision, `calls_per_minute`, the decision row.
- `openChangeSet`: creation of a change-set and the start of its workflow.
- `submissionPlan`: approval plan or direct start, with the role's limits.
- `snapshotOf`, `recordDecision`, `usablePin`, `pinRefusal`, `minuteWindow`.

`apps/api` keeps what belongs to MCP: the lookup in the caller's tool list, built-in tools, result
formatting, tasks, the wait for preparation and page links. It maps the outcome of
`authorizeOperationCall` to the answers it gave before.

`packages/upstream` imports no MCP SDK, not even a type. The boundary test pins a value import;
the rule makes no exception for type imports.

## Consequences

- A tool call behaves as before. No existing test changed its assertions.
- Built-in tools are still authorized in `apps/api`; they are not operations and a process step
  cannot call one.
- A change to how a call is authorized is made once and reaches process steps too. That is the
  point, and it means such a change needs the worker's tests as well as the api's.
- `packages/upstream` is now the home of the call path as well as of upstream access. If it grows
  further, splitting it is a rename with no change of rules.
- The MCP-backed branch of `authorizeOperationCall` (a pin that is not `ok`) has no unit test in
  `packages/upstream`; the api's pipeline tests exercise it through the moved code.

## Verified

2026-12-26, in Docker, at the head of the branch that makes the move:

- `pnpm build`, `pnpm lint`, `pnpm typecheck` and the unit tests of every package pass. The api's
  737 unit tests pass with no assertion changed; `packages/upstream` has 25 new tests for the
  moved code (118 in all).
- `pnpm test:int`: adapters 35, worker 325, db 354, all passing.
- `pnpm test:e2e`: 379 of 381 pass, among them `security-denials`, `policy`, `rate-limits`,
  `changesets`, `approvals`, `plans` and `conformance`. The two that fail are in
  `keycloak.e2e.test.ts` (AUTH-8, a Client ID Metadata Document client): Keycloak could not fetch
  the document from `host.docker.internal`, because the tests themselves ran inside a container.
  They do not touch the moved code. The same file run the same way on the branch before the move
  fails the same two tests with the same message (2 failed, 13 passed), so they are a property of
  running these tests in a container, not of the move. They were not run on the host.
