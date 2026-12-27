// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * A declared process (PRC-1): an ordered list of steps, each a call of one operation, prepared
 * when it is reached from the process inputs and the results of earlier steps. There is no
 * expression language: arguments are literals and the closed set of references below (PRC-2).
 */

/** The only ways a step may refer to an input or to what an earlier step left. */
export type ProcessReference =
  | { readonly input: string }
  /** The list of one field over the items of an earlier list read. */
  | { readonly from: string; readonly items: string }
  /** One field of an earlier single-record read. */
  | { readonly from: string; readonly value: string }
  /** The number of items of an earlier list read. */
  | { readonly from: string; readonly count: true }
  /** The target IDs an earlier write step wrote. */
  | { readonly from: string; readonly targets: 'written' };

/** A tree of literals and references. A mapping whose keys are exactly those of one reference is that reference. */
export type ArgTemplate = null | string | number | boolean | readonly ArgTemplate[] | { readonly [key: string]: ArgTemplate };

export type ProcessLiteral = string | number | boolean | null;
export type ProcessOperand = ProcessReference | { readonly value: ProcessLiteral };

/** The predicate set of manifest checks, with references as operands. */
export type ProcessPredicate =
  | { readonly present: ProcessReference }
  | { readonly absent: ProcessReference }
  | { readonly equals: readonly [ProcessReference, ProcessOperand] }
  | { readonly in: ProcessReference; readonly values: readonly Exclude<ProcessLiteral, null>[] }
  /** The value is one of a field over the items of an earlier list read: what ties a name to the record an ID names. */
  | { readonly in: ProcessReference; readonly of: { readonly from: string; readonly items: string } };

/** Every predicate must hold; otherwise the run stops with `code`. */
export interface ProcessRequirement {
  readonly code: string;
  readonly require: readonly ProcessPredicate[];
}

export interface ProcessStep {
  readonly id: string;
  /** The operation ID the step calls; absent on a `wait` step, which calls nothing (PRC-11). */
  readonly call?: string;
  readonly args: ArgTemplate;
  readonly require: readonly ProcessRequirement[];
  /** `auto` submits a write step for approval as the starter when approval is required; never starts one nobody confirmed. */
  readonly submit: 'manual' | 'auto';
  /** PRC-11: the run waits this long at the step, then goes on. */
  readonly wait?: { readonly seconds: number };
  /** PRC-12: the step's read is repeated until its requirements hold; they are over the record it reads. */
  readonly poll?: { readonly everySeconds: number; readonly timeoutSeconds: number };
}

export interface ProcessDefinition {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly steps: readonly ProcessStep[];
}

/** What a finished step left for later ones: a read's items (reduced to the referenced fields) or a write's targets. */
export type StepResult =
  | { readonly kind: 'list'; readonly items: readonly Readonly<Record<string, unknown>>[] }
  | { readonly kind: 'record'; readonly value: Readonly<Record<string, unknown>> }
  | { readonly kind: 'write'; readonly written: readonly string[] }
  /** PRC-11, PRC-12: a wait step that is waiting; `until` is when a timer ends or a polled read gives up (ISO time). */
  | { readonly kind: 'wait'; readonly until: string }
  /** The step was skipped because a list it depends on was empty. A later step that takes a list from it is skipped too; no requirement over it holds. */
  | { readonly kind: 'skipped' };

/** TRG-1: what starts a process without a person: a schedule, as a service account, with a fixed input. */
export interface TriggerDefinition {
  readonly id: string;
  readonly processId: string;
  readonly schedule: { readonly cron: string; readonly timezone: string };
  /** The `client_id` of the service account the run starts as. */
  readonly as: string;
  readonly input: Readonly<Record<string, unknown>>;
}
