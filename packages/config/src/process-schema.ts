// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Schema of a declared process (PRC-1), of how a read operation pages (PRC-5) and of the run
 * settings. A process has no expression language: a step's arguments are literals and the closed
 * set of references (PRC-2), and a requirement uses four predicates of manifest checks.
 */
import { z } from 'zod';
import { id, openObject, operationId } from './upstream-schema.js';

const name = z.string().min(1).max(128);

/** The closed set of references (PRC-2): each a strict object, so nothing else is taken for one. */
const reference = z.union([
  z.strictObject({ input: name }),
  z.strictObject({ from: id, items: name }),
  z.strictObject({ from: id, value: name }),
  z.strictObject({ from: id, count: z.literal(true) }),
  z.strictObject({ from: id, targets: z.literal('written') }),
]);

const literal = z.union([z.string().max(4000), z.number(), z.boolean()]);

const predicate = z.union([
  z.strictObject({ present: reference }),
  z.strictObject({ absent: reference }),
  z.strictObject({ equals: z.tuple([reference, z.union([reference, z.strictObject({ value: literal.nullable() })])]) }),
  z.strictObject({ in: reference, values: z.array(literal).min(1).max(100) }),
]);

const requirement = z.strictObject({ code: operationId, require: z.array(predicate).min(1).max(20) });

/** A tree of literals; the loader finds the references in it (a mapping with exactly a reference's keys). */
type Template = null | string | number | boolean | Template[] | { [key: string]: Template };
const template: z.ZodType<Template> = z.lazy(() => z.union([z.null(), z.string().max(4000), z.number(), z.boolean(), z.array(template).max(1000), z.record(z.string().min(1).max(128), template)]));

const step = z.strictObject({
  id,
  /** The operation the step calls, by ID. */
  call: operationId,
  args: z.record(z.string().min(1).max(128), template).default({}),
  require: z.array(requirement).max(20).default([]),
  /** `auto`: submitted for approval as the starter when approval is required; never started unconfirmed (PRC-6). */
  submit: z.enum(['manual', 'auto']).default('manual'),
});

export const processSchema = z.strictObject({
  id: operationId,
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(2000).optional(),
  input_schema: openObject,
  steps: z.array(step).min(1).max(20),
});

/** PRC-5: `none` when the upstream answers the whole list at once; otherwise the page arguments, pages counted from 1. */
export const pagingSchema = z.union([
  z.literal('none'),
  z.strictObject({ page_arg: name, page_size_arg: name, page_size: z.number().int().min(1).max(1000).default(100) }),
]);

/** PRC-7: at most one document may set it. */
export const processRunsSchema = z.strictObject({ expire_after_hours: z.number().int().min(1).max(8760).optional() });

export const DEFAULT_RUN_EXPIRE_HOURS = 168;

export type ProcessConfig = z.output<typeof processSchema>;
export type PagingConfig = z.output<typeof pagingSchema>;
