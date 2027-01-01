// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The loader pass for declared processes (PRC-1, PRC-2, PRC-3) and operation paging (PRC-5).
 * Everything a run could trip over that the configuration alone can tell is refused here:
 * a call of an undefined operation, a reference to a step that is not before this one or is of
 * the wrong kind, a list taken from a read that does not say how it pages, a field the read
 * does not request, an input the process does not declare.
 */
import { asReference, type ArgTemplate, type ProcessDefinition, type ProcessPredicate, type ProcessReference, type ProcessStep, type TriggerDefinition } from '@mandate/core';
import type { ArgumentValidator } from './argument-validators.js';
import { DEFAULT_RUN_EXPIRE_HOURS, type PagingConfig, type ProcessConfig, type TriggerConfig } from './process-schema.js';
import { instructionWarning } from './tool-warnings.js';
import { closedFieldNames, propertiesOf, type RegisteredOperation } from './registry.js';
import { pathToString } from './issues.js';
import { isMcpUpstream } from './mcp.js';
import type { Located } from './registry.js';
import { isCodeUpstream } from './upstream-schema.js';
import type { SourceDocument } from './yaml-source.js';

/** How a read operation pages (PRC-5): the whole list at once, page numbers from 1, or a cursor each page answers for the next. */
export type OperationPaging =
  | 'none'
  | { readonly pageArg: string; readonly pageSizeArg: string; readonly pageSize: number }
  | { readonly cursorArg: string; readonly pageSizeArg: string; readonly pageSize: number };

/** PRC-5: whether an operation pages by a cursor (ADR 0099). */
export function isCursorPaging(paging: OperationPaging | undefined): paging is { readonly cursorArg: string; readonly pageSizeArg: string; readonly pageSize: number } {
  return typeof paging === 'object' && 'cursorArg' in paging;
}

export interface ProcessRunSettings {
  readonly expireAfterHours: number;
}

type At = (source: SourceDocument, path: readonly PropertyKey[], message: string) => void;

export interface ProcessPassInput {
  readonly processes: readonly Located<ProcessConfig>[];
  readonly roles: readonly Located<{ readonly id: string; readonly grants: readonly { readonly operation: string }[]; readonly processes?: readonly string[] | undefined }>[];
  /** Every operation by ID, disabled ones included. */
  readonly operations: ReadonlyMap<string, RegisteredOperation>;
  /** A bound preset failed to load, so an unknown operation ID may be one of its operations. */
  readonly operationsIncomplete: boolean;
  /** EXT-4: a package's processes failed to load, so an unknown process ID may be one of them. */
  readonly idsIncomplete?: boolean;
  /** EXT-7: triggers a `presets` entry declares for a process of its package, by the process's ID. */
  readonly packagedTriggers?: ReadonlyMap<string, readonly Located<TriggerConfig>[]>;
  /** TRG-1: the declared service accounts, by client ID. */
  readonly serviceAccounts: ReadonlyMap<string, { readonly role: string }>;
  /** NFR-18: names of built-in tools a minor version added; an ID that has one loads with this warning. */
  readonly added?: { readonly names: ReadonlySet<string>; readonly message: string };
  /** Names of the platform's own tools. */
  readonly reserved: ReadonlySet<string>;
  readonly compile: (schema: Readonly<Record<string, unknown>>) => ArgumentValidator;
  readonly at: At;
  /** ADR 0085: a remark that does not refuse the load. */
  readonly warn: At;
}

export interface ProcessPassResult {
  readonly processes: ReadonlyMap<string, ProcessDefinition>;
  readonly processValidators: ReadonlyMap<string, ArgumentValidator>;
  /** Role ID → the processes it may start. */
  readonly processGrants: ReadonlyMap<string, ReadonlySet<string>>;
  readonly paging: ReadonlyMap<string, OperationPaging>;
  /** TRG-1: trigger ID → trigger, of every process. */
  readonly triggers: ReadonlyMap<string, TriggerDefinition>;
}

const CRON_RANGES: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

/** Five fields of numbers, `*`, lists, ranges and steps, each number inside its field's range. No names, no seconds. */
export function validCron(cron: string): boolean {
  const fields = cron.split(' ');
  if (fields.length !== 5) return false;
  return fields.every((field, index) => {
    const [min, max] = CRON_RANGES[index] ?? [0, 0];
    const inRange = (text: string): boolean => /^\d{1,2}$/.test(text) && Number(text) >= min && Number(text) <= max;
    return field.split(',').every((part) => {
      const [range, stepBy, ...rest] = part.split('/');
      if (range === undefined || rest.length > 0) return false;
      if (stepBy !== undefined && !(/^\d{1,2}$/.test(stepBy) && Number(stepBy) >= 1 && Number(stepBy) <= max)) return false;
      if (range === '*') return true;
      const [from, to, ...more] = range.split('-');
      if (from === undefined || more.length > 0 || !inRange(from)) return false;
      return to === undefined ? stepBy === undefined : inRange(to) && Number(from) <= Number(to);
    });
  });
}

/**
 * Canonical IANA names in their exact spelling, and `UTC`. The runtime would also take offsets and
 * other spellings, which the scheduler that fires the trigger does not.
 */
const TIME_ZONES: ReadonlySet<string> = new Set(['UTC', ...Intl.supportedValuesOf('timeZone')]);

function knownTimeZone(timezone: string): boolean {
  return TIME_ZONES.has(timezone);
}

export function toProcessRunSettings(block: { readonly expire_after_hours?: number | undefined } | undefined): ProcessRunSettings {
  return { expireAfterHours: block?.expire_after_hours ?? DEFAULT_RUN_EXPIRE_HOURS };
}

function toPaging(paging: PagingConfig): OperationPaging {
  if (paging === 'none') return 'none';
  const size = { pageSizeArg: paging.page_size_arg, pageSize: paging.page_size };
  return 'cursor_arg' in paging ? { cursorArg: paging.cursor_arg, ...size } : { pageArg: paging.page_arg, ...size };
}

/** Every reference in a template, with the path of the mapping that is the reference. */
export function templateReferences(template: unknown, path: readonly PropertyKey[], into: { ref: ProcessReference; path: readonly PropertyKey[] }[]): void {
  const ref = asReference(template);
  if (ref !== undefined) into.push({ ref, path });
  else if (Array.isArray(template)) {
    template.forEach((element, index) => {
      templateReferences(element, [...path, index], into);
    });
  }
  else if (typeof template === 'object' && template !== null) for (const [key, child] of Object.entries(template)) templateReferences(child, [...path, key], into);
}

/**
 * What the configuration alone can tell about a step's arguments: a name the operation does not
 * have, a required argument that is not given, and, when no argument is a reference, the whole
 * of them against the operation's input schema. Arguments with references are validated when the
 * step is reached, like any call's.
 */
export function checkStepArguments(op: RegisteredOperation, args: Readonly<Record<string, unknown>>, literal: boolean, source: SourceDocument, path: readonly PropertyKey[], at: At, warn: At): void {
  const schema = op.definition.inputSchema;
  const id = op.definition.id;
  let reported = false;
  if (schema.additionalProperties === false) {
    const properties = propertiesOf(schema);
    for (const key of Object.keys(args)) {
      if (properties.has(key)) continue;
      at(source, [...path, key], `is not an argument of operation ${id}`);
      reported = true;
    }
  }
  for (const required of Array.isArray(schema.required) ? (schema.required as unknown[]) : []) {
    if (typeof required !== 'string' || Object.hasOwn(args, required)) continue;
    at(source, path, `lacks the required argument ${required} of operation ${id}`);
    reported = true;
  }
  if (literal && !reported && op.validator?.(args).ok === false) at(source, path, `do not match the input_schema of operation ${id}`);
  // PRC-5: the walk of a paged read sets the page or cursor argument and the page size on every page, over whatever is here.
  const paging = op.located.value.paging;
  if (paging !== undefined && paging !== 'none') {
    for (const key of new Set(['cursor_arg' in paging ? paging.cursor_arg : paging.page_arg, paging.page_size_arg])) {
      if (Object.hasOwn(args, key)) warn(source, [...path, key], 'is set by the platform while it reads the pages; this value is not sent');
    }
  }
}

/** The code of the one requirement of a `wait_until` step: its condition (PRC-12). */
export const POLL_CONDITION = 'condition';

type Operand = ProcessReference | { readonly record: string } | { readonly value: string | number | boolean | null };
type Condition = { readonly present: Operand } | { readonly absent: Operand } | { readonly equals: readonly [Operand, Operand] } | { readonly in: Operand; readonly values: readonly (string | number | boolean)[] };

/** `{ record: <field> }` in the condition of step `stepId` is that field of the record the step reads. */
function ownRecord(predicate: Condition, stepId: string): ProcessPredicate {
  const own = <T extends Operand>(operand: T): Exclude<T, { readonly record: string }> | ProcessReference =>
    'record' in operand ? { from: stepId, value: operand.record } : (operand as Exclude<T, { readonly record: string }>);
  if ('present' in predicate) return { present: own(predicate.present) as ProcessReference };
  if ('absent' in predicate) return { absent: own(predicate.absent) as ProcessReference };
  if ('in' in predicate) return { in: own(predicate.in) as ProcessReference, values: predicate.values };
  return { equals: [own(predicate.equals[0]) as ProcessReference, own(predicate.equals[1])] };
}

/** A reference whose value is a list: `equals` and `in` compare values, so it never matches one. */
const isList = (ref: ProcessReference): boolean => 'items' in ref || 'targets' in ref;

/** Whether an argument is a string the caller may leave out: the first page is asked for without a cursor (PRC-5). */
function isOptionalString(schema: Readonly<Record<string, unknown>>, argument: string): boolean {
  const properties = schema.properties as Readonly<Record<string, unknown>> | undefined;
  const property = properties?.[argument];
  const required = Array.isArray(schema.required) ? (schema.required as unknown[]) : [];
  return typeof property === 'object' && property !== null && 'type' in property && property.type === 'string' && !required.includes(argument);
}

/** What `response.max_items` is when an operation does not set it (`upstream-schema.ts`). */
const DEFAULT_MAX_ITEMS = 100;

export function checkProcesses(input: ProcessPassInput): ProcessPassResult {
  const { at, warn, operations } = input;

  // PRC-5: paging is declared on read operations and names their own arguments.
  const paging = new Map<string, OperationPaging>();
  for (const op of operations.values()) {
    const declared = op.located.value.paging;
    const { source, path } = op.located;
    const upstream = op.located.value.upstream;
    const byCursor = typeof declared === 'object' && 'cursor_arg' in declared;
    const nextCursor = isMcpUpstream(upstream) || isCodeUpstream(upstream) ? undefined : upstream.response?.next_cursor;
    if (nextCursor !== undefined && !byCursor) warn(source, [...path, 'upstream', 'response', 'next_cursor'], 'is not read: the operation does not page by cursor');
    if (declared === undefined) continue;
    if (op.definition.risk !== 'read') {
      at(source, [...path, 'paging'], 'is for read operations');
      continue;
    }
    if (declared !== 'none') {
      const [key, argument] = 'cursor_arg' in declared ? (['cursor_arg', declared.cursor_arg] as const) : (['page_arg', declared.page_arg] as const);
      if (op.schemaKnown) {
        const properties = propertiesOf(op.definition.inputSchema);
        if (!properties.has(argument)) at(source, [...path, 'paging', key], 'is not an argument of the operation');
        else if (byCursor && !isOptionalString(op.definition.inputSchema, argument)) at(source, [...path, 'paging', key], 'must be an optional string argument');
        if (!properties.has(declared.page_size_arg)) at(source, [...path, 'paging', 'page_size_arg'], 'is not an argument of the operation');
      }
      if (argument === declared.page_size_arg) {
        warn(source, [...path, 'paging', 'page_size_arg'], `names the same argument as ${key}: a read of this operation cannot be paged`);
      }
      // A walk ends when no cursor is answered, so a read that can never answer one would look complete after one page.
      if (byCursor && isMcpUpstream(upstream)) at(source, [...path, 'paging'], 'by cursor is not available on an MCP-backed operation');
      else if (byCursor && !isCodeUpstream(upstream) && nextCursor === undefined) at(source, [...path, 'paging'], 'needs response.next_cursor');
      // An answer longer than `response.max_items` is cut and marked truncated, which stops a read.
      const maxItems = (isMcpUpstream(upstream) ? undefined : upstream.response?.max_items) ?? DEFAULT_MAX_ITEMS;
      if (declared.page_size > maxItems) {
        warn(source, [...path, 'paging', 'page_size'], `is larger than response.max_items (${String(maxItems)}): every full page would be cut short`);
      }
    }
    if (op.enabled) paging.set(op.definition.id, toPaging(declared));
  }

  const toolNames = new Set([...operations.values()].filter((op) => op.enabled).map((op) => op.definition.toolName));
  const definitions = new Map<string, ProcessDefinition>();
  const validators = new Map<string, ArgumentValidator>();
  const first = new Map<string, Located<ProcessConfig>>();
  const triggers = new Map<string, TriggerDefinition>();
  /** Where each trigger ID was first declared: an ID is one across processes and `presets` entries. */
  const triggerAt = new Map<string, { readonly source: Located<unknown>['source']; readonly path: Located<unknown>['path'] }>();
  /** The roles as configured: what `processStartCheck` will find for a service account. */
  const roleById = new Map(input.roles.map(({ value }) => [value.id, value]));

  for (const located of input.processes) {
    const { value: process, source, path } = located;
    const earlier = first.get(process.id);
    if (earlier !== undefined) {
      at(source, [...path, 'id'], `duplicate ID; first defined in ${earlier.source.file} at ${pathToString(earlier.path)}`);
      continue;
    }
    first.set(process.id, located);
    // A granted process is offered as a tool named by its ID (PRC-4).
    if (toolNames.has(process.id) || input.reserved.has(process.id)) at(source, [...path, 'id'], 'is the name of an operation or a built-in tool');
    else if (input.added?.names.has(process.id) === true) input.warn(source, [...path, 'id'], input.added.message);
    // SEC-6: the description is served as the tool's, like an operation's.
    const instructs = instructionWarning(process.description);
    if (instructs !== undefined) input.warn(source, [...path, 'id'], instructs);

    let validator: ArgumentValidator | undefined;
    if (process.input_schema.type !== 'object') at(source, [...path, 'input_schema'], 'must have type: object at its root');
    else {
      try {
        validator = input.compile(process.input_schema);
      } catch (e) {
        at(source, [...path, 'input_schema'], `is not a valid JSON Schema: ${e instanceof Error ? e.message : 'unknown error'}`);
      }
    }
    const inputs = propertiesOf(process.input_schema);
    const requiredInputs = new Set(Array.isArray(process.input_schema.required) ? (process.input_schema.required as unknown[]).filter((r): r is string => typeof r === 'string') : []);

    const before = new Map<string, { readonly kind: 'read' | 'write'; readonly operation: RegisteredOperation; readonly fields?: ReadonlySet<string> }>();
    const seen = new Set<string>();
    /** PRC-11: timer steps; they leave nothing a later step could refer to. */
    const timers = new Set<string>();
    const steps: ProcessStep[] = [];
    process.steps.forEach((raw, index) => {
      const sPath = [...path, 'steps', index];
      if (seen.has(raw.id)) at(source, [...sPath, 'id'], 'duplicate step ID');
      seen.add(raw.id);
      if ('wait' in raw) {
        timers.add(raw.id);
        steps.push({ id: raw.id, wait: { seconds: raw.wait.seconds }, args: {}, require: [], submit: 'manual' });
        return;
      }
      // PRC-12: a polled read is a call step whose one requirement is its condition, over its own record.
      const polled = 'wait_until' in raw ? raw.wait_until : undefined;
      const step: ProcessStep & { readonly call: string } =
        !('wait_until' in raw)
          ? { id: raw.id, call: raw.call, args: raw.args, require: raw.require, submit: raw.submit }
          : {
              id: raw.id,
              call: raw.wait_until.call,
              args: raw.wait_until.args,
              require: [{ code: POLL_CONDITION, require: raw.wait_until.require.map((predicate) => ownRecord(predicate, raw.id)) }],
              submit: 'manual',
              poll: { everySeconds: raw.wait_until.every_seconds, timeoutSeconds: raw.wait_until.timeout_seconds },
            };
      steps.push(step);
      const base = polled === undefined ? sPath : [...sPath, 'wait_until'];

      const op = operations.get(step.call);
      if (op === undefined) {
        if (!input.operationsIncomplete) at(source, [...base, 'call'], 'names an operation that is not defined');
      } else if (!op.enabled) at(source, [...base, 'call'], 'names a disabled operation');
      else if (polled !== undefined) {
        if (op.definition.risk !== 'read') at(source, [...base, 'call'], 'must name a read operation');
        else if (op.located.value.paging !== undefined) at(source, [...base, 'call'], 'must name a read of one record (an operation that declares no paging)');
      }
      // The condition of a polled read refers to the step itself.
      if (polled !== undefined && op !== undefined) before.set(step.id, { kind: op.definition.risk === 'read' ? 'read' : 'write', operation: op });

      const refs: { ref: ProcessReference; path: readonly PropertyKey[] }[] = [];
      templateReferences(step.args, [...base, 'args'], refs);
      const argReferences = refs.length;
      if (op?.enabled === true && op.schemaKnown) checkStepArguments(op, step.args as Readonly<Record<string, unknown>>, argReferences === 0, source, [...base, 'args'], at, warn);
      // PRC-12: the record of a polled read exists only for its condition; in its own arguments it never resolves.
      if (polled !== undefined) {
        for (const { ref, path: rPath } of refs) {
          if ('from' in ref && ref.from === step.id) warn(source, [...rPath, 'from'], 'refers to the record this step is waiting for; the run stops when it gets here');
        }
      }
      step.require.forEach((requirement, r) => {
        requirement.require.forEach((predicate, p) => {
          const pPath = polled === undefined ? [...sPath, 'require', r, 'require', p] : [...base, 'require', p];
          if ('present' in predicate) refs.push({ ref: predicate.present, path: [...pPath, 'present'] });
          else if ('absent' in predicate) refs.push({ ref: predicate.absent, path: [...pPath, 'absent'] });
          else if ('in' in predicate) {
            refs.push({ ref: predicate.in, path: [...pPath, 'in'] });
            if ('of' in predicate) refs.push({ ref: predicate.of, path: [...pPath, 'of'] });
            // ADR 0085: a check added to a key that exists warns.
            else if (isList(predicate.in)) warn(source, [...pPath, 'in'], 'is a list, which is none of the values: the requirement never holds');
            if ('of' in predicate && isList(predicate.in)) warn(source, [...pPath, 'in'], 'is a list, which is no item of another: the requirement never holds');
          } else {
            refs.push({ ref: predicate.equals[0], path: [...pPath, 'equals', 0] });
            const right = asReference(predicate.equals[1]);
            if (right !== undefined) refs.push({ ref: right, path: [...pPath, 'equals', 1] });
            const NEVER = 'is a list, which equals no value: the requirement never holds; use `in` with `of` to ask whether a value is among its items';
            if (isList(predicate.equals[0])) warn(source, [...pPath, 'equals', 0], NEVER);
            else if (right !== undefined && isList(right)) warn(source, [...pPath, 'equals', 1], NEVER);
          }
        });
      });

      refs.forEach(({ ref, path: rPath }, refIndex) => {
        if ('input' in ref) {
          if (!inputs.has(ref.input)) at(source, [...rPath, 'input'], 'is not a property of input_schema');
          // An argument is never dropped: what it takes must always be given (PRC-2). A requirement may ask whether an optional input is present.
          else if (refIndex < argReferences && !requiredInputs.has(ref.input)) at(source, [...rPath, 'input'], 'must be a required property of input_schema');
          return;
        }
        const target = before.get(ref.from);
        if (target === undefined) {
          if (timers.has(ref.from)) at(source, [...rPath, 'from'], 'refers to a wait step');
          // An earlier step whose operation is unknown was reported at its `call`.
          else if (!seen.has(ref.from) || ref.from === step.id) at(source, [...rPath, 'from'], 'refers to a step that is not before this one');
          return;
        }
        if ('targets' in ref) {
          if (target.kind !== 'write') at(source, [...rPath, 'from'], 'refers to a read step');
          return;
        }
        if (target.kind !== 'read') {
          at(source, [...rPath, 'from'], 'refers to a write step');
          return;
        }
        // An operation that declares paging answers a list; `value` is for a single record.
        if ('value' in ref && target.operation.located.value.paging !== undefined) {
          at(source, [...rPath, 'from'], 'refers to a list read');
          return;
        }
        // A process must not act on part of a list as if it were all of it (PRC-5).
        if (('items' in ref || 'count' in ref) && target.operation.located.value.paging === undefined) {
          at(source, [...rPath, 'from'], `needs paging declared on operation ${target.operation.definition.id}`);
        }
        const field = 'items' in ref ? ref.items : 'value' in ref ? ref.value : undefined;
        if (field === undefined) return;
        const fieldPath = [...rPath, 'items' in ref ? 'items' : 'value'];
        const closed = closedFieldNames(target.operation.definition);
        if (closed !== undefined && !closed.has(field)) at(source, fieldPath, `field ${field} is not a field of operation ${target.operation.definition.id}`);
        else if (target.fields !== undefined && !target.fields.has(field)) at(source, fieldPath, `field ${field} is not requested by step ${ref.from}`);
      });

      if (op !== undefined) {
        const kind = op.definition.risk === 'read' ? 'read' : 'write';
        // The fields a read step asks for, when it names them as a literal list.
        const fieldsArg = op.definition.fieldsArg;
        const requested = fieldsArg === undefined ? undefined : (step.args as Record<string, ArgTemplate>)[fieldsArg];
        const fields = Array.isArray(requested) && requested.every((f) => typeof f === 'string') ? new Set(requested) : undefined;
        before.set(step.id, { kind, operation: op, ...(fields === undefined ? {} : { fields }) });
      }
    });

    definitions.set(process.id, {
      id: process.id,
      title: process.title,
      ...(process.description === undefined ? {} : { description: process.description }),
      inputSchema: process.input_schema,
      steps,
    });
    if (validator !== undefined) validators.set(process.id, validator);

    // TRG-1: schedule triggers of the process.
    // Its own, and those a `presets` entry declares for it (EXT-7): one set of checks for both.
    const declared: readonly Located<TriggerConfig>[] = [
      ...(process.triggers ?? []).map((value, index) => ({ value, source, path: [...path, 'triggers', index] })),
      ...(input.packagedTriggers?.get(process.id) ?? []),
    ];
    for (const { value: trigger, source: tSource, path: tPath } of declared) {
      const earlierTrigger = triggerAt.get(trigger.id);
      if (earlierTrigger !== undefined) {
        at(tSource, [...tPath, 'id'], `duplicate trigger ID; first declared in ${earlierTrigger.source.file} at ${pathToString(earlierTrigger.path)}`);
        continue;
      }
      triggerAt.set(trigger.id, { source: tSource, path: tPath });
      if (!validCron(trigger.schedule.cron)) at(tSource, [...tPath, 'schedule', 'cron'], 'must be five fields of numbers, *, lists, ranges and steps (minute hour day-of-month month day-of-week)');
      if (!knownTimeZone(trigger.schedule.timezone)) at(tSource, [...tPath, 'schedule', 'timezone'], 'is not a known time zone');
      const account = input.serviceAccounts.get(trigger.as);
      if (account === undefined) at(tSource, [...tPath, 'as'], 'names a service account that is not declared');
      else {
        // PRC-3 for the account's one role: it lists the process and grants every operation the steps call.
        const role = roleById.get(account.role);
        const granted = new Set(role?.grants.map((grant) => grant.operation));
        const lists = role?.processes?.includes(process.id) === true;
        if (!lists || steps.some((s) => s.call !== undefined && !granted.has(s.call))) at(tSource, [...tPath, 'as'], `the role ${account.role} of this service account may not start the process`);
      }
      if (validator?.(trigger.input).ok === false) at(tSource, [...tPath, 'input'], 'does not match the input_schema of the process');
      triggers.set(trigger.id, { id: trigger.id, processId: process.id, schedule: { cron: trigger.schedule.cron, timezone: trigger.schedule.timezone }, as: trigger.as, input: trigger.input });
    }
    const firstTrigger = declared[0];
    if (firstTrigger !== undefined) {
      // TRG-2: nobody is at a chat for a triggered run, and a service account cannot open a page.
      // Said where the triggers are: on the process, or on the entry that schedules it.
      const own = (process.triggers ?? []).length > 0;
      for (const s of steps) {
        const op = s.call === undefined ? undefined : operations.get(s.call);
        if (op !== undefined && op.definition.risk !== 'read' && s.submit !== 'auto') {
          at(own ? source : firstTrigger.source, own ? [...path, 'triggers'] : firstTrigger.path, `the write step ${s.id} must be submit: auto in a process with triggers`);
        }
      }
    }
  }

  // PRC-3: a role lists the processes it may start.
  const grants = new Map<string, ReadonlySet<string>>();
  for (const { value: role, source, path } of input.roles) {
    if (role.processes === undefined) continue;
    role.processes.forEach((id, index) => {
      if (!first.has(id) && input.idsIncomplete !== true) at(source, [...path, 'processes', index], 'names a process that is not defined');
      // The rule of processStartCheck, said at load: the role that lists a process must itself grant what it calls.
      const granted = new Set(role.grants.map((grant) => grant.operation));
      const calls = new Set((definitions.get(id)?.steps ?? []).flatMap((step) => (step.call === undefined ? [] : [step.call])));
      for (const operation of calls) {
        if (!granted.has(operation)) warn(source, [...path, 'processes', index], `the role does not grant ${operation}, which this process calls: its start is refused`);
      }
    });
    grants.set(role.id, new Set(role.processes));
  }

  return { processes: definitions, processValidators: validators, processGrants: grants, paging, triggers };
}
