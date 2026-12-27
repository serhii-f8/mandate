// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The loader pass for declared processes (PRC-1, PRC-2, PRC-3) and operation paging (PRC-5).
 * Everything a run could trip over that the configuration alone can tell is refused here:
 * a call of an undefined operation, a reference to a step that is not before this one or is of
 * the wrong kind, a list taken from a read that does not say how it pages, a field the read
 * does not request, an input the process does not declare.
 */
import { asReference, type ArgTemplate, type ProcessDefinition, type ProcessPredicate, type ProcessReference, type ProcessStep } from '@mandate/core';
import type { ArgumentValidator } from './argument-validators.js';
import { DEFAULT_RUN_EXPIRE_HOURS, type PagingConfig, type ProcessConfig } from './process-schema.js';
import { closedFieldNames, propertiesOf, type RegisteredOperation } from './registry.js';
import { pathToString } from './issues.js';
import type { Located } from './registry.js';
import type { SourceDocument } from './yaml-source.js';

/** How a read operation pages (PRC-5): the whole list at once, or page numbers from 1. */
export type OperationPaging = 'none' | { readonly pageArg: string; readonly pageSizeArg: string; readonly pageSize: number };

export interface ProcessRunSettings {
  readonly expireAfterHours: number;
}

type At = (source: SourceDocument, path: readonly PropertyKey[], message: string) => void;

export interface ProcessPassInput {
  readonly processes: readonly Located<ProcessConfig>[];
  readonly roles: readonly Located<{ readonly id: string; readonly processes?: readonly string[] | undefined }>[];
  /** Every operation by ID, disabled ones included. */
  readonly operations: ReadonlyMap<string, RegisteredOperation>;
  /** A bound preset failed to load, so an unknown operation ID may be one of its operations. */
  readonly operationsIncomplete: boolean;
  /** Names of the platform's own tools. */
  readonly reserved: ReadonlySet<string>;
  readonly compile: (schema: Readonly<Record<string, unknown>>) => ArgumentValidator;
  readonly at: At;
}

export interface ProcessPassResult {
  readonly processes: ReadonlyMap<string, ProcessDefinition>;
  readonly processValidators: ReadonlyMap<string, ArgumentValidator>;
  /** Role ID → the processes it may start. */
  readonly processGrants: ReadonlyMap<string, ReadonlySet<string>>;
  readonly paging: ReadonlyMap<string, OperationPaging>;
}

export function toProcessRunSettings(block: { readonly expire_after_hours?: number | undefined } | undefined): ProcessRunSettings {
  return { expireAfterHours: block?.expire_after_hours ?? DEFAULT_RUN_EXPIRE_HOURS };
}

function toPaging(paging: PagingConfig): OperationPaging {
  return paging === 'none' ? 'none' : { pageArg: paging.page_arg, pageSizeArg: paging.page_size_arg, pageSize: paging.page_size };
}

/** Every reference in a template, with the path of the mapping that is the reference. */
function templateReferences(template: unknown, path: readonly PropertyKey[], into: { ref: ProcessReference; path: readonly PropertyKey[] }[]): void {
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
function checkStepArguments(op: RegisteredOperation, args: Readonly<Record<string, unknown>>, literal: boolean, source: SourceDocument, path: readonly PropertyKey[], at: At): void {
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

export function checkProcesses(input: ProcessPassInput): ProcessPassResult {
  const { at, operations } = input;

  // PRC-5: paging is declared on read operations and names their own arguments.
  const paging = new Map<string, OperationPaging>();
  for (const op of operations.values()) {
    const declared = op.located.value.paging;
    if (declared === undefined) continue;
    const { source, path } = op.located;
    if (op.definition.risk !== 'read') {
      at(source, [...path, 'paging'], 'is for read operations');
      continue;
    }
    if (declared !== 'none' && op.schemaKnown) {
      const properties = propertiesOf(op.definition.inputSchema);
      for (const key of ['page_arg', 'page_size_arg'] as const) {
        if (!properties.has(declared[key])) at(source, [...path, 'paging', key], 'is not an argument of the operation');
      }
    }
    if (op.enabled) paging.set(op.definition.id, toPaging(declared));
  }

  const toolNames = new Set([...operations.values()].filter((op) => op.enabled).map((op) => op.definition.toolName));
  const definitions = new Map<string, ProcessDefinition>();
  const validators = new Map<string, ArgumentValidator>();
  const first = new Map<string, Located<ProcessConfig>>();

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
      if (op?.enabled === true && op.schemaKnown) checkStepArguments(op, step.args as Readonly<Record<string, unknown>>, argReferences === 0, source, [...base, 'args'], at);
      step.require.forEach((requirement, r) => {
        requirement.require.forEach((predicate, p) => {
          const pPath = polled === undefined ? [...sPath, 'require', r, 'require', p] : [...base, 'require', p];
          if ('present' in predicate) refs.push({ ref: predicate.present, path: [...pPath, 'present'] });
          else if ('absent' in predicate) refs.push({ ref: predicate.absent, path: [...pPath, 'absent'] });
          else if ('in' in predicate) refs.push({ ref: predicate.in, path: [...pPath, 'in'] });
          else {
            refs.push({ ref: predicate.equals[0], path: [...pPath, 'equals', 0] });
            const right = asReference(predicate.equals[1]);
            if (right !== undefined) refs.push({ ref: right, path: [...pPath, 'equals', 1] });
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
  }

  // PRC-3: a role lists the processes it may start.
  const grants = new Map<string, ReadonlySet<string>>();
  for (const { value: role, source, path } of input.roles) {
    if (role.processes === undefined) continue;
    role.processes.forEach((id, index) => {
      if (!first.has(id)) at(source, [...path, 'processes', index], 'names a process that is not defined');
    });
    grants.set(role.id, new Set(role.processes));
  }

  return { processes: definitions, processValidators: validators, processGrants: grants, paging };
}
