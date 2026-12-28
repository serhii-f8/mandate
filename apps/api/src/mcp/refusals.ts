// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What a refused tool call answers (SEC-11): the text of the refusal, then one of five fixed
 * sentences that say what the caller can do next, and the fixed code in `structuredContent.code`.
 * The correlation ID is the only identifier a next step adds; no argument, credential or upstream
 * content enters one (SEC-3, SEC-5).
 */
import type { CallToolResult } from '@modelcontextprotocol/server';

export type NextStep = 'other_arguments' | 'prepare_again' | 'wait' | 'ask_administrator' | 'tell_operator';

/** The sentence of each next step; `n` is the seconds of `wait` and the correlation ID of `tell_operator`. */
export const NEXT_STEP_TEXT: Readonly<Record<NextStep, (n?: number | string) => string>> = {
  other_arguments: () => 'Call it again with other arguments.',
  prepare_again: () => 'Prepare the change-set again.',
  wait: (seconds) => `Wait ${String(seconds)} seconds and call it again.`,
  ask_administrator: () => 'Ask whoever administers this installation.',
  tell_operator: (correlationId) => `Give the correlation ID ${String(correlationId)} to the operator.`,
};

/** The wait named when nothing tells how long it takes: an upstream that is busy, an earlier plan step that has not completed. */
export const DEFAULT_WAIT_SECONDS = 60;

/** The next steps whose sentence takes no value. */
export type FixedStep = Exclude<NextStep, 'wait' | 'tell_operator'>;

type Structured = Readonly<Record<string, unknown>>;

export interface RefusalExtra {
  readonly seconds?: number;
  readonly correlationId?: string;
  /** What the refusal carries beside its code. */
  readonly structured?: Structured;
}

/** A refusal: `<text> <sentence>` and `{ ...structured, code }`. `wait` needs the seconds, `tell_operator` the correlation ID. */
export function refusal(code: string, text: string, next: FixedStep, extra?: RefusalExtra): CallToolResult;
export function refusal(code: string, text: string, next: 'wait', extra: RefusalExtra & { readonly seconds: number }): CallToolResult;
export function refusal(code: string, text: string, next: 'tell_operator', extra: RefusalExtra & { readonly correlationId: string }): CallToolResult;
export function refusal(code: string, text: string, next: NextStep, extra: RefusalExtra & { readonly seconds: number; readonly correlationId: string }): CallToolResult;
export function refusal(code: string, text: string, next: NextStep, extra: RefusalExtra = {}): CallToolResult {
  const sentence = NEXT_STEP_TEXT[next](next === 'wait' ? extra.seconds : extra.correlationId);
  return { isError: true, content: [{ type: 'text', text: `${text} ${sentence}` }], structuredContent: { ...extra.structured, code } };
}

const SENTENCE = new RegExp(
  ` (${[
    NEXT_STEP_TEXT.other_arguments(),
    NEXT_STEP_TEXT.prepare_again(),
    NEXT_STEP_TEXT.wait('\\d+'),
    NEXT_STEP_TEXT.ask_administrator(),
    NEXT_STEP_TEXT.tell_operator('\\S+'),
  ].join('|')})$`,
);

/** The next step a refusal text ends with, and the text before it; undefined when it ends with none. */
export function splitNextStep(text: string): { readonly lead: string; readonly sentence: string } | undefined {
  const match = SENTENCE.exec(text);
  return match?.[1] === undefined ? undefined : { lead: text.slice(0, match.index), sentence: match[1] };
}

/**
 * The last check before a tool result leaves (SEC-11): an error without a code gets `internal` and
 * the operator sentence, so no refusal is served without one. Anything else is returned unchanged.
 */
export function completeRefusal(answer: CallToolResult, correlationId: string): CallToolResult {
  if (answer.isError !== true) return answer;
  // `structuredContent` is `unknown` in the SDK type; only an object can carry a code.
  const raw = answer.structuredContent;
  const old = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Structured) : undefined;
  if (typeof old?.code === 'string') return answer;
  const structuredContent = { ...old, code: 'internal' };
  const sentence = NEXT_STEP_TEXT.tell_operator(correlationId);
  const first = answer.content.findIndex((block) => block.type === 'text');
  const oldJson = old === undefined ? undefined : JSON.stringify(old);
  const content = answer.content.map((block, i) => {
    if (block.type !== 'text') return block;
    if (i === first) return { ...block, text: `${block.text} ${sentence}` };
    // MCP-4: the text copy of the data stays a copy.
    return block.text === oldJson ? { ...block, text: JSON.stringify(structuredContent) } : block;
  });
  return { ...answer, content: first === -1 ? [...content, { type: 'text', text: sentence }] : content, structuredContent };
}
