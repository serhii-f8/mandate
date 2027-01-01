// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The tracker profile (docs/conventions/tracker-profile.md, ADR 0087) as a check a preset's contract
 * test runs (PSET-14). It looks at the operations a preset offers under profile names and says where
 * one differs from the profile: its risk, its arguments and their types, how it pages, what its
 * manifest reads before, and the `id` and `open` of a record it returned. An operation the preset
 * does not offer is not a finding, and neither is one outside the profile.
 */

/** A page declaration as the loaded configuration holds it. */
export type ProfilePaging = 'none' | { readonly pageArg: string; readonly pageSizeArg: string; readonly pageSize: number };

/**
 * A declaration of paging by cursor (PRC-5, ADR 0099). A type and a member of their own, not a third
 * variant of `ProfilePaging`: code written against 1.7.0 reads `pageArg` of whatever is not `none` (NFR-18).
 */
export interface ProfileCursorPaging {
  readonly cursorArg: string;
  readonly pageSizeArg: string;
  readonly pageSize: number;
}

/** What the check reads of an operation; a loaded operation and the kit's `KitOperation` both fit. */
export interface ProfileOperation {
  readonly id: string;
  readonly risk: string;
  /** The JSON Schema of the arguments; left out, the arguments are not checked. */
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly manifest?: Readonly<Record<string, unknown>>;
  readonly paging?: ProfilePaging;
  /** Set instead of `paging` when the operation pages by cursor. */
  readonly cursorPaging?: ProfileCursorPaging;
  /** The most records one answer of the operation may hold (`response.max_items`). */
  readonly maxItems?: number;
}

export interface TrackerProfileInput {
  readonly operations: readonly ProfileOperation[];
  /** One record per read operation, by operation ID, as the preset returned it for a recording, read with `id` and `open`. */
  readonly records: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The first segment of the operation IDs; `issues` unless the preset was loaded under an `operation_prefix`. */
  readonly prefix?: string;
}

/** What `profileOperationsOf` reads of a loaded configuration in which no operation pages by cursor. */
export interface ProfileSource {
  readonly policy: {
    readonly operations: readonly { readonly id: string; readonly risk: string; readonly connection?: string; readonly inputSchema?: unknown; readonly manifest?: unknown }[];
  };
  readonly paging: ReadonlyMap<string, ProfilePaging>;
  readonly bindings: ReadonlyMap<string, { readonly kind: string; readonly mapping?: { readonly response: { readonly maxItems: number } }; readonly response?: { readonly maxItems: number } }>;
}

/** The same with operations that page by cursor; `LoadedConfiguration` of `@mandate/config` fits. */
export interface ProfileConfiguration extends Omit<ProfileSource, 'paging'> {
  readonly paging: ReadonlyMap<string, ProfilePaging | ProfileCursorPaging>;
}

/** The operations of a loaded configuration as the check reads them; of one connection when it is named. */
export function profileOperationsOf(loaded: ProfileSource, connection?: string): readonly ProfileOperation[];
// An overload of its own, so that the signature of 1.7.0 stays as it was (NFR-18).
// eslint-disable-next-line @typescript-eslint/unified-signatures -- one signature would change the published one
export function profileOperationsOf(loaded: ProfileConfiguration, connection?: string): readonly ProfileOperation[];
export function profileOperationsOf(loaded: ProfileConfiguration, connection?: string): readonly ProfileOperation[] {
  return loaded.policy.operations
    .filter((operation) => connection === undefined || operation.connection === connection)
    .map((operation) => {
      const paging = loaded.paging.get(operation.id);
      const binding = loaded.bindings.get(operation.id);
      // Only a read answers records, so only a read has a limit worth comparing with its page.
      const maxItems = operation.risk === 'read' ? (binding?.mapping?.response.maxItems ?? binding?.response?.maxItems) : undefined;
      return {
        id: operation.id,
        risk: operation.risk,
        ...(isRecord(operation.inputSchema) ? { inputSchema: operation.inputSchema } : {}),
        ...(isRecord(operation.manifest) ? { manifest: operation.manifest } : {}),
        ...(paging === undefined ? {} : typeof paging === 'object' && 'cursorArg' in paging ? { cursorPaging: paging } : { paging }),
        ...(maxItems === undefined ? {} : { maxItems }),
      };
    });
}

export interface TrackerProfileFinding {
  readonly operation: string;
  readonly message: string;
}

type ArgumentType = 'string' | 'strings' | 'boolean' | 'integer' | 'any';

interface ProfileEntry {
  readonly risk: 'read' | 'write' | 'write_opaque';
  readonly args: Readonly<Record<string, ArgumentType>>;
  /** The arguments every call written to the profile sends: they exist, and only they and `scope` may be required. */
  readonly needs: readonly string[];
  /**
   * The keys of `changes`, for a write. A manifest takes its values from one object argument
   * (`values_arg`), so a write carries them there and not in arguments of their own.
   */
  readonly changes?: Readonly<Record<string, ArgumentType>>;
  /** `required`: pages by `page` and `page_size`, or by `cursor` and `page_size`. `declared`: either, or `none`. */
  readonly paging?: 'required' | 'declared';
  /** The profile operations a write's manifest may read before through. */
  readonly readBefore?: readonly string[];
  /** A record of this read has `open`. */
  readonly open?: true;
}

const PROFILE: Readonly<Record<string, ProfileEntry>> = {
  search: {
    risk: 'read',
    needs: ['fields'],
    args: { q: 'string', state: 'any', open: 'boolean', labels: 'strings', milestone: 'string', page: 'integer', cursor: 'string', page_size: 'integer', fields: 'strings', ids: 'strings' },
    paging: 'required',
    open: true,
  },
  get_many: { risk: 'read', needs: ['ids', 'fields'], args: { ids: 'strings', fields: 'strings' }, paging: 'declared', open: true },
  update_fields: { risk: 'write', needs: ['ids', 'changes'], args: { ids: 'strings' }, changes: { title: 'string', state: 'any', milestone: 'string' }, readBefore: ['get_many', 'search'] },
  set_labels: { risk: 'write', needs: ['ids', 'changes'], args: { ids: 'strings' }, changes: { labels: 'strings' }, readBefore: ['get_many', 'search'] },
  comment: { risk: 'write_opaque', needs: ['id', 'body'], args: { id: 'string', body: 'string' } },
  milestones: { risk: 'read', needs: ['fields'], args: { state: 'any', open: 'boolean', ids: 'strings', fields: 'strings', page: 'integer', cursor: 'string', page_size: 'integer' }, paging: 'declared', open: true },
  close_milestone: { risk: 'write', needs: ['ids', 'changes'], args: { ids: 'strings' }, changes: { open: 'boolean' }, readBefore: ['milestones'] },
};

const TYPE_TEXT: Readonly<Record<Exclude<ArgumentType, 'any'>, string>> = {
  string: 'a string',
  strings: 'an array of strings',
  boolean: 'a boolean',
  integer: 'an integer',
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The JSON Schema types a property allows, without `null` (an argument may be nullable). */
function typesOf(schema: unknown): readonly string[] {
  if (!isRecord(schema)) return [];
  const type = schema.type;
  const all = typeof type === 'string' ? [type] : Array.isArray(type) ? type.filter((t): t is string => typeof t === 'string') : [];
  return all.filter((t) => t !== 'null');
}

function hasType(schema: unknown, wanted: Exclude<ArgumentType, 'any'>): boolean {
  const types = typesOf(schema);
  if (wanted !== 'strings') return types.length === 1 && types[0] === wanted;
  if (types.length !== 1 || types[0] !== 'array' || !isRecord(schema)) return false;
  const items = typesOf(schema.items);
  return items.length === 1 && items[0] === 'string';
}

const kindOf = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'a list' : typeof value === 'object' ? 'an object' : `a ${typeof value}`);

/** Where the operations of a preset differ from the tracker profile; empty when they do not. */
export function trackerProfileFindings(input: TrackerProfileInput): readonly TrackerProfileFinding[] {
  const prefix = input.prefix ?? 'issues';
  const findings: TrackerProfileFinding[] = [];
  for (const operation of input.operations) {
    if (!operation.id.startsWith(`${prefix}.`)) continue;
    const entry = Object.hasOwn(PROFILE, operation.id.slice(prefix.length + 1)) ? PROFILE[operation.id.slice(prefix.length + 1)] : undefined;
    if (entry === undefined) continue;
    const say = (message: string): void => {
      findings.push({ operation: operation.id, message });
    };
    const named = (names: readonly string[]): string => names.map((name) => `${prefix}.${name}`).join(' or ');

    if (operation.risk !== entry.risk) say(`risk is ${operation.risk}, the profile says ${entry.risk}`);

    const properties = isRecord(operation.inputSchema) && isRecord(operation.inputSchema.properties) ? operation.inputSchema.properties : {};
    for (const [name, schema] of Object.entries(properties)) {
      if (name === 'scope') {
        if (!hasType(schema, 'string')) say('the argument scope must be a string');
        continue;
      }
      if (name === 'changes' && entry.changes !== undefined) {
        const keys = isRecord(schema) && typesOf(schema).join() === 'object' && isRecord(schema.properties) ? schema.properties : undefined;
        if (keys === undefined) {
          say('the argument changes must be an object');
          continue;
        }
        for (const [key, keySchema] of Object.entries(keys)) {
          const wantedKey = Object.hasOwn(entry.changes, key) ? entry.changes[key] : undefined;
          if (wantedKey === undefined) say(`changes takes the key ${key}, which the profile does not have for it`);
          else if (wantedKey !== 'any' && !hasType(keySchema, wantedKey)) say(`the key ${key} of changes must be ${TYPE_TEXT[wantedKey]}`);
        }
        continue;
      }
      const wanted = Object.hasOwn(entry.args, name) ? entry.args[name] : undefined;
      if (wanted === undefined) say(`takes the argument ${name}, which the profile does not have for it`);
      else if (wanted !== 'any' && !hasType(schema, wanted)) say(`the argument ${name} must be ${TYPE_TEXT[wanted]}`);
    }

    for (const name of entry.needs) if (!Object.hasOwn(properties, name)) say(`has no argument ${name}`);
    const required = isRecord(operation.inputSchema) && Array.isArray(operation.inputSchema.required) ? operation.inputSchema.required : [];
    for (const name of required) {
      if (typeof name === 'string' && name !== 'scope' && !entry.needs.includes(name)) say(`requires the argument ${name}, which the profile leaves optional`);
    }

    if (entry.paging !== undefined) {
      if (Object.hasOwn(properties, 'cursor') && Object.hasOwn(properties, 'page')) say('takes both cursor and page; a list pages by one of them');
      const { paging, cursorPaging } = operation;
      // The page declaration of either form: the argument that says where a page starts, and the one the profile names for it.
      const declared =
        cursorPaging !== undefined
          ? { startArg: cursorPaging.cursorArg, wanted: 'cursor', ...cursorPaging }
          : paging === undefined || paging === 'none'
            ? undefined
            : { startArg: paging.pageArg, wanted: 'page', ...paging };
      if (declared !== undefined) {
        if (declared.startArg !== declared.wanted || declared.pageSizeArg !== 'page_size') {
          say(`pages by ${declared.startArg} and ${declared.pageSizeArg}; the profile says ${declared.wanted} and page_size`);
        }
        if (operation.maxItems !== undefined && declared.pageSize > operation.maxItems) {
          say(`its page of ${String(declared.pageSize)} is larger than the ${String(operation.maxItems)} records an answer may hold`);
        }
      } else if (paging === undefined) {
        say(
          entry.paging === 'required'
            ? 'declares no paging; the profile pages it by page and page_size, or by cursor and page_size'
            : 'declares no paging; a list read declares page and page_size, cursor and page_size, or none',
        );
      } else if (entry.paging === 'required') {
        say('declares paging none; the profile pages it by page and page_size, or by cursor and page_size');
      }
    }

    if (entry.readBefore !== undefined) {
      const readBefore = isRecord(operation.manifest) && isRecord(operation.manifest.readBefore) ? operation.manifest.readBefore.operation : undefined;
      const allowed = entry.readBefore.map((name) => `${prefix}.${name}`);
      if (typeof readBefore !== 'string' || !allowed.includes(readBefore)) say(`a write needs a manifest that reads before through ${named(entry.readBefore)}`);
    }

    if (entry.risk === 'read') {
      const record = Object.hasOwn(input.records, operation.id) ? input.records[operation.id] : undefined;
      if (record === undefined) {
        say('no recorded record was given to check');
      } else {
        if (!Object.hasOwn(record, 'id')) say('a record has no id');
        else if (typeof record.id !== 'string') say(`the id of a record is ${kindOf(record.id)}, the profile says a string`);
        if (entry.open === true) {
          if (!Object.hasOwn(record, 'open')) say('a record has no open');
          else if (typeof record.open !== 'boolean') say(`open of a record is ${kindOf(record.open)}, the profile says a boolean`);
        }
        // Fields a record may leave out, in the one form a process or a report can compare.
        if (Object.hasOwn(record, 'labels') && !(Array.isArray(record.labels) && record.labels.every((label) => typeof label === 'string'))) say('labels of a record must be a list of names');
        if (operation.id !== `${prefix}.milestones` && Object.hasOwn(record, 'milestone') && record.milestone !== null && typeof record.milestone !== 'string') {
          say(`milestone of a record is ${kindOf(record.milestone)}, the profile says a title or null`);
        }
      }
    }
  }
  return findings;
}

/** Throws one error that lists every finding, a line each; a preset's contract test calls it (PSET-14). */
export function trackerProfileContract(input: TrackerProfileInput): void {
  const findings = trackerProfileFindings(input);
  if (findings.length > 0) throw new Error(findings.map((f) => `${f.operation}: ${f.message}`).join('\n'));
}
