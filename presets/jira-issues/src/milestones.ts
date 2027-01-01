// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `close_milestones` (OPS-5, OPS-6, EXE-8) of `issues.close_milestone`: `PUT /version/{id}`
 * with `released`. Going forward only `open: false` is written; a rollback record holds what the read
 * answered before. The request names no project, and a version answers its project by ID only, so
 * the project is read once and every version before it is written (POL-2).
 */
import type { CodeArgs, CodeWriteContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isDecimal, isProjectKey } from './args.js';
import { lookupOutcome, writeEach, writeOutcome } from './batch.js';
import { API } from './issue.js';
import { readProject, readVersion } from './lookup.js';

interface Target {
  readonly id: string;
  readonly open: boolean;
}

/** Releases each record's version, or in a rollback restores what it was. */
export async function closeMilestones(ctx: CodeWriteContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const { scope } = args;
  if (!isProjectKey(scope)) return records.map(() => 'failed');
  let project: Awaited<ReturnType<typeof readProject>> | undefined;

  const toTarget = (record: WriteRecord): Target | undefined => {
    const { id, open } = record;
    if (record.scope !== scope || !isDecimal(id) || typeof open !== 'boolean') return undefined;
    // The operation releases; only a rollback sets a version back.
    return open && ctx.direction !== 'rollback' ? undefined : { id, open };
  };

  return writeEach(records, toTarget, async ({ id, open }) => {
    project ??= await readProject(ctx, scope);
    if (!project.ok) return lookupOutcome(project);
    if (project.value.key !== scope) return 'failed';
    const version = await readVersion(ctx, id);
    if (!version.ok) return lookupOutcome(version);
    if (version.value.projectId !== project.value.id) return 'failed';
    if (version.value.released !== open) return 'ok';
    return writeOutcome(await ctx.http.send({ method: 'PUT', path: `${API}/version/${id}`, body: { released: !open } }));
  });
}
