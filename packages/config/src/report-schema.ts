// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Schema of a declared report (RPT-1): sources over read operations or over the installation's own
 * record (RPT-7), and blocks from a closed set.
 */
import { z } from 'zod';
import { literalSchema, nameSchema, templateSchema } from './process-schema.js';
import { id, openObject, operationId } from './upstream-schema.js';

/** In a block's `where`: a field of the record, or a report input. */
const operand = z.union([z.strictObject({ record: nameSchema }), z.strictObject({ input: nameSchema })]);
const where = z
  .array(
    z.union([
      z.strictObject({ present: operand }),
      z.strictObject({ absent: operand }),
      z.strictObject({ equals: z.tuple([operand, z.union([operand, z.strictObject({ value: literalSchema.nullable() })])]) }),
      z.strictObject({ in: operand, values: z.array(literalSchema).min(1).max(100) }),
    ]),
  )
  .max(20)
  .default([]);

const title = z.string().min(1).max(200);

const callSource = z.strictObject({
  id,
  /** A read operation, by ID. */
  call: operationId,
  args: z.record(z.string().min(1).max(128), templateSchema).default({}),
  max_records: z.number().int().min(1).max(5000).default(5000),
});

/** A date or an instant as text (the loader says whether it is one), or a report input that carries one. */
const bound = z.union([z.string().min(1).max(40), z.strictObject({ input: nameSchema })]);

/** RPT-7: the change-sets or the approval decisions of a window, from the installation's own tables. */
const recordsSource = z.strictObject({
  id,
  records: z.enum(['changesets', 'approvals']),
  /** `from` inclusive, `to` exclusive; at most 366 days. */
  window: z.strictObject({ from: bound, to: bound }),
  max_records: z.number().int().min(1).max(50_000).default(50_000),
});

/** A source is one or the other: a mapping with `call` or with `records`. */
const source = z.union([callSource, recordsSource]);

/** Each block is a mapping with exactly one key: its kind. */
const block = z.union([
  z.strictObject({ stat: z.union([z.strictObject({ title, source: id, count: z.literal(true), where }), z.strictObject({ title, source: id, sum: nameSchema, where }), z.strictObject({ title, source: id, avg: nameSchema, where })]) }),
  z.strictObject({ bars: z.strictObject({ title, source: id, count_by: nameSchema, where }) }),
  z.strictObject({ table: z.strictObject({ title, source: id, columns: z.array(nameSchema).min(1).max(20), where }) }),
]);

export const reportSchema = z.strictObject({
  id: operationId,
  title,
  description: z.string().min(1).max(2000).optional(),
  input_schema: openObject,
  sources: z.array(source).min(1).max(5),
  blocks: z.array(block).min(1).max(12),
});

export type ReportConfig = z.output<typeof reportSchema>;
