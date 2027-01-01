// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `set_labels` (OPS-5, OPS-6): `PUT /issue/{key}` with the complete set. Code, because the
 * issue has to be read first: Jira finds a moved issue by its former key, and this request would
 * then write in another project (POL-2). Jira has no list of allowed labels, so an unknown one
 * cannot be refused.
 */
import type { CodeArgs, CodeContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isKeyOf, isLabel, isProjectKey } from './args.js';
import { lookupOutcome, writeEach, writeOutcome } from './batch.js';
import { API } from './issue.js';
import { readIssueNow } from './lookup.js';

interface Target {
  readonly key: string;
  readonly labels: readonly string[];
}

function toTarget(record: WriteRecord, scope: string): Target | undefined {
  const { id, labels } = record;
  if (record.scope !== scope || !isKeyOf(id, scope) || !Array.isArray(labels) || !labels.every(isLabel)) return undefined;
  // Core compares the list by order and a read answers it sorted, each label once. Any other list
  // would be written, end as drift at the verify read and have its rollback skipped. A rollback
  // record comes from a read and is always in this form.
  if (labels.some((label, i) => i > 0 && !((labels[i - 1] ?? '') < label))) return undefined;
  return { key: id, labels };
}

/** Replaces the labels of each record's issue. */
export async function setLabels(ctx: CodeContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const { scope } = args;
  if (!isProjectKey(scope)) return records.map(() => 'failed');
  return writeEach(
    records,
    (record) => toTarget(record, scope),
    async ({ key, labels }) => {
      const now = await readIssueNow(ctx, scope, key);
      if (!now.ok) return lookupOutcome(now);
      if (now.value === 'elsewhere') return 'failed';
      return writeOutcome(await ctx.http.send({ method: 'PUT', path: `${API}/issue/${key}`, body: { fields: { labels } } }));
    },
  );
}
