// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * `exclude_changeset_items` (CS-5, MCP-8): the requester removes items from a prepared change-set, or
 * puts back items they removed, before submitting it. The answer is a new change-set with its own ID
 * and hash; the source's content is never changed, and a source that was a step of a process run is cancelled (PRC-8). Answers and audit details carry IDs and counts only (SEC-3).
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createSchemaCompiler } from '@mandate/config';
import { CHANGESET_TEXT, READ_RESULT_TEXT, type ChangeSetRecord, type DeriveRefusal } from '@mandate/core';
import { PROCESS_ENDED_TEXT } from '../approvals/texts.js';
import { excludableIn, excludeItems, type ExclusionDeps } from '../changesets/exclusions.js';
import { preparedAnswer, toCallToolResult } from '../changesets/results.js';
import { notFound } from './changeset-tools.js';
import { prepareAgain, refusal, refusalInStatus, type FixedStep } from './refusals.js';
import type { BuiltinTool } from './tool-catalog.js';
import { CHANGES_OWN_RECORD } from './tool-hints.js';

export const EXCLUDE_TOOL = 'exclude_changeset_items';

const TARGETS = { type: 'array', maxItems: 1000, items: { type: 'string', minLength: 1, maxLength: 512 } } as const;

const EXCLUDE_SCHEMA = {
  type: 'object',
  properties: {
    changeset_id: { type: 'string', format: 'uuid' },
    hash: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
    exclude: TARGETS,
    include: TARGETS,
  },
  required: ['changeset_id', 'hash'],
  additionalProperties: false,
} as const;

/** The fixed answer and audit code of a refusal; an already expired source reads as expired (as `decide`). `source` is the change-set as it is stored now. */
function refused(id: string, r: DeriveRefusal, source: ChangeSetRecord | undefined): { code: string; result: CallToolResult } {
  if (r.reason === 'not_found') return { code: r.reason, result: notFound(id) };
  const code = r.reason === 'not_prepared' && r.status === 'expired' ? 'expired' : r.reason;
  // Every refusal but not_found comes after the requester check, so it names the caller's own
  // change-set and gets its page link (MCP-6).
  const answer = (text: string, next: FixedStep): { code: string; result: CallToolResult } => ({ code, result: refusal(code, text, next, { structured: { changesetId: id } }) });
  switch (r.reason) {
    case 'not_prepared':
      return {
        code,
        result: refusalInStatus(code, r.status === 'expired' ? `Change-set ${id} has expired.` : `Change-set ${id} cannot be edited in status ${r.status}.`, r.status, source, { changesetId: id }),
      };
    case 'expired':
      return answer(`Change-set ${id} has expired.`, prepareAgain(source));
    case 'hash_mismatch':
      // A wrong hash is a wrong argument; a seal this release cannot read is no fault of the call (CS-4).
      return answer('The change-set changed; review it again.', r.unknownVersion === true ? prepareAgain(source) : 'other_arguments');
    case 'invalid_request':
      return answer('At most 1000 target IDs per call, each 1 to 512 characters without control characters.', 'other_arguments');
    case 'empty_request':
      return answer('Name at least one item to exclude or include.', 'other_arguments');
    case 'unknown_items':
      return answer(`${String(r.count)} of the named items cannot be changed: exclude only included items, include only items you excluded.`, 'other_arguments');
    case 'not_excludable':
      return answer(`Change-set ${id} is a single upstream call; it has no items to exclude.`, 'other_arguments');
    case 'process_ended':
      return answer(PROCESS_ENDED_TEXT, 'other_arguments');
    case 'nothing_left':
      return answer('Excluding these items would leave nothing to change.', 'other_arguments');
  }
}

export function excludeChangesetItemsTool(deps: ExclusionDeps): BuiltinTool {
  return {
    name: EXCLUDE_TOOL,
    title: 'Remove items from a change-set',
    hints: CHANGES_OWN_RECORD,
    description:
      'Remove items from a change-set you prepared (or put back items you removed) before submitting it: this creates a new change-set with its own ID and hash; the original stays unchanged, or is cancelled when it is a step of a process run.',
    inputSchema: EXCLUDE_SCHEMA,
    widget: 'changeset',
    validate: createSchemaCompiler()(EXCLUDE_SCHEMA),
    async handler(args, { caller, correlationId, report, snapshot }): Promise<CallToolResult> {
      // `validate` guarantees the shape.
      const sourceId = args.changeset_id as string;
      const exclude = (args.exclude as string[] | undefined) ?? [];
      const include = (args.include as string[] | undefined) ?? [];
      const outcome = await excludeItems(deps, {
        sourceId,
        hash: args.hash as string,
        exclude,
        include,
        caller,
        correlationId,
        excludable: excludableIn(snapshot),
      });
      if (!outcome.ok) {
        const { code, result } = refused(sourceId, outcome, await deps.repository.get(sourceId));
        report({ errorCode: code });
        return result;
      }
      const { changeset, excludedByRequester } = outcome;
      report({ changesetId: changeset.id, derivedFrom: sourceId, excludeCount: exclude.length, includeCount: include.length });
      const structured = { ...(await preparedAnswer(deps.repository, changeset)).structured, derivedFrom: sourceId };
      const excludedTotal = Object.values(changeset.stats.excluded).reduce((sum, n) => sum + n, 0);
      const text =
        `Change-set ${changeset.id} replaces ${sourceId} for your submission: ${String(changeset.stats.included)} change(s), ` +
        `${String(excludedTotal)} excluded (${String(excludedByRequester)} by you). New hash ${changeset.hash ?? ''}; ` +
        `expires ${changeset.expiresAt.toISOString()}. ${CHANGESET_TEXT.nothingWritten} ${CHANGESET_TEXT.seeAll} ${READ_RESULT_TEXT.dataNote}`;
      // MCP-4: summary first, then the final structured data as JSON (ruling F15).
      return toCallToolResult({ text, structured, dataText: JSON.stringify(structured) }, correlationId);
    },
  };
}
