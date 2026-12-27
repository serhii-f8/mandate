// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `update_fields` (OPS-5, OPS-6). OpenProject changes a work package with
 * `PATCH /api/v3/work_packages/{id}`, and no mapping can build that body: it needs the work
 * package's current `lockVersion` (a PATCH without it is refused with 409), the title goes in as
 * `subject`, and the status and the version go in as links (`_links.status.href`,
 * `_links.targetVersions[].href`) that have to be looked up from their names.
 *
 * Per record: read the work package (lock version, project, number of target versions), resolve
 * the names, send one PATCH with exactly the fields the record holds. Every request is built from
 * the record, so a rollback (records carry the values read before) restores them. A repeated
 * record asks for the values the work package already has. A 2xx has landed and is `ok` whatever
 * the answer holds; core's verify read decides. Only lock versions, IDs, names and the resources'
 * own links are read from OpenProject (SEC-5).
 *
 * The scope (POL-2). The PATCH path names no project, and a work package can be moved to another
 * project between the read at preparation and the read here. So the project is checked three
 * ways and nothing is sent when one differs: the call's `scope` argument, the record's own
 * `scope` (carried from core's read, `write.carry_fields`) and the project of the work package
 * just read. The version list is asked for under the call's scope: no request path is built from
 * an answer.
 */
import type { CodeArgs, CodeHttpResponse, CodeWriteContext, CodeWriteDirection, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isDecimal, isName } from './args.js';
import { isRecord, isRetriable, type Named, toCurrent } from './hal.js';
import { type Listed, listStatuses, listVersions, named } from './lookups.js';

interface Target {
  readonly id: number;
  readonly title?: string;
  readonly state?: string;
  /** A version name, or null for no version. */
  readonly milestone?: string | null;
}

/**
 * The record as a write target; undefined when a field core should have built is missing or
 * malformed, when its scope is not the scope of the call, or when nothing is to be written.
 *
 * Going forward the values are the caller's and are held to the input schema once more: one line
 * of at most 255 characters. In a rollback they are what the read returned before the change, and
 * OpenProject stores more than the schema lets a caller write (a subject with a tab or a line
 * break), so any string is restored: it goes into the JSON body or is compared with a list, never
 * into a path. A list (the read's `milestone` of a work package with several target versions) is
 * never a version to write.
 */
function toTarget(record: WriteRecord, scope: string, direction: CodeWriteDirection): Target | undefined {
  // The ID as the read returned it, a decimal string; a whole number is taken as well.
  const raw = record.id;
  const id = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 ? raw : isDecimal(raw) ? Number(raw) : undefined;
  if (id === undefined) return undefined;
  // Strict: the scope is a string in the argument and in the record (`scope_args` compares the same way).
  if (record.scope !== scope) return undefined;
  const writable = direction === 'rollback' ? (value: unknown): value is string => typeof value === 'string' : isName;
  const { title, state, milestone } = record;
  if (title !== undefined && !writable(title)) return undefined;
  if (state !== undefined && !writable(state)) return undefined;
  if (milestone !== undefined && milestone !== null && !writable(milestone)) return undefined;
  if (title === undefined && state === undefined && milestone === undefined) return undefined;
  return { id, ...(title === undefined ? {} : { title }), ...(state === undefined ? {} : { state }), ...(milestone === undefined ? {} : { milestone }) };
}

/** The outcome of a record that a failed request stopped. */
function outcomeOf(res: Extract<CodeHttpResponse, { ok: false }>): 'failed' | 'retriable' {
  // 409 is OpenProject's answer to a lock version that is no longer current: someone changed the
  // work package between the read and the PATCH. The retry reads the new one.
  return isRetriable(res) || (res.code === 'http_status' && res.status === 409) ? 'retriable' : 'failed';
}

/**
 * The link of the only entry with this name; undefined when there is none or more than one. A
 * rollback has the name of the previous version and no ID (the platform keeps none), so two
 * versions of one name are refused there as well, rather than guessed between.
 */
function linkOf(list: readonly Named[], name: string): string | undefined {
  const found = named(list, name);
  return found.length === 1 ? found[0]?.href : undefined;
}

/**
 * Writes each record's title, status and version. Outcomes have the records' length and order. A
 * retriable answer stops sending: that record and every later sendable record are `retriable`, so
 * read-before-write decides on the retry what is already applied (OPS-6).
 */
export async function updateFields(ctx: CodeWriteContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  // Of the arguments only the scope is used: the values to write come from the records (EXE-8).
  // The input schema requires it; without a valid one nothing is in scope and nothing is sent.
  const scope: unknown = isRecord(args) ? args.scope : undefined;
  if (!isDecimal(scope)) return records.map(() => 'failed');
  const outcomes: RecordOutcome[] = [];
  let statuses: Listed<Named> | undefined;
  let versions: Listed<Named> | undefined;
  let stopped = false;

  /** The outcome of one record; `retriable` also stops the batch. */
  const write = async (target: Target): Promise<RecordOutcome> => {
    // The ID is an integer checked above, so the path needs no encoding.
    const path = `/api/v3/work_packages/${String(target.id)}`;
    const read = await ctx.http.send({ method: 'GET', path });
    if (!read.ok) return outcomeOf(read);
    const current = toCurrent(read.json);
    if (current === undefined) return 'failed';
    // Moved to another project since it was prepared: outside the scope of the call, so not written.
    if (current.scope !== scope) return 'failed';

    const links: Record<string, unknown> = {};
    if (target.state !== undefined) {
      statuses ??= await listStatuses(ctx);
      if (!statuses.ok) return outcomeOf(statuses.res);
      const href = linkOf(statuses.list, target.state);
      if (href === undefined) return 'failed';
      links.status = { href };
    }
    if (target.milestone !== undefined) {
      // `milestone` stands for the only target version. Writing it over several would drop the
      // others, and a rollback could not bring them back.
      if (current.targetVersions > 1) return 'failed';
      if (target.milestone === null) {
        links.targetVersions = [];
      } else {
        // The versions the project of the call can use; the path holds the argument, not the answer.
        versions ??= await listVersions(ctx, scope);
        if (!versions.ok) return outcomeOf(versions.res);
        const href = linkOf(versions.list, target.milestone);
        if (href === undefined) return 'failed';
        links.targetVersions = [{ href }];
      }
    }
    const body = {
      lockVersion: current.lockVersion,
      ...(target.title === undefined ? {} : { subject: target.title }),
      ...(Object.keys(links).length === 0 ? {} : { _links: links }),
    };
    const res = await ctx.http.send({ method: 'PATCH', path, body });
    // Landed: never `failed`, whatever the answer holds (also a 2xx the client could not read); core's verify read checks it.
    return res.ok || res.code === 'invalid_response' ? 'ok' : outcomeOf(res);
  };

  for (const record of records) {
    const target = toTarget(record, scope, ctx.direction);
    if (target === undefined) {
      outcomes.push('failed');
      continue;
    }
    if (stopped) {
      outcomes.push('retriable');
      continue;
    }
    const outcome = await write(target);
    if (outcome === 'retriable') stopped = true;
    outcomes.push(outcome);
  }
  return outcomes;
}
