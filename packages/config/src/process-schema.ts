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
export { name as nameSchema };

/** The closed set of references (PRC-2): each a strict object, so nothing else is taken for one. */
const reference = z.union([
  z.strictObject({ input: name }),
  z.strictObject({ from: id, items: name }),
  z.strictObject({ from: id, value: name }),
  z.strictObject({ from: id, count: z.literal(true) }),
  z.strictObject({ from: id, targets: z.literal('written') }),
]);

const literal = z.union([z.string().max(4000), z.number(), z.boolean()]);
export { literal as literalSchema };

const predicate = z.union([
  z.strictObject({ present: reference }),
  z.strictObject({ absent: reference }),
  z.strictObject({ equals: z.tuple([reference, z.union([reference, z.strictObject({ value: literal.nullable() })])]) }),
  z.strictObject({ in: reference, values: z.array(literal).min(1).max(100) }),
  /** The value is one of a field over the items of an earlier list read. */
  z.strictObject({ in: reference, of: z.strictObject({ from: id, items: name }) }),
]);

const requirement = z.strictObject({ code: operationId, require: z.array(predicate).min(1).max(20) });

/** PRC-12: in the condition of a `wait_until` step, `{ record: <field> }` is a field of the record the step reads. */
const recordReference = z.strictObject({ record: name });
const conditionOperand = z.union([recordReference, reference]);
const condition = z.union([
  z.strictObject({ present: conditionOperand }),
  z.strictObject({ absent: conditionOperand }),
  z.strictObject({ equals: z.tuple([conditionOperand, z.union([conditionOperand, z.strictObject({ value: literal.nullable() })])]) }),
  z.strictObject({ in: conditionOperand, values: z.array(literal).min(1).max(100) }),
]);

/** Thirty days: the longest a step waits. */
export const MAX_WAIT_SECONDS = 2_592_000;

/** A tree of literals; the loader finds the references in it (a mapping with exactly a reference's keys). */
type Template = null | string | number | boolean | Template[] | { [key: string]: Template };
export { template as templateSchema };
const template: z.ZodType<Template> = z.lazy(() => z.union([z.null(), z.string().max(4000), z.number(), z.boolean(), z.array(template).max(1000), z.record(z.string().min(1).max(128), template)]));

const callStep = z.strictObject({
  id,
  /** The operation the step calls, by ID. */
  call: operationId,
  args: z.record(z.string().min(1).max(128), template).default({}),
  require: z.array(requirement).max(20).default([]),
  /** `auto`: submitted for approval as the starter when approval is required; never started unconfirmed (PRC-6). */
  submit: z.enum(['manual', 'auto']).default('manual'),
});

/** PRC-11: the run waits this long, then goes on. */
const timerStep = z.strictObject({ id, wait: z.strictObject({ seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS) }) });

/** PRC-12: the run repeats a read of one record until the condition holds, or stops at the timeout. */
const pollStep = z.strictObject({
  id,
  wait_until: z.strictObject({
    call: operationId,
    args: z.record(z.string().min(1).max(128), template).default({}),
    require: z.array(condition).min(1).max(20),
    every_seconds: z.number().int().min(60).max(86_400).default(300),
    timeout_seconds: z.number().int().min(60).max(MAX_WAIT_SECONDS),
  }),
});

const step = z.union([callStep, timerStep, pollStep]);

/**
 * TRG-1: a process starts by itself on a schedule, as a declared service account. The input is
 * literals only. (A signed event route is not part of this version.)
 */
const triggerShape = {
  id,
  schedule: z.strictObject({ cron: z.string().min(9).max(100), timezone: z.string().min(1).max(64).default('UTC') }),
  /** The `client_id` of a service account of `service_accounts`. */
  as: z.string().min(1).max(255),
  input: z.record(z.string().min(1).max(128), z.union([literal, z.array(literal).max(100)])).default({}),
};
const trigger = z.strictObject(triggerShape);
export type TriggerConfig = z.infer<typeof trigger>;

/**
 * EXT-7: a trigger an installation declares on the `presets` entry of a package, for a process the
 * package holds. `process` is the ID the installation gave it (after `id_prefix`).
 */
export const packagedTriggerSchema = z.strictObject({ ...triggerShape, process: operationId });

export const processSchema = z.strictObject({
  id: operationId,
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(2000).optional(),
  input_schema: openObject,
  steps: z.array(step).min(1).max(20),
  triggers: z.array(trigger).max(10).optional(),
});

/**
 * PRC-5: `none` when the upstream answers the whole list at once; otherwise the page arguments, pages
 * counted from 1, or the argument that takes the cursor the page before answered (ADR 0099).
 */
export const pagingSchema = z.union([
  z.literal('none'),
  z.strictObject({ page_arg: name, page_size_arg: name, page_size: z.number().int().min(1).max(1000).default(100) }),
  z.strictObject({ cursor_arg: name, page_size_arg: name, page_size: z.number().int().min(1).max(1000).default(100) }),
]);

/** PRC-7: at most one document may set it. */
export const processRunsSchema = z.strictObject({ expire_after_hours: z.number().int().min(1).max(8760).optional() });

export const DEFAULT_RUN_EXPIRE_HOURS = 168;

export type ProcessConfig = z.output<typeof processSchema>;
export type PagingConfig = z.output<typeof pagingSchema>;
