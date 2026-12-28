// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { ArgumentCheck, LoadedConfiguration } from '@mandate/config';
import type { Caller } from '@mandate/core';
import type { AuditDetails } from './audited-tool.js';
import type { ToolAnswer } from './tasks/task-result.js';
import type { ToolHints } from './tool-hints.js';
import type { Snapshot } from './tool-pipeline.js';
import type { WidgetKind } from './widget-bundles.js';

/** What a built-in handler receives besides its arguments (design 6.2). */
export interface BuiltinContext {
  readonly caller: Caller;
  readonly snapshot: Snapshot;
  readonly correlationId: string;
  /** The request declared the Tasks extension; only then may the handler answer with a task (MCP-7). */
  readonly tasks: boolean;
  /** Adds non-sensitive details to the `tool.call` audit row (AUD-1, SEC-3). */
  readonly report: (details: AuditDetails) => void;
}

/**
 * A platform tool that is not an operation (`ping`, the MCP-8 tools).
 * Available to every authenticated caller unless `visibleTo` narrows it; still validated, decided (rule
 * `builtin`) and audited like an operation.
 */
export interface BuiltinTool {
  readonly name: string;
  /** What a client shows for the tool (MCP-12). */
  readonly title: string;
  readonly description: string;
  /** JSON Schema published in `tools/list`. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Announced in `tools/list` (MCP-12). */
  readonly hints: ToolHints;
  /** Published as the tool's `_meta` in `tools/list` (for example MCP Apps `ui.visibility`). */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** The widget whose `ui://` resource `tools/list` links from this tool's `_meta` (MCP-5); not linked when its bundle is absent (MCP-6). */
  readonly widget?: WidgetKind;
  /**
   * Whether this caller sees the tool under this configuration. Absent means everyone. A caller it
   * is not visible to gets the unknown-tool answer on a call (MCP-2).
   */
  visibleTo?(caller: Caller, configuration: LoadedConfiguration): boolean;
  validate(args: unknown): ArgumentCheck;
  /** Receives arguments that passed `validate`. */
  handler(args: Readonly<Record<string, unknown>>, ctx: BuiltinContext): Promise<ToolAnswer>;
}
