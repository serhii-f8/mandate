// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What the load remarks on in the tool an operation, a process or a report is served as
 * (MCP-12, MCP-13, SEC-6). Warnings only (ADR 0085): the configuration loads as it did. A tool warned
 * about is served all the same, except an operation whose name is over 64 characters.
 */
import { servedTitle } from '@mandate/core';

/** SEC-6: what a description that addresses the model says; matched as whole words, in any case. */
export const INSTRUCTION_PHRASES: readonly string[] = ['ignore', 'you must', 'always call', 'before any other tool', 'do not tell'];

/** The words of a phrase may be apart by any white space, as in a literal YAML block. */
const PATTERNS = INSTRUCTION_PHRASES.map((phrase) => ({ phrase, pattern: new RegExp(`\\b${phrase.replaceAll(' ', '\\s+')}\\b`, 'i') }));

/**
 * MCP-13. `operation_prefix` is applied after the schema's check, and only it makes a longer name: it
 * lengthens the operation ID itself, which no grant and no override can then name.
 */
const MAX_TOOL_NAME = 64;

export function untitledWarning(title: string | undefined, id: string): string | undefined {
  const served = servedTitle(title, id);
  return served === title ? undefined : `operation_without_title: no title is configured; "${served}" is served`;
}

export function toolNameWarning(name: string): string | undefined {
  return name.length <= MAX_TOOL_NAME
    ? undefined
    : `tool_name_too_long: ${name} has ${String(name.length)} characters; no grant can name an operation over ${String(MAX_TOOL_NAME)}, so it is served to nobody; shorten operation_prefix`;
}

export function instructionWarning(description: string | undefined): string | undefined {
  const found = description === undefined ? undefined : PATTERNS.find(({ pattern }) => pattern.test(description));
  return found === undefined ? undefined : `description_reads_as_instruction: the description contains "${found.phrase}"; a description says what the tool does`;
}
