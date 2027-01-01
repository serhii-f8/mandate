// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `update_fields` (OPS-5, OPS-6, EXE-8). Jira has no request that sets a status: an issue
 * gets one by a transition of its workflow, and which there are depends on the issue, its status and
 * the account. So the writer reads the issue and its transitions and takes the one that leads to the
 * status named. None, or more than one, fails the record: the code does not choose a way through a
 * workflow. Title and fix version are one `PUT /issue/{key}`, which ignores a status, so a record
 * that changes both needs two requests. Everything that can be refused is decided before the first.
 */
import type { CodeArgs, CodeContext, CodeHttpResponse, CodeWriteContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isKeyOf, isLine, isProjectKey } from './args.js';
import { lookupOutcome, writeEach, writeOutcome } from './batch.js';
import { API, isRecord, toTransitions, type Version } from './issue.js';
import { type IssueNow, type Lookup, readIssueNow, readVersions } from './lookup.js';

interface Target {
  readonly key: string;
  readonly title?: string;
  /** A status name. */
  readonly state?: string;
  /** A version name, or null for none. */
  readonly milestone?: string | null;
}

function toTarget(record: WriteRecord, scope: string): Target | undefined {
  const { id, title, state, milestone } = record;
  // The record's `scope` is what core's read answered for it (`write.carry_fields`).
  if (record.scope !== scope || !isKeyOf(id, scope)) return undefined;
  if (title !== undefined && !isLine(title)) return undefined;
  if (state !== undefined && !isLine(state)) return undefined;
  // An issue that had several versions was read as a list: no value to write back.
  if (milestone !== undefined && milestone !== null && !isLine(milestone)) return undefined;
  if (title === undefined && state === undefined && milestone === undefined) return undefined;
  return { key: id, ...(title === undefined ? {} : { title }), ...(state === undefined ? {} : { state }), ...(milestone === undefined ? {} : { milestone }) };
}

/** The ID of the one transition to the status, or the outcome of a record that has none to take. */
async function transitionTo(ctx: CodeContext, key: string, state: string): Promise<{ readonly id: string } | RecordOutcome> {
  const res = await ctx.http.send({ method: 'GET', path: `${API}/issue/${key}/transitions` });
  if (!res.ok) return lookupOutcome({ ok: false, why: res });
  const ways = toTransitions(isRecord(res.json) ? res.json.transitions : undefined)?.filter((t) => t.to === state) ?? [];
  const [way] = ways;
  return way !== undefined && ways.length === 1 ? { id: way.id } : 'failed';
}

/** Writes each record's title, status and fix version. A record of another project than the call names is `failed` unsent (POL-2). */
export async function updateFields(ctx: CodeWriteContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const { scope } = args;
  if (!isProjectKey(scope)) return records.map(() => 'failed');
  let versions: Lookup<Version[]> | undefined;

  /** The value of `fixVersions`, or the outcome of a record whose version cannot be written. */
  async function fixVersions(name: string | null, now: IssueNow): Promise<readonly { readonly id: string }[] | RecordOutcome> {
    // The PUT replaces the whole list, and the profile's one name could not bring the others back.
    if (now.versions.length > 1) return 'failed';
    if (name === null) return [];
    versions ??= await readVersions(ctx, scope as string);
    if (!versions.ok) return lookupOutcome(versions);
    const named = versions.value.filter((v) => v.name === name);
    return named.length === 1 ? named.map(({ id }) => ({ id })) : 'failed';
  }

  return writeEach(
    records,
    (record) => toTarget(record, scope),
    async ({ key, title, state, milestone }) => {
      const now = await readIssueNow(ctx, scope, key);
      if (!now.ok) return lookupOutcome(now);
      if (now.value === 'elsewhere') return 'failed';

      const fields: Record<string, unknown> = title === undefined ? {} : { summary: title };
      if (milestone !== undefined) {
        const value = await fixVersions(milestone, now.value);
        if (typeof value === 'string') return value;
        fields.fixVersions = value;
      }
      const steps: (() => Promise<CodeHttpResponse>)[] = [];
      if (Object.keys(fields).length > 0) steps.push(() => ctx.http.send({ method: 'PUT', path: `${API}/issue/${key}`, body: { fields } }));
      if (state !== undefined && state !== now.value.state) {
        const way = await transitionTo(ctx, key, state);
        if (typeof way === 'string') return way;
        steps.push(() => ctx.http.send({ method: 'POST', path: `${API}/issue/${key}/transitions`, body: { transition: { id: way.id } } }));
      }
      // Backwards the other way round: a status may forbid editing, so the one that allowed it comes first.
      if (ctx.direction === 'rollback') steps.reverse();

      let landed = false;
      for (const step of steps) {
        const outcome = writeOutcome(await step());
        // `failed` would say that nothing changed. With one half applied, `ok` makes core's verify
        // read find the other half missing and report the record as it is.
        if (outcome === 'failed' && landed) return 'ok';
        if (outcome !== 'ok') return outcome;
        landed = true;
      }
      return 'ok';
    },
  );
}
