// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The operation manifest (design phase 4 §3.1; OPS-2, OPS-3, OPS-4): its YAML schema,
 * conversion to the core `ManifestDefinition`, and the loader checks 1–7 that need
 * the registry (enabled read operations and their final input schemas).
 */
import {
  BUILTIN_EXCLUSION_REASONS,
  VERIFICATION_CODES,
  type CheckPredicate,
  type CheckRef,
  type ManifestCheck,
  type ManifestDefinition,
  type ManifestLookup,
  type ManifestLookupKey,
  type ManifestRead,
  type ManifestVerifyAfter,
  type ManifestTemplate,
  type RollbackStrategy,
} from '@mandate/core';
import { z } from 'zod';
import type { At, RegisteredOperation } from './registry.js';
import { propertiesOf, requiredOf } from './registry.js';
import { isMcpUpstream } from './mcp.js';
import { operationId } from './upstream-schema.js';

const name = z.string().min(1).max(128);
const literal = z.union([z.string().max(4000), z.number(), z.boolean()]);
/** Template values as in `upstream`, without `join`: core `ManifestTemplate` has none. */
const template = z.union([literal, z.strictObject({ arg: name, default: literal.optional() })]);
const templateMap = z.record(z.string().min(1).max(256), template).default({});

const rollback = z.discriminatedUnion('strategy', [
  z.strictObject({ strategy: z.literal('replay_previous_state') }),
  z.strictObject({ strategy: z.literal('none') }),
  z.strictObject({ strategy: z.literal('inverse_operation'), operation: operationId }),
]);

/** What a check predicate reads (CS-3, ADR 0072). */
const checkRef = z.union([
  z.strictObject({ after: name }),
  z.strictObject({ before: name }),
  z.strictObject({ record: name }),
  z.strictObject({ arg: name }),
  z.strictObject({ lookup: name, field: name }),
]);
/** A non-null literal of a check; `equals` also takes `null`. */
const checkLiteral = z.union([z.string().max(4000), z.number(), z.boolean()]);

/** The closed predicate set (CS-3): each a strict object with exactly one predicate key. */
const checkPredicate = z.union([
  z.strictObject({ present: checkRef }),
  z.strictObject({ absent: checkRef }),
  z.strictObject({ equals: z.tuple([checkRef, z.union([checkRef, z.strictObject({ value: checkLiteral.nullable() })])]) }),
  z.strictObject({ in: checkRef, values: z.array(checkLiteral).min(1).max(100) }),
  z.strictObject({ found: name }),
  z.strictObject({ not_found: name }),
]);

const builtinReasons: readonly string[] = BUILTIN_EXCLUSION_REASONS;

const manifestCheck = z.strictObject({
  /** The exclusion reason shown to approvers and counted in stats; a fixed node in presets. */
  code: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,62}$/, { abort: true })
    .refine((code) => !builtinReasons.includes(code), 'must not be a built-in exclusion reason')
    // A reason is a key of the stats object; `constructor` is the one prototype member the pattern admits.
    .refine((code) => !(code in Object.prototype), 'must not be a reserved name'),
  title: z.string().min(1).max(120).optional(),
  require: z.array(checkPredicate).min(1).max(10),
});

/** A lookup name: what the checks reference (OPS-7). */
const lookupName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}$/, { abort: true })
  // Names are keys of plain objects; `constructor` is the one prototype member the pattern admits.
  .refine((n) => !(n in Object.prototype), 'must not be a reserved name');

/** What a lookup is keyed by for one item (OPS-7, ADR 0072). */
const lookupKey = z.union([
  z.strictObject({ target: z.literal(true) }),
  z.strictObject({ after: name }),
  z.strictObject({ before: name }),
  z.strictObject({ record: name }),
]);

/** A read of an enabled read operation on any connection whose results feed the checks (OPS-7). */
const manifestLookup = z.strictObject({
  operation: operationId,
  ids_arg: name,
  key_field: name,
  key: lookupKey,
  fields: z.array(name).min(1).max(50),
  args: templateMap,
});

const verificationCodes: readonly string[] = VERIFICATION_CODES;

/** EXE-12: a verify check; its code is also not one of the fixed verification codes. */
const verifyCheck = manifestCheck.refine((c) => !verificationCodes.includes(c.code), { path: ['code'], message: 'must not be a fixed verification code' });

/** Looks at most this many times between `after_seconds` and `timeout_seconds` (EXE-12). */
const MAX_VERIFY_LOOKS = 1000;

/** The verify-after stage (EXE-12, ADR 0073): checks on the written items until they hold or time runs out. */
const verifyAfter = z
  .strictObject({
    after_seconds: z.number().int().min(0).max(86_400).default(0),
    every_seconds: z.number().int().min(10).max(3600).default(30),
    timeout_seconds: z.number().int().min(10).max(604_800).default(600),
    /** The stage's own namespace; each must be used by a verify check. */
    lookups: z
      .record(lookupName, manifestLookup)
      .refine((lookups) => Object.keys(lookups).length <= 5, 'must declare at most 5 lookups')
      .optional(),
    checks: z.array(verifyCheck).min(1).max(20),
  })
  .superRefine((v, ctx) => {
    if (v.timeout_seconds < v.after_seconds) ctx.addIssue({ code: 'custom', message: 'timeout_seconds must not be below after_seconds' });
    else if ((v.timeout_seconds - v.after_seconds) / v.every_seconds > MAX_VERIFY_LOOKS) {
      ctx.addIssue({ code: 'custom', message: `must allow at most ${MAX_VERIFY_LOOKS} looks: raise every_seconds or lower timeout_seconds` });
    }
  });

export const manifestSchema = z.strictObject({
  /** What the call does to its targets (OPS-2, ADR 0071); a fixed node in presets. */
  action: z.enum(['update', 'create', 'delete']).default('update'),
  id_field: name,
  ids_arg: name.optional(),
  /** The alternative to `records_arg`: one values object for every target (CS-2). */
  values_arg: name.optional(),
  /** The alternative to `values_arg`: an array of records, each with its own values (CS-2, ADR 0070). */
  records_arg: name.optional(),
  fields: z.array(name).min(1),
  required_fields: z.array(name).default([]),
  /** AUD-4: fields whose values the audit trail redacts; each must be one of fields. */
  sensitive_fields: z.array(name).default([]),
  scope_args: z.record(name, name).default({}),
  read_before: z.strictObject({ operation: operationId, ids_arg: name, args: templateMap }),
  selector: z
    .strictObject({
      operation: operationId,
      args: templateMap,
      page_arg: name,
      page_size_arg: name,
      page_size: z.number().int().min(1).max(1000).default(100),
    })
    .optional(),
  /** Write-time options (OPS-6): record fields the write carries over from the read-before value. */
  write: z.strictObject({ carry_fields: z.array(name).min(1) }).optional(),
  batch_size: z.number().int().min(1).max(1000).default(100),
  max_targets: z.number().int().min(1).max(100_000).default(10_000),
  /** Required: choosing a strategy is a deliberate act (OPS-3). */
  rollback,
  /** Preparation checks in order (CS-3, ADR 0072): the first failing one excludes the item with its code. */
  checks: z.array(manifestCheck).max(20).optional(),
  /** Lookups by name that the checks read (OPS-7, ADR 0072); each must be used by a check. */
  lookups: z
    .record(lookupName, manifestLookup)
    .refine((lookups) => Object.keys(lookups).length <= 5, 'must declare at most 5 lookups')
    .optional(),
  /** Confirm the written items after the last batch (EXE-12, ADR 0073). */
  verify_after: verifyAfter.optional(),
});

export type ManifestConfig = z.output<typeof manifestSchema>;
type TemplateConfig = z.output<typeof template>;

/** EXE-5: share of failed items above which execution stops. */
export const DEFAULT_FAILURE_THRESHOLD = 0.5;
/** EXE-9: items one workflow run handles before continuing as new. */
export const DEFAULT_ITEMS_PER_WORKFLOW_RUN = 2000;

/** EXE-8: hours after execution during which a change-set can be rolled back; 0 disables rollback. */
export const DEFAULT_ROLLBACK_WINDOW_HOURS = 168;

export const changesetsSchema = z.strictObject({
  expire_after_hours: z.number().min(1 / 60).max(2160).default(72),
  failure_threshold: z.number().gt(0).max(1).default(DEFAULT_FAILURE_THRESHOLD),
  items_per_workflow_run: z.number().int().min(100).max(1_000_000).default(DEFAULT_ITEMS_PER_WORKFLOW_RUN),
  rollback_window_hours: z.number().min(0).max(2160).default(DEFAULT_ROLLBACK_WINDOW_HOURS),
});

export const DEFAULT_EXPIRE_AFTER_HOURS = 72;

function toTemplates(args: Readonly<Record<string, TemplateConfig>>): Record<string, ManifestTemplate> {
  return Object.fromEntries(
    Object.entries(args).map(([key, value]): [string, ManifestTemplate] => [
      key,
      typeof value === 'object' ? { arg: value.arg, ...(value.default === undefined ? {} : { default: value.default }) } : value,
    ]),
  );
}

type CheckRefConfig = z.output<typeof checkRef>;
type CheckPredicateConfig = z.output<typeof checkPredicate>;

function toCheckRef(ref: CheckRefConfig): CheckRef {
  if ('after' in ref) return { after: ref.after };
  if ('before' in ref) return { before: ref.before };
  if ('record' in ref) return { record: ref.record };
  if ('arg' in ref) return { arg: ref.arg };
  return { lookup: ref.lookup, field: ref.field };
}

function toCheckPredicate(p: CheckPredicateConfig): CheckPredicate {
  if ('present' in p) return { present: toCheckRef(p.present) };
  if ('absent' in p) return { absent: toCheckRef(p.absent) };
  if ('equals' in p) {
    const [left, right] = p.equals;
    return { equals: [toCheckRef(left), 'value' in right ? { value: right.value } : toCheckRef(right)] };
  }
  if ('in' in p) return { in: toCheckRef(p.in), values: [...p.values] };
  if ('found' in p) return { found: p.found };
  return { not_found: p.not_found };
}

type CheckConfig = z.output<typeof manifestCheck>;

function toCheckList(checks: readonly CheckConfig[]): ManifestCheck[] {
  return checks.map((c) => ({ code: c.code, ...(c.title === undefined ? {} : { title: c.title }), require: c.require.map(toCheckPredicate) }));
}

function toChecks(checks: ManifestConfig['checks']): { checks?: ManifestCheck[] } {
  return checks === undefined ? {} : { checks: toCheckList(checks) };
}

type LookupConfig = z.output<typeof manifestLookup>;

function toLookupKey(key: LookupConfig['key']): ManifestLookupKey {
  if ('target' in key) return { target: true };
  if ('after' in key) return { after: key.after };
  if ('before' in key) return { before: key.before };
  return { record: key.record };
}

function toLookups(lookups: ManifestConfig['lookups']): { lookups?: Record<string, ManifestLookup> } {
  if (lookups === undefined) return {};
  return {
    lookups: Object.fromEntries(
      Object.entries(lookups).map(([lookupName, l]): [string, ManifestLookup] => [
        lookupName,
        { operation: l.operation, idsArg: l.ids_arg, keyField: l.key_field, key: toLookupKey(l.key), fields: [...l.fields], args: toTemplates(l.args) },
      ]),
    ),
  };
}

function toVerifyAfter(v: ManifestConfig['verify_after']): { verifyAfter?: ManifestVerifyAfter } {
  if (v === undefined) return {};
  return {
    verifyAfter: {
      afterSeconds: v.after_seconds,
      everySeconds: v.every_seconds,
      timeoutSeconds: v.timeout_seconds,
      checks: toCheckList(v.checks),
      ...toLookups(v.lookups),
    },
  };
}

export function toManifestDefinition(m: ManifestConfig): ManifestDefinition {
  const readBefore: ManifestRead & { idsArg: string } = { operation: m.read_before.operation, idsArg: m.read_before.ids_arg, args: toTemplates(m.read_before.args) };
  const strategy: RollbackStrategy = m.rollback.strategy === 'inverse_operation' ? { strategy: 'inverse_operation', operation: m.rollback.operation } : { strategy: m.rollback.strategy };
  return {
    ...(m.action === 'update' ? {} : { action: m.action }),
    idField: m.id_field,
    ...(m.ids_arg === undefined ? {} : { idsArg: m.ids_arg }),
    ...(m.values_arg === undefined ? {} : { valuesArg: m.values_arg }),
    ...(m.records_arg === undefined ? {} : { recordsArg: m.records_arg }),
    fields: [...m.fields],
    requiredFields: [...m.required_fields],
    scopeArgs: { ...m.scope_args },
    readBefore,
    ...(m.selector === undefined
      ? {}
      : {
          selector: {
            operation: m.selector.operation,
            args: toTemplates(m.selector.args),
            pageArg: m.selector.page_arg,
            pageSizeArg: m.selector.page_size_arg,
            pageSize: m.selector.page_size,
          },
        }),
    ...(m.write === undefined ? {} : { write: { carryFields: [...m.write.carry_fields] } }),
    batchSize: m.batch_size,
    maxTargets: m.max_targets,
    rollback: strategy,
    ...toChecks(m.checks),
    ...toLookups(m.lookups),
    ...toVerifyAfter(m.verify_after),
  };
}

function propertySchema(schema: Readonly<Record<string, unknown>>, key: string): Readonly<Record<string, unknown>> | undefined {
  const properties = schema.properties;
  if (typeof properties !== 'object' || properties === null) return undefined;
  const value: unknown = (properties as Record<string, unknown>)[key];
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** The `items.enum` of the read operation's field-list argument, when it declares one (check 6). */
function fieldEnum(read: RegisteredOperation): ReadonlySet<unknown> | undefined {
  const fieldsArg = read.definition.fieldsArg;
  if (fieldsArg === undefined) return undefined;
  const property = propertySchema(read.definition.inputSchema, fieldsArg);
  if (property?.type !== 'array') return undefined;
  const items = property.items;
  if (typeof items !== 'object' || items === null) return undefined;
  const values: unknown = (items as Record<string, unknown>).enum;
  return Array.isArray(values) ? new Set(values) : undefined;
}

/**
 * Check 3 for `records_arg` (ADR 0070): a required top-level array (no `prefixItems`) whose items are
 * closed objects (`properties` within `id_field` and `fields`, `additionalProperties: false`, no
 * `patternProperties`) that require `id_field`, typed string or integer; string for a create, whose
 * identifier is sent as the normalised string target ID (ADR 0071). Messages never quote
 * configuration values other than the id_field the create message names.
 */
function checkRecordsSchema(schema: Readonly<Record<string, unknown>>, manifest: ManifestConfig): string | undefined {
  const recordsArg = manifest.records_arg;
  if (recordsArg === undefined) return undefined;
  const records = propertySchema(schema, recordsArg);
  if (records?.type !== 'array') return 'must name a top-level array property of input_schema';
  if (!requiredOf(schema).has(recordsArg)) return 'must name a required property of input_schema';
  // Positional item schemas would let a record escape the closed items schema.
  if (records.prefixItems !== undefined) return 'must not declare prefixItems';
  const items = records.items;
  const item = typeof items === 'object' && items !== null ? (items as Record<string, unknown>) : undefined;
  const declared = item?.properties;
  if (item?.type !== 'object' || typeof declared !== 'object' || declared === null || item.additionalProperties !== false) {
    return 'must declare items as objects with properties and additionalProperties: false in input_schema';
  }
  // Keys matched by a pattern are not "additional": they would pass the schema and be dropped silently.
  if (item.patternProperties !== undefined) return 'must not declare patternProperties';
  const allowed = new Set([manifest.id_field, ...manifest.fields]);
  if (Object.keys(declared).some((k) => !allowed.has(k))) return 'declares item properties that are not id_field or in fields';
  if (!requiredOf(item).has(manifest.id_field)) return 'must require the id_field in the items of input_schema';
  const idType = (declared as Record<string, unknown>)[manifest.id_field];
  const type = typeof idType === 'object' && idType !== null ? (idType as Record<string, unknown>).type : undefined;
  if (type !== 'string' && type !== 'integer') return 'must type the id_field of the items as string or integer in input_schema';
  if (manifest.action === 'create' && type !== 'string') return `must type ${manifest.id_field} as string for action create`;
  return undefined;
}

function inverseMessage(wanted: 'create' | 'delete'): string {
  return wanted === 'delete'
    ? 'must name an enabled delete operation of the same connection with the same id_field'
    : 'must name an enabled create operation of the same connection whose manifest lists every field of this one';
}

/** Every reference of the checks with its path below `manifest`; `base` is where the checks sit (CS-3, EXE-12). */
function checkRefsOf(checks: readonly CheckConfig[] | undefined, base: readonly PropertyKey[]): { ref: CheckRefConfig; path: PropertyKey[] }[] {
  const out: { ref: CheckRefConfig; path: PropertyKey[] }[] = [];
  (checks ?? []).forEach((check, i) => {
    check.require.forEach((p, j) => {
      const at = [...base, 'checks', i, 'require', j];
      if ('present' in p) out.push({ ref: p.present, path: [...at, 'present'] });
      else if ('absent' in p) out.push({ ref: p.absent, path: [...at, 'absent'] });
      else if ('in' in p) out.push({ ref: p.in, path: [...at, 'in'] });
      else if ('equals' in p) {
        const [left, right] = p.equals;
        out.push({ ref: left, path: [...at, 'equals', 0] });
        if (!('value' in right)) out.push({ ref: right, path: [...at, 'equals', 1] });
      }
    });
  });
  return out;
}

/**
 * One list of checks with the lookups they read: the preparation checks (CS-3, OPS-7) or the
 * verify-after checks (EXE-12), each with its own lookup namespace.
 */
interface CheckSet {
  /** Where the set sits below `manifest`: nothing, or `verify_after`. */
  readonly base: readonly PropertyKey[];
  readonly checks: readonly CheckConfig[] | undefined;
  readonly lookups: Readonly<Record<string, LookupConfig>> | undefined;
  /** A verify check reads the record as it is now, whatever the action (EXE-12). */
  readonly verify: boolean;
}

function checkSetsOf(manifest: ManifestConfig): CheckSet[] {
  const sets: CheckSet[] = [{ base: [], checks: manifest.checks, lookups: manifest.lookups, verify: false }];
  if (manifest.verify_after !== undefined) {
    sets.push({ base: ['verify_after'], checks: manifest.verify_after.checks, lookups: manifest.verify_after.lookups, verify: true });
  }
  return sets;
}

/**
 * The cross-checks of a set of checks and lookups that need no registry (CS-3, OPS-7, EXE-12):
 * unique codes, `after` and `before` within `fields`, every lookup reference declared and naming one
 * of its `fields`, and every lookup used by a check. Messages never quote configuration values.
 */
function checkChecks(manifest: ManifestConfig, set: CheckSet, mAt: (sub: readonly PropertyKey[], message: string) => void): void {
  const { base } = set;
  const lookups = set.lookups ?? {};
  // Own keys only: a name such as `constructor` must not resolve through Object.prototype.
  const declared = (lookupName: string): LookupConfig | undefined => (Object.hasOwn(lookups, lookupName) ? lookups[lookupName] : undefined);
  const used = new Set<string>();
  const seen = new Set<string>();
  // One code, one meaning per operation: a verify code differs from the preparation codes (EXE-12).
  const preparationCodes = new Set(set.verify ? (manifest.checks ?? []).map((c) => c.code) : []);
  (set.checks ?? []).forEach((check, i) => {
    if (seen.has(check.code)) mAt([...base, 'checks', i, 'code'], 'must be unique among the checks');
    else if (preparationCodes.has(check.code)) mAt([...base, 'checks', i, 'code'], 'must not be a code of the preparation checks');
    seen.add(check.code);
    check.require.forEach((p, j) => {
      const named = 'found' in p ? { key: 'found', lookup: p.found } : 'not_found' in p ? { key: 'not_found', lookup: p.not_found } : undefined;
      if (named === undefined) return;
      used.add(named.lookup);
      if (declared(named.lookup) === undefined) mAt([...base, 'checks', i, 'require', j, named.key], 'is not a declared lookup');
    });
  });
  const action = manifest.action;
  // A create has no current record (no `before`, no `record`); a delete has no `after` (CS-3, OPS-7).
  // A verify check reads the record as it is now, which exists or not whatever the action (EXE-12).
  const unavailable = (side: 'after' | 'before' | 'record'): boolean =>
    side === 'record' && set.verify ? false : action === 'create' ? side === 'before' || side === 'record' : action === 'delete' && side === 'after';
  const notAvailable = `is not available for action ${action}`;
  for (const { ref, path } of checkRefsOf(set.checks, base)) {
    if ('after' in ref && unavailable('after')) mAt([...path, 'after'], notAvailable);
    else if ('after' in ref && !manifest.fields.includes(ref.after)) mAt([...path, 'after'], 'must be one of fields');
    if ('before' in ref && unavailable('before')) mAt([...path, 'before'], notAvailable);
    else if ('before' in ref && !manifest.fields.includes(ref.before)) mAt([...path, 'before'], 'must be one of fields');
    if ('record' in ref && unavailable('record')) mAt([...path, 'record'], notAvailable);
    if ('lookup' in ref) {
      used.add(ref.lookup);
      const lookup = declared(ref.lookup);
      if (lookup === undefined) mAt([...path, 'lookup'], 'is not a declared lookup');
      else if (!lookup.fields.includes(ref.field)) mAt([...path, 'field'], 'must be one of the fields of the lookup');
    }
  }
  for (const [lookupName, lookup] of Object.entries(lookups)) {
    if (!used.has(lookupName)) mAt([...base, 'lookups', lookupName], 'is not used by any check');
    const key = lookup.key;
    const keyAt = [...base, 'lookups', lookupName, 'key'];
    if ('after' in key && unavailable('after')) mAt([...keyAt, 'after'], notAvailable);
    else if ('after' in key && !manifest.fields.includes(key.after)) mAt([...keyAt, 'after'], 'must be one of fields');
    if ('before' in key && unavailable('before')) mAt([...keyAt, 'before'], notAvailable);
    else if ('before' in key && !manifest.fields.includes(key.before)) mAt([...keyAt, 'before'], 'must be one of fields');
    if ('record' in key && unavailable('record')) mAt([...keyAt, 'record'], notAvailable);
  }
}

export interface ManifestCheckInput {
  readonly all: ReadonlyMap<string, RegisteredOperation>;
  /** A bound preset failed to load, so an unknown operation ID may be one of its operations. */
  readonly operationsIncomplete: boolean;
  readonly at: At;
}

/**
 * Loader checks 1–7 of design §3.1. Check 1 (presence by risk class) applies to every
 * operation; the cross-checks apply to enabled operations only.
 */
export function checkManifests(input: ManifestCheckInput): void {
  const { all, at } = input;
  for (const op of all.values()) {
    const { value, source, path } = op.located;
    // An MCP-backed operation carries no manifest; the registry already refused one (ADR 0050 decision 7).
    if (isMcpUpstream(value.upstream)) continue;
    const manifest = value.manifest;
    const mAt = (sub: readonly PropertyKey[], message: string): void => {
      at(source, [...path, 'manifest', ...sub], message);
    };

    // Check 1: write requires a manifest; destructive may have one; read and write_opaque must not.
    if (manifest === undefined) {
      if (value.risk === 'write') mAt([], 'is required for a write operation');
      continue;
    }
    if (value.risk === 'read' || value.risk === 'write_opaque') {
      mAt([], `is not allowed on a ${value.risk} operation`);
      continue;
    }
    const action = manifest.action;
    // The one place that decides how the values arrive; a delete takes none.
    if (action === 'delete') {
      if (manifest.values_arg !== undefined) mAt(['values_arg'], 'is not allowed with action delete');
      if (manifest.records_arg !== undefined) mAt(['records_arg'], 'is not allowed with action delete');
      if (value.fields_arg !== undefined) at(source, [...path, 'fields_arg'], 'is not allowed with action delete');
      if (value.risk !== 'destructive') mAt(['action'], 'action delete needs risk destructive');
      if (manifest.ids_arg === undefined && manifest.selector === undefined) mAt([], 'must declare ids_arg, selector or both');
    } else if ((manifest.values_arg === undefined) === (manifest.records_arg === undefined)) {
      mAt([], 'must declare exactly one of values_arg and records_arg');
    }
    if (action === 'create') {
      if (manifest.records_arg === undefined) mAt(['action'], 'action create needs records_arg');
      if (manifest.write !== undefined) mAt(['write'], 'is not allowed with action create');
      // The scope is checked against the new record's own values (ADR 0071).
      for (const [arg, field] of Object.entries(manifest.scope_args)) {
        if (!manifest.fields.includes(field)) mAt(['scope_args', arg], 'must be one of fields for action create');
      }
      // Required fields are checked against the new record's values, which hold only `fields`.
      manifest.required_fields.forEach((f, index) => {
        if (!manifest.fields.includes(f)) mAt(['required_fields', index], 'must be one of fields for action create');
      });
    }
    if (manifest.records_arg !== undefined) {
      // A record's identifier names its target; as a value it would be dropped (CS-2, ADR 0070).
      manifest.fields.forEach((f, index) => {
        if (f === manifest.id_field) mAt(['fields', index], 'must not be the id_field');
      });
    }
    if (action !== 'update' && manifest.rollback.strategy === 'replay_previous_state') {
      mAt(['rollback', 'strategy'], `is not available for action ${action}`);
    }
    const valuesKey = manifest.records_arg === undefined ? 'values_arg' : 'records_arg';
    if (action === 'delete') {
      // Reported above; the targets of a delete come from ids_arg or the selector.
    } else if (manifest.records_arg !== undefined) {
      // The records name the targets (CS-2, ADR 0070).
      if (manifest.ids_arg !== undefined) mAt(['ids_arg'], 'is not allowed with records_arg');
      if (manifest.selector !== undefined) mAt(['selector'], 'is not allowed with records_arg');
    } else if (manifest.values_arg !== undefined && manifest.ids_arg === undefined && manifest.selector === undefined) {
      mAt([], 'must declare ids_arg, selector or both');
    }
    if (action !== 'delete' && value.fields_arg !== undefined && value.fields_arg !== (manifest.records_arg ?? manifest.values_arg)) {
      at(source, [...path, 'fields_arg'], `must equal manifest.${valuesKey}`);
    }
    manifest.sensitive_fields.forEach((f, index) => {
      if (!manifest.fields.includes(f)) mAt(['sensitive_fields', index], 'must be one of fields');
    });
    const sets = checkSetsOf(manifest);
    for (const set of sets) checkChecks(manifest, set, mAt);
    if (!op.enabled) continue;

    const schema = op.definition.inputSchema;
    const writeProps = propertiesOf(schema);

    // Check 3 (write side).
    if (op.schemaKnown) {
      if (manifest.ids_arg !== undefined) {
        const ids = propertySchema(schema, manifest.ids_arg);
        const items = ids?.items;
        const itemType = typeof items === 'object' && items !== null ? (items as Record<string, unknown>).type : undefined;
        // Target IDs are compared as strings: only string or integer items convert without loss.
        if (ids?.type !== 'array' || (itemType !== 'string' && itemType !== 'integer')) {
          mAt(['ids_arg'], 'must name a top-level array property of input_schema whose items are strings or integers');
        }
      }
      // Declaring both or neither is reported once above; the schema checks follow what is declared.
      if (manifest.records_arg !== undefined && action !== 'delete') {
        const recordsIssue = checkRecordsSchema(schema, manifest);
        if (recordsIssue !== undefined) mAt(['records_arg'], recordsIssue);
      }
      const valuesArg = action === 'delete' ? undefined : manifest.values_arg;
      const values = valuesArg === undefined ? undefined : propertySchema(schema, valuesArg);
      if (valuesArg === undefined) {
        // No values object to check.
      } else if (values?.type !== 'object') mAt(['values_arg'], 'must name a top-level object property of input_schema');
      else if (!requiredOf(schema).has(valuesArg)) mAt(['values_arg'], 'must name a required property of input_schema');
      else {
        const declared = values.properties;
        // Keys outside fields would be dropped silently; the schema must refuse them instead.
        if (typeof declared !== 'object' || declared === null || values.additionalProperties !== false) {
          mAt(['values_arg'], 'must declare properties and additionalProperties: false in input_schema');
        } else if (values.patternProperties !== undefined) {
          mAt(['values_arg'], 'must not declare patternProperties');
        } else {
          const fields = new Set(manifest.fields);
          const outside = Object.keys(declared).filter((k) => !fields.has(k));
          if (outside.length > 0) mAt(['values_arg'], 'declares properties that are not in fields');
        }
      }
      // Check 4 (write side): scope arguments are write arguments.
      for (const arg of Object.keys(manifest.scope_args)) {
        if (!writeProps.has(arg)) mAt(['scope_args', arg], 'is not a property of input_schema');
      }
      // CS-3: a check reads call arguments the schema declares.
      for (const set of sets) {
        for (const { ref, path } of checkRefsOf(set.checks, set.base)) {
          if ('arg' in ref && !writeProps.has(ref.arg)) mAt([...path, 'arg'], 'is not a property of input_schema');
        }
      }
    }

    // Checks 2, 4, 5 and 6 for each read.
    const resolveRead = (sub: 'read_before' | 'selector', target: string): RegisteredOperation | undefined => {
      const read = all.get(target);
      if (read === undefined) {
        if (!input.operationsIncomplete) mAt([sub, 'operation'], 'must name an enabled read operation');
        return undefined;
      }
      if (!read.enabled || read.definition.risk !== 'read') mAt([sub, 'operation'], 'must name an enabled read operation');
      else if (read.definition.connection !== op.definition.connection) mAt([sub, 'operation'], 'must name an operation of the same connection');
      else if (read.definition.fieldsArg === undefined) mAt([sub, 'operation'], 'must name an operation with fields_arg');
      else return read;
      return undefined;
    };
    // A read filtered by scope answers "not found" for a record of another scope. The read_before of a
    // create or delete decides existence, so it reads without the scope filter and the platform checks
    // the scope on the record itself (OPS-2, CS-7, ADR 0071). A selector only proposes targets: it is scoped.
    const unscopedRead = (sub: 'read_before' | 'selector'): boolean => sub === 'read_before' && action !== 'update';
    const checkArgs = (sub: 'read_before' | 'selector', args: Readonly<Record<string, TemplateConfig>>, read: RegisteredOperation | undefined): void => {
      const referenced = new Set<string>();
      for (const [key, tpl] of Object.entries(args)) {
        if (typeof tpl === 'object') {
          referenced.add(tpl.arg);
          if (op.schemaKnown && !writeProps.has(tpl.arg)) mAt([sub, 'args', key, 'arg'], 'names an argument that is not in input_schema');
          if (unscopedRead(sub) && Object.hasOwn(manifest.scope_args, tpl.arg)) {
            mAt([sub, 'args', key], `must not pass scope argument ${tpl.arg} for action ${action}: existence is read without the scope filter`);
          }
        }
        if (read?.schemaKnown === true && !propertiesOf(read.definition.inputSchema).has(key)) {
          mAt([sub, 'args', key], `is not an argument of operation ${read.definition.id}`);
        }
      }
      if (unscopedRead(sub)) return;
      for (const arg of Object.keys(manifest.scope_args)) {
        if (!referenced.has(arg)) mAt([sub, 'args'], `must pass scope argument ${arg} as { arg: ${arg} }`);
      }
    };

    const rb = manifest.read_before;
    const read = resolveRead('read_before', rb.operation);
    checkArgs('read_before', rb.args, read);
    if (read?.schemaKnown === true) {
      const ids = propertySchema(read.definition.inputSchema, rb.ids_arg);
      const items = ids?.items;
      const itemType = typeof items === 'object' && items !== null ? (items as Record<string, unknown>).type : undefined;
      if (ids?.type !== 'array') mAt(['read_before', 'ids_arg'], `must name an array property of operation ${read.definition.id}`);
      // Core passes target IDs to the read as strings; items without a type stay accepted.
      else if (itemType !== undefined && itemType !== 'string') mAt(['read_before', 'ids_arg'], 'must be an array of strings: target IDs are passed as strings');
      else if (typeof ids.maxItems === 'number' && ids.maxItems < manifest.batch_size) {
        mAt(['batch_size'], `exceeds the maxItems of read_before.ids_arg in operation ${read.definition.id}`);
      }
      const known = fieldEnum(read);
      if (known !== undefined) {
        const notReturned = `is not a field operation ${read.definition.id} can return`;
        if (!known.has(manifest.id_field)) mAt(['id_field'], notReturned);
        manifest.fields.forEach((f, index) => {
          if (!known.has(f)) mAt(['fields', index], notReturned);
        });
        manifest.required_fields.forEach((f, index) => {
          if (!known.has(f)) mAt(['required_fields', index], notReturned);
        });
        for (const [arg, field] of Object.entries(manifest.scope_args)) {
          if (!known.has(field)) mAt(['scope_args', arg], notReturned);
        }
        // CS-3: the current-record fields of the checks are added to this read.
        // OPS-7: so are the record fields that key a lookup. EXE-12: and those of the verify checks.
        for (const set of sets) {
          for (const { ref, path } of checkRefsOf(set.checks, set.base)) {
            if ('record' in ref && !known.has(ref.record)) mAt([...path, 'record'], notReturned);
          }
          for (const [lookupName, lookup] of Object.entries(set.lookups ?? {})) {
            if ('record' in lookup.key && !known.has(lookup.key.record)) mAt([...set.base, 'lookups', lookupName, 'key', 'record'], notReturned);
          }
        }
      }
    }

    const carry = manifest.write?.carry_fields ?? [];
    carry.forEach((f, index) => {
      if (manifest.fields.includes(f)) mAt(['write', 'carry_fields', index], 'must not be one of fields');
    });
    if (read?.schemaKnown === true) {
      const known = fieldEnum(read);
      if (known !== undefined) {
        carry.forEach((f, index) => {
          if (!known.has(f)) mAt(['write', 'carry_fields', index], `is not a field operation ${read.definition.id} can return`);
        });
      }
    }

    // OPS-7: a lookup reads an enabled read operation with fields_arg on any connection; EXE-12: the
    // verify lookups obey the same rules.
    const declaredLookups = sets.flatMap(({ base, lookups }) => Object.entries(lookups ?? {}).map(([lookupName, lookup]) => ({ base, lookupName, lookup })));
    for (const { base, lookupName, lookup } of declaredLookups) {
      const lAt = (sub: readonly PropertyKey[], message: string): void => {
        mAt([...base, 'lookups', lookupName, ...sub], message);
      };
      const target = all.get(lookup.operation);
      let lookupRead: RegisteredOperation | undefined;
      if (target === undefined) {
        if (!input.operationsIncomplete) lAt(['operation'], 'must name an enabled read operation');
      } else if (!target.enabled || target.definition.risk !== 'read') lAt(['operation'], 'must name an enabled read operation');
      else if (target.definition.fieldsArg === undefined) lAt(['operation'], 'must name an operation with fields_arg');
      else lookupRead = target;
      for (const [key, tpl] of Object.entries(lookup.args)) {
        if (typeof tpl === 'object' && op.schemaKnown && !writeProps.has(tpl.arg)) lAt(['args', key, 'arg'], 'names an argument that is not in input_schema');
        if (lookupRead?.schemaKnown === true && !propertiesOf(lookupRead.definition.inputSchema).has(key)) {
          lAt(['args', key], `is not an argument of operation ${lookupRead.definition.id}`);
        }
      }
      if (lookupRead?.schemaKnown !== true) continue;
      const lookupId = lookupRead.definition.id;
      const ids = propertySchema(lookupRead.definition.inputSchema, lookup.ids_arg);
      const items = ids?.items;
      const itemType = typeof items === 'object' && items !== null ? (items as Record<string, unknown>).type : undefined;
      if (ids?.type !== 'array') lAt(['ids_arg'], `must name an array property of operation ${lookupId}`);
      else if (itemType !== undefined && itemType !== 'string') lAt(['ids_arg'], 'must be an array of strings: lookup keys are passed as strings');
      // The keys of one read chunk (batch_size items) are read in one request.
      else if (typeof ids.maxItems === 'number' && ids.maxItems < manifest.batch_size) {
        mAt(['batch_size'], `exceeds the maxItems of a lookup's ids_arg in operation ${lookupId}`);
      }
      const known = fieldEnum(lookupRead);
      if (known !== undefined) {
        const notReturned = `is not a field operation ${lookupId} can return`;
        if (!known.has(lookup.key_field)) lAt(['key_field'], notReturned);
        lookup.fields.forEach((f, index) => {
          if (!known.has(f)) lAt(['fields', index], notReturned);
        });
      }
    }

    const selector = manifest.selector;
    if (selector !== undefined) {
      const sel = resolveRead('selector', selector.operation);
      checkArgs('selector', selector.args, sel);
      // ADR 0099: the selector walk counts pages and ends by their number and the total; it follows no cursor.
      const selPaging = sel?.located.value.paging;
      if (typeof selPaging === 'object' && 'cursor_arg' in selPaging) mAt(['selector', 'operation'], 'must not name an operation that pages by cursor: a selector asks for pages by number');
      if (sel?.schemaKnown === true) {
        const selProps = propertiesOf(sel.definition.inputSchema);
        if (!selProps.has(selector.page_arg)) mAt(['selector', 'page_arg'], `is not an argument of operation ${sel.definition.id}`);
        if (!selProps.has(selector.page_size_arg)) mAt(['selector', 'page_size_arg'], `is not an argument of operation ${sel.definition.id}`);
        // The selector is asked for the ID field only.
        const known = fieldEnum(sel);
        if (known !== undefined && !known.has(manifest.id_field)) mAt(['id_field'], `is not a field operation ${sel.definition.id} can return`);
      }
    }

    // Check 7: the inverse is an enabled write operation on the same connection. A create is undone by
    // a delete (destructive) with the same id_field, a delete by a create covering its fields (ADR 0071).
    if (manifest.rollback.strategy === 'inverse_operation') {
      const inverse = all.get(manifest.rollback.operation);
      const wanted = action === 'create' ? 'delete' : action === 'delete' ? 'create' : undefined;
      if (inverse === undefined) {
        if (!input.operationsIncomplete) mAt(['rollback', 'operation'], wanted === undefined ? 'must name an enabled write operation' : inverseMessage(wanted));
      } else if (wanted !== undefined) {
        const inverseManifest = inverse.located.value.manifest;
        const inverseAction = inverseManifest?.action ?? 'update';
        const covers = inverseManifest !== undefined && manifest.fields.every((f) => inverseManifest.fields.includes(f));
        const matches =
          inverse.enabled &&
          inverse.definition.connection === op.definition.connection &&
          inverseManifest !== undefined &&
          inverseAction === wanted &&
          (wanted === 'delete' ? inverse.definition.risk === 'destructive' && inverseManifest.id_field === manifest.id_field : inverse.definition.risk === 'write' && inverseManifest.id_field === manifest.id_field && covers);
        if (!matches) mAt(['rollback', 'operation'], inverseMessage(wanted));
        // The rollback writes with this create's manifest, which carries nothing (EXE-8, ADR 0071).
        else if (wanted === 'delete' && inverseManifest.write !== undefined) {
          mAt(['rollback', 'operation'], 'must name a delete operation without write.carry_fields: a rollback sends the identifier only');
        }
      } else if ((inverse.located.value.manifest?.action ?? 'update') !== 'update') {
        // A create or delete writes records of another shape: it undoes only its own action (ADR 0071).
        mAt(['rollback', 'operation'], 'must name an update operation');
      } else if (!inverse.enabled || inverse.definition.risk !== 'write') mAt(['rollback', 'operation'], 'must name an enabled write operation');
      else if (inverse.definition.connection !== op.definition.connection) mAt(['rollback', 'operation'], 'must name an operation of the same connection');
      else {
        const inverseManifest = inverse.located.value.manifest;
        if (inverseManifest !== undefined) {
          if (inverseManifest.id_field !== manifest.id_field) mAt(['rollback', 'operation'], 'must name an operation with the same id_field');
          else if (!manifest.fields.every((f) => inverseManifest.fields.includes(f))) mAt(['rollback', 'operation'], 'must name an operation whose manifest lists every field of this one');
        }
      }
    }
  }
}
