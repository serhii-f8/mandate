// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { Caller } from '@mandate/core';
import { createBuiltinTools, pingTool, type BuiltinToolDeps, type ExclusionWiring } from './builtin-tools.js';
import { isTaskAnswer, type ToolAnswer } from './tasks/task-result.js';

/** Narrows an answer to a plain tool result; these tests never ask for a task. */
function plain(answer: ToolAnswer): CallToolResult {
  if (isTaskAnswer(answer)) throw new Error('unexpected task answer');
  return answer;
}

const caller: Caller = { subject: 'alice', groups: [] };
// The ping handler uses nothing from the context but the caller.
const ctx = { caller, snapshot: undefined as never, correlationId: 'c', tasks: false, report: () => undefined };

describe('ping built-in tool', () => {
  it('answers pong', async () => {
    const result = plain(await pingTool.handler({}, ctx));
    expect(result.content).toEqual([{ type: 'text', text: 'pong' }]);
    expect(result.structuredContent).toMatchObject({ pong: true, message: null });
  });

  it('echoes the message', async () => {
    const result = plain(await pingTool.handler({ message: 'hi' }, ctx));
    expect(result.content).toEqual([{ type: 'text', text: 'pong: hi' }]);
    expect(typeof (result.structuredContent as { serverTime: unknown }).serverTime).toBe('string');
  });

  it('limits the message to 200 characters and rejects unknown arguments', () => {
    expect(pingTool.validate({ message: 'x'.repeat(200) })).toEqual({ ok: true });
    expect(pingTool.validate({ message: 'x'.repeat(201) }).ok).toBe(false);
    expect(pingTool.validate({ other: 1 }).ok).toBe(false);
  });

  it('publishes a JSON Schema with an object root', () => {
    expect(pingTool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
  });
});

describe('MCP-12 MCP-13 SEC-6 what the built-in tools say of themselves', () => {
  // Nothing of the dependencies is used before a call but the public URL.
  const tools = createBuiltinTools({ publicUrl: new URL('https://mandate.example.test'), processRuns: {} } as unknown as BuiltinToolDeps, {} as ExclusionWiring);

  it('MCP-12 MCP-13 every built-in tool has a title, three boolean hints, a name of at most 64 and a description of at most 2000 that does not address the reader', () => {
    expect(tools).toHaveLength(14);
    for (const tool of tools) {
      expect(tool.title.trim(), tool.name).not.toBe('');
      expect(Object.entries(tool.hints).map(([hint, value]) => [hint, typeof value]).sort(), tool.name).toEqual([
        ['destructiveHint', 'boolean'],
        ['openWorldHint', 'boolean'],
        ['readOnlyHint', 'boolean'],
      ]);
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
      expect(tool.description.length, tool.name).toBeGreaterThan(0);
      expect(tool.description.length, tool.name).toBeLessThanOrEqual(2000);
      expect(tool.description, tool.name).not.toMatch(/you must/i);
      expect(tool.description, tool.name).not.toMatch(/(?:^|[.!?:;]\s+)(?:Pass|Call|Use|Always)\b/i);
    }
    expect(new Set(tools.map((tool) => tool.title)).size).toBe(tools.length);
  });
});
