// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The loader's report pass (RPT-1, RPT-2): what the configuration alone can refuse about a
 * declared report. It runs after the operations and the processes are known.
 */
import { ACTIVITY_FIELDS, resolveWindow, usesActivity, windowInstant, type ActivityKind, type ProcessPredicate, type ProcessReference, type ReportBlock, type ReportDefinition, type ReportSource } from '@mandate/core';
import type { ArgumentValidator } from './argument-validators.js';
import { pathToString } from './issues.js';
import { checkStepArguments, templateReferences } from './processes.js';
import type { ReportConfig } from './report-schema.js';
import { instructionWarning } from './tool-warnings.js';
import type { CodeOperation } from '@mandate/connector-sdk';
import { closedFieldNames, propertiesOf, type Located, type OperationBinding, type RegisteredOperation } from './registry.js';
import type { SourceDocument } from './yaml-source.js';

type At = (source: SourceDocument, path: readonly PropertyKey[], message: string) => void;

export interface ReportPassInput {
  readonly reports: readonly Located<ReportConfig>[];
  readonly roles: readonly Located<{ readonly id: string; readonly grants: readonly { readonly operation: string }[]; readonly reports?: readonly string[] | undefined; readonly view_audit?: boolean | undefined }>[];
  /** Every operation by ID, disabled ones included. */
  readonly operations: ReadonlyMap<string, RegisteredOperation>;
  /** How each enabled operation is bound, and the module operation of a code-bound one. */
  readonly bindings: ReadonlyMap<string, OperationBinding>;
  readonly codeOperations: ReadonlyMap<string, CodeOperation>;
  /** A bound preset failed to load, so an unknown operation ID may be one of its operations. */
  readonly operationsIncomplete: boolean;
  /** EXT-4: a package's reports failed to load, so an unknown report ID may be one of them. */
  readonly idsIncomplete?: boolean;
  /** NFR-18: names of built-in tools a minor version added; an ID that has one loads with this warning. */
  readonly added?: { readonly names: ReadonlySet<string>; readonly message: string };
  /** Names a report may not take: the platform's own tools and the declared processes. */
  readonly reserved: ReadonlySet<string>;
  readonly compile: (schema: Readonly<Record<string, unknown>>) => ArgumentValidator;
  readonly at: At;
  /** ADR 0085: a remark that does not refuse the load. */
  readonly warn: At;
}

export interface ReportPassResult {
  readonly reports: ReadonlyMap<string, ReportDefinition>;
  readonly reportValidators: ReadonlyMap<string, ArgumentValidator>;
  /** Role ID → the reports it may see. */
  readonly reportGrants: ReadonlyMap<string, ReadonlySet<string>>;
}

type Operand = { readonly record: string } | { readonly input: string };
type Where = ReportConfig['blocks'][number] extends infer B ? (B extends Record<string, { where: infer W }> ? W : never) : never;

function readable(input: ReportPassInput, operationId: string): boolean {
  const binding = input.bindings.get(operationId);
  // No binding: the operation's own error is reported elsewhere.
  if (binding === undefined) return true;
  if (binding.kind === 'http') return true;
  if (binding.kind === 'mcp') return false;
  const code = input.codeOperations.get(operationId);
  return code === undefined || code.kind === 'read';
}

export function checkReports(input: ReportPassInput): ReportPassResult {
  const { at, warn, operations } = input;
  const toolNames = new Set([...operations.values()].filter((op) => op.enabled).map((op) => op.definition.toolName));
  const definitions = new Map<string, ReportDefinition>();
  const validators = new Map<string, ArgumentValidator>();
  const first = new Map<string, Located<ReportConfig>>();

  for (const located of input.reports) {
    const { value: report, source, path } = located;
    const earlier = first.get(report.id);
    if (earlier !== undefined) {
      at(source, [...path, 'id'], `duplicate ID; first defined in ${earlier.source.file} at ${pathToString(earlier.path)}`);
      continue;
    }
    first.set(report.id, located);
    // A granted report is offered as a tool named by its ID (RPT-6).
    if (toolNames.has(report.id) || input.reserved.has(report.id)) at(source, [...path, 'id'], 'is the name of an operation, a process or a built-in tool');
    else if (input.added?.names.has(report.id) === true) input.warn(source, [...path, 'id'], input.added.message);
    // SEC-6: the description is served as the tool's, like an operation's.
    const instructs = instructionWarning(report.description);
    if (instructs !== undefined) input.warn(source, [...path, 'id'], instructs);

    if (report.input_schema.type !== 'object') at(source, [...path, 'input_schema'], 'must have type: object at its root');
    else {
      try {
        validators.set(report.id, input.compile(report.input_schema));
      } catch (e) {
        at(source, [...path, 'input_schema'], `is not a valid JSON Schema: ${e instanceof Error ? e.message : 'unknown error'}`);
      }
    }
    const inputs = propertiesOf(report.input_schema);
    const requiredInputs = new Set(Array.isArray(report.input_schema.required) ? (report.input_schema.required as unknown[]).filter((r): r is string => typeof r === 'string') : []);

    /** Per source: the operation and the fields it asks for, when it names them as a literal list. */
    const known = new Map<string, { readonly operation?: RegisteredOperation; readonly fields?: ReadonlySet<string>; readonly records?: ActivityKind }>();
    const sources: ReportSource[] = [];
    report.sources.forEach((raw, index) => {
      const sPath = [...path, 'sources', index];
      if (known.has(raw.id)) {
        at(source, [...sPath, 'id'], 'duplicate source ID');
        return;
      }
      if ('records' in raw) {
        // RPT-7: the installation's own record. Nothing upstream is called, so there is no operation to check.
        sources.push({ id: raw.id, records: raw.records, window: raw.window, maxRecords: raw.max_records });
        known.set(raw.id, { records: raw.records });
        let literal = true;
        for (const side of ['from', 'to'] as const) {
          const bound = raw.window[side];
          const bPath = [...sPath, 'window', side];
          if (typeof bound === 'string') {
            if (windowInstant(bound, {}) === undefined) {
              at(source, bPath, 'is not a date (2026-12-01, midnight UTC) or an instant with its zone (2026-12-01T08:00:00+01:00)');
              literal = false;
            }
            continue;
          }
          literal = false;
          if (!inputs.has(bound.input)) at(source, [...bPath, 'input'], 'is not a property of input_schema');
          // A window is never left open: what it takes must always be given.
          else if (!requiredInputs.has(bound.input)) at(source, [...bPath, 'input'], 'must be a required property of input_schema');
        }
        if (literal && !resolveWindow(raw.window, {}).ok) at(source, [...sPath, 'window'], 'is not a window of at most 366 days from an earlier to a later date');
        return;
      }
      sources.push({ id: raw.id, call: raw.call, args: raw.args, maxRecords: raw.max_records });
      const op = operations.get(raw.call);
      if (op === undefined) {
        if (!input.operationsIncomplete) at(source, [...sPath, 'call'], 'names an operation that is not defined');
      } else if (!op.enabled) at(source, [...sPath, 'call'], 'names a disabled operation');
      else if (op.definition.risk !== 'read') at(source, [...sPath, 'call'], 'must name a read operation');
      // The reader answers records for an HTTP read and for a read of preset code only.
      else if (!readable(input, raw.call)) at(source, [...sPath, 'call'], 'must name an operation read over HTTP or by preset code');

      const refs: { ref: ProcessReference; path: readonly PropertyKey[] }[] = [];
      templateReferences(raw.args, [...sPath, 'args'], refs);
      for (const { ref, path: rPath } of refs) {
        if (!('input' in ref)) at(source, rPath, 'a report source takes literals and inputs only');
        else if (!inputs.has(ref.input)) at(source, [...rPath, 'input'], 'is not a property of input_schema');
        // An argument is never dropped: what it takes must always be given.
        else if (!requiredInputs.has(ref.input)) at(source, [...rPath, 'input'], 'must be a required property of input_schema');
      }
      if (op?.enabled === true && op.definition.risk === 'read' && op.schemaKnown) checkStepArguments(op, raw.args, refs.length === 0, source, [...sPath, 'args'], at, warn);

      const fieldsArg = op?.definition.fieldsArg;
      const requested = fieldsArg === undefined ? undefined : raw.args[fieldsArg];
      const fields = Array.isArray(requested) && requested.every((f): f is string => typeof f === 'string') ? new Set(requested) : undefined;
      known.set(raw.id, { ...(op === undefined ? {} : { operation: op }), ...(fields === undefined ? {} : { fields }) });
    });

    const blocks: ReportBlock[] = [];
    report.blocks.forEach((raw, index) => {
      const [kind, body] = Object.entries(raw)[0] as [string, { title: string; source: string; where: Where; sum?: string; avg?: string; count_by?: string; columns?: string[] }];
      const bPath = [...path, 'blocks', index, kind];
      const target = known.get(body.source);
      if (target === undefined) {
        at(source, [...bPath, 'source'], 'names a source that is not defined');
        return;
      }
      const field = (name: string, fPath: readonly PropertyKey[]): void => {
        if (target.records !== undefined) {
          // RPT-7: the list is closed; there is no way to a field outside it.
          if (!ACTIVITY_FIELDS[target.records].includes(name)) at(source, fPath, `field ${name} is not a field of ${target.records} records`);
          return;
        }
        const closed = target.operation === undefined ? undefined : closedFieldNames(target.operation.definition);
        if (closed !== undefined && !closed.has(name)) at(source, fPath, `field ${name} is not a field of operation ${target.operation?.definition.id ?? ''}`);
        else if (target.fields !== undefined && !target.fields.has(name)) at(source, fPath, `field ${name} is not requested by source ${body.source}`);
      };
      const own = (operand: Operand, oPath: readonly PropertyKey[], compared = true): ProcessReference => {
        if ('record' in operand) {
          field(operand.record, [...oPath, 'record']);
          return { from: body.source, value: operand.record };
        }
        if (!inputs.has(operand.input)) at(source, [...oPath, 'input'], 'is not a property of input_schema');
        // RPT-5: a comparison with an input nobody gave would hold for no record and show a zero that looks like an answer.
        // `present` and `absent` ask whether it was given, so an optional input is what they are for.
        else if (compared && !requiredInputs.has(operand.input)) warn(source, [...oPath, 'input'], 'refers to an input that is not required: a view without it is refused');
        return operand;
      };
      const where: ProcessPredicate[] = body.where.map((predicate, p): ProcessPredicate => {
        const pPath = [...bPath, 'where', p];
        if ('present' in predicate) return { present: own(predicate.present, [...pPath, 'present'], false) };
        if ('absent' in predicate) return { absent: own(predicate.absent, [...pPath, 'absent'], false) };
        if ('in' in predicate) return { in: own(predicate.in, [...pPath, 'in']), values: predicate.values };
        const right = predicate.equals[1];
        return { equals: [own(predicate.equals[0], [...pPath, 'equals', 0]), 'value' in right ? right : own(right, [...pPath, 'equals', 1])] };
      });
      const base = { title: body.title, source: body.source, where };
      if (kind === 'stat') {
        if (body.sum !== undefined) field(body.sum, [...bPath, 'sum']);
        if (body.avg !== undefined) field(body.avg, [...bPath, 'avg']);
        blocks.push({ kind: 'stat', ...base, ...(body.sum === undefined ? {} : { sum: body.sum }), ...(body.avg === undefined ? {} : { avg: body.avg }) });
      } else if (kind === 'bars' && body.count_by !== undefined) {
        field(body.count_by, [...bPath, 'count_by']);
        blocks.push({ kind: 'bars', ...base, countBy: body.count_by });
      } else if (kind === 'table' && body.columns !== undefined) {
        body.columns.forEach((column, c) => {
          field(column, [...bPath, 'columns', c]);
        });
        blocks.push({ kind: 'table', ...base, columns: body.columns });
      }
    });

    definitions.set(report.id, {
      id: report.id,
      title: report.title,
      ...(report.description === undefined ? {} : { description: report.description }),
      inputSchema: report.input_schema,
      sources,
      blocks,
    });
  }

  const grants = new Map<string, ReadonlySet<string>>();
  for (const { value: role, source, path } of input.roles) {
    if (role.reports === undefined) continue;
    role.reports.forEach((id, index) => {
      if (!first.has(id) && input.idsIncomplete !== true) at(source, [...path, 'reports', index], 'names a report that is not defined');
      // The rule of reportViewCheck, said at load: the role that lists a report must itself grant what it reads.
      const granted = new Set(role.grants.map((grant) => grant.operation));
      const definition = definitions.get(id);
      const calls = new Set((definition?.sources ?? []).flatMap((s) => ('call' in s ? [s.call] : [])));
      for (const operation of calls) {
        if (!granted.has(operation)) warn(source, [...path, 'reports', index], `the role does not grant ${operation}, which this report reads: its view is refused`);
      }
      // RPT-7: the same people who may read the audit log; said at load, enforced at each view.
      if (definition !== undefined && usesActivity(definition) && role.view_audit !== true) {
        warn(source, [...path, 'reports', index], 'this report reads the record of change-sets and approvals, which only a role with view_audit may see: it is not shown to this role');
      }
    });
    grants.set(role.id, new Set(role.reports));
  }

  return { reports: definitions, reportValidators: validators, reportGrants: grants };
}
