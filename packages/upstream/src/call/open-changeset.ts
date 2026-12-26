// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Opens a change-set and starts its workflow (CS-1, EXE-1), the same for a tool call (api) and
 * a process step (worker) (ADR 0079). The caller has authorized the call already.
 */
import type { LoadedConfiguration } from '@mandate/config';
import {
  changesetTransitionEvent,
  createChangeSet,
  type Caller,
  type ChangeSetRecord,
  type ChangeSetRepository,
  type FileStore,
  type OperationDefinition,
  type WorkflowStarter,
} from '@mandate/core';

export interface OpenChangeSetDeps {
  readonly repository: ChangeSetRepository;
  readonly starter: WorkflowStarter;
  readonly newId: () => string;
  readonly now: () => Date;
  /** The staged files a `files` argument is resolved against (CS-10); without it such an operation is refused. */
  readonly files?: Pick<FileStore, 'get'>;
}

export interface OpenChangeSetInput {
  readonly configuration: LoadedConfiguration;
  readonly operation: OperationDefinition;
  readonly args: Readonly<Record<string, unknown>>;
  readonly caller: Caller;
  readonly correlationId: string;
  /** Called once the row exists and before the workflow start, so the ID is on record even if the start throws (AUD-1). */
  readonly onCreated?: (changeset: ChangeSetRecord) => void;
  /** PRC-6: the step of a process run the change-set is opened for, with the change-set ID the run drew. */
  readonly processRun?: { readonly id: string; readonly position: number; readonly changesetId: string };
}

export type OpenChangeSetOutcome =
  | { readonly ok: true; readonly changeset: ChangeSetRecord }
  /** `code` is the creation refusal's, or `executor_unavailable`; then `changeset` is the row marked failed. */
  | { readonly ok: false; readonly code: string; readonly pointer?: string; readonly changeset?: ChangeSetRecord };

export async function openChangeSet(deps: OpenChangeSetDeps, input: OpenChangeSetInput): Promise<OpenChangeSetOutcome> {
  const { repository } = deps;
  const { configuration, operation, args, caller, correlationId } = input;

  const created = await createChangeSet(
    { repository, newId: deps.newId, now: deps.now, ...(deps.files === undefined ? {} : { files: deps.files }) },
    {
      operation,
      args,
      caller,
      correlationId,
      configHash: configuration.hash,
      expireAfterHours: configuration.changesets.expireAfterHours,
      ...(input.processRun === undefined ? {} : { processRun: input.processRun }),
    },
  );
  if (!created.ok) return { ok: false, code: created.code, ...(created.pointer === undefined ? {} : { pointer: created.pointer }) };
  const { changeset } = created;
  input.onCreated?.(changeset);

  try {
    await deps.starter.start(changeset.id);
  } catch {
    // The start's error stays out of results and audit (SEC-3): only the fixed code.
    const marked = await repository.completePreparation(
      changeset.id,
      { status: 'failed', errorCode: 'executor_unavailable' },
      changesetTransitionEvent({
        id: deps.newId(),
        actor: 'system',
        changeset,
        from: 'preparing',
        to: 'failed',
        correlationId,
        details: { errorCode: 'executor_unavailable' },
      }),
    );
    // A lost compare-and-set means the workflow did start and moved the change-set on (for
    // example, the start timed out after the server accepted it): carry on as a started call.
    if (marked !== undefined) return { ok: false, code: 'executor_unavailable', changeset };
  }
  return { ok: true, changeset };
}
