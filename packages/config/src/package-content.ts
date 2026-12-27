// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Processes and reports carried by a preset package (EXT-4). A packaged file has the format of the
 * configuration's `processes` or `reports`, with two differences: an operation is named through a
 * slot (`call: { slot, operation }`) that the installation binds to one of its connections, and a
 * process carries no trigger. The calls are rewritten to operation IDs here; everything else is
 * checked by the passes that check the configuration's own processes and reports.
 */
import { processSchema, type ProcessConfig } from './process-schema.js';
import type { At, Located } from './registry.js';
import { reportSchema, type ReportConfig } from './report-schema.js';
import { PARSE_PARAMS, schemaIssues } from './schema.js';
import type { SourceDocument } from './yaml-source.js';

export type PackagedKind = 'processes' | 'reports';

export interface PackagedFile {
  readonly kind: PackagedKind;
  readonly source: SourceDocument;
}

/** What a package's files say without an installation: the IDs they declare and the slots they use. */
export interface PackagedSummary {
  readonly processes: readonly string[];
  readonly reports: readonly string[];
  readonly slots: readonly string[];
}

/** A call a packaged file makes, after its slot was resolved. */
export interface PackagedCall {
  readonly source: SourceDocument;
  readonly path: readonly PropertyKey[];
  readonly slot: string;
  readonly operation: string;
  readonly resolved: string;
  readonly connection: string;
}

export interface BoundContent {
  readonly processes: Located<ProcessConfig>[];
  readonly reports: Located<ReportConfig>[];
  readonly calls: PackagedCall[];
  /** Something the files declare did not load; its ID is unknown to the passes that follow. */
  incomplete: boolean;
}

export const MAX_PACKAGED_ITEMS = 50;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The call sites of one item: the mapping that holds `call` and the path of that key. */
function callSites(kind: PackagedKind, item: Record<string, unknown>, path: readonly PropertyKey[]): { holder: Record<string, unknown>; path: readonly PropertyKey[] }[] {
  const sites: { holder: Record<string, unknown>; path: readonly PropertyKey[] }[] = [];
  const list = kind === 'processes' ? item.steps : item.sources;
  if (!Array.isArray(list)) return sites;
  list.forEach((entry: unknown, index) => {
    if (!isRecord(entry)) return;
    const base = [...path, kind === 'processes' ? 'steps' : 'sources', index];
    if ('call' in entry) sites.push({ holder: entry, path: [...base, 'call'] });
    const poll = entry.wait_until;
    if (kind === 'processes' && isRecord(poll) && 'call' in poll) sites.push({ holder: poll, path: [...base, 'wait_until', 'call'] });
  });
  return sites;
}

function slotCall(call: unknown): { slot: string; operation: string } | undefined {
  if (!isRecord(call)) return undefined;
  const { slot, operation } = call;
  if (Object.keys(call).length !== 2 || typeof slot !== 'string' || typeof operation !== 'string') return undefined;
  return /^[a-z][a-z0-9_-]{0,62}$/.test(slot) && operation.length > 0 && operation.length <= 64 ? { slot, operation } : undefined;
}

function itemsOf(file: PackagedFile): readonly unknown[] {
  const value = file.source.value;
  const list = isRecord(value) ? value[file.kind] : undefined;
  return Array.isArray(list) ? list : [];
}

export function packagedSummary(files: readonly PackagedFile[]): PackagedSummary {
  const ids: Record<PackagedKind, string[]> = { processes: [], reports: [] };
  const slots = new Set<string>();
  for (const file of files) {
    itemsOf(file).forEach((item, index) => {
      if (!isRecord(item)) return;
      if (typeof item.id === 'string') ids[file.kind].push(item.id);
      for (const site of callSites(file.kind, item, [file.kind, index])) {
        const call = slotCall(site.holder.call);
        if (call !== undefined) slots.add(call.slot);
      }
    });
  }
  return { processes: ids.processes.sort(byCodePoint), reports: ids.reports.sort(byCodePoint), slots: [...slots].sort(byCodePoint) };
}

export interface BindContentInput {
  readonly files: readonly PackagedFile[];
  /** Put in front of every ID the package contributes, so one package may be installed twice. */
  readonly idPrefix?: string;
  /** The operation ID and the connection of a slot's operation; undefined for a slot that is not bound (reported at the entry). */
  readonly operationOf: (slot: string, operation: string) => { readonly id: string; readonly connection: string } | undefined;
  readonly at: At;
}

export function bindPackagedContent(input: BindContentInput): BoundContent {
  const out: BoundContent = { processes: [], reports: [], calls: [], incomplete: false };
  for (const file of input.files) {
    const { kind, source } = file;
    const at = (path: readonly PropertyKey[], message: string): void => {
      input.at(source, path, message);
    };
    const value = source.value;
    if (!isRecord(value)) {
      at([], 'must be a mapping');
      out.incomplete = true;
      continue;
    }
    let sound = true;
    for (const key of Object.keys(value)) {
      if (key === 'version' || key === kind) continue;
      at([key], `a packaged ${kind} file holds \`version\` and \`${kind}\` only`);
      sound = false;
    }
    if (value.version !== 1) {
      at(['version'], 'must be 1');
      sound = false;
    }
    const list = value[kind];
    if (!Array.isArray(list) || list.length > MAX_PACKAGED_ITEMS) {
      at([kind], `must be a list of at most ${String(MAX_PACKAGED_ITEMS)}`);
      sound = false;
    }
    if (!sound || !Array.isArray(list)) {
      out.incomplete = true;
      continue;
    }

    list.forEach((raw: unknown, index) => {
      const path = [kind, index];
      if (!isRecord(raw)) {
        at(path, 'must be a mapping');
        out.incomplete = true;
        return;
      }
      // A copy: the calls are rewritten, and the file's own value stays what was read.
      const item = structuredClone(raw);
      let usable = true;
      if (kind === 'processes' && 'triggers' in item) {
        at([...path, 'triggers'], 'a packaged process carries no trigger; declare it under `triggers` of the `presets` entry');
        usable = false;
      }
      const calls: PackagedCall[] = [];
      for (const site of callSites(kind, item, path)) {
        const call = slotCall(site.holder.call);
        if (call === undefined) {
          at(site.path, 'must be { slot, operation }: a package names operations through slots');
          usable = false;
          continue;
        }
        const target = input.operationOf(call.slot, call.operation);
        if (target === undefined) {
          usable = false;
          continue;
        }
        site.holder.call = target.id;
        calls.push({ source, path: site.path, slot: call.slot, operation: call.operation, resolved: target.id, connection: target.connection });
      }
      if (!usable) {
        out.incomplete = true;
        return;
      }
      if (input.idPrefix !== undefined && typeof item.id === 'string') item.id = `${input.idPrefix}.${item.id}`;
      if (kind === 'processes') {
        const parsed = processSchema.safeParse(item, PARSE_PARAMS);
        for (const issue of schemaIssues(parsed)) at([...path, ...issue.path], issue.message);
        if (!parsed.success) {
          out.incomplete = true;
          return;
        }
        out.processes.push({ value: parsed.data, source, path });
      } else {
        const parsed = reportSchema.safeParse(item, PARSE_PARAMS);
        for (const issue of schemaIssues(parsed)) at([...path, ...issue.path], issue.message);
        if (!parsed.success) {
          out.incomplete = true;
          return;
        }
        out.reports.push({ value: parsed.data, source, path });
      }
      out.calls.push(...calls);
    });
  }
  return out;
}
