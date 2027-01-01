// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { diffConfigurations } from './diff.js';
import { BUILTIN_TOOL_NAMES, loadConfigurationSources, TOOL_NAMES_ADDED, type LoadedConfiguration } from './load.js';
import { processStartCheck } from './process-grant.js';
import { isCursorPaging } from './processes.js';

const BASE = `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: issues.search
    connection: tracker
    risk: read
    title: Issues
    description: Search issues.
    upstream: { method: GET, path: /issues, query: { milestone: { arg: milestone }, state: { arg: state }, page: { arg: page }, limit: { arg: limit } }, response: { items: $, fields_from_arg: fields } }
    input_schema:
      type: object
      properties: { milestone: { type: string }, state: { type: string }, page: { type: integer }, limit: { type: integer }, fields: { type: array, items: { type: string } } }
      required: [fields]
      additionalProperties: false
    fields_arg: fields
    paging: { page_arg: page, page_size_arg: limit }
  - id: issues.closed_fields
    connection: tracker
    risk: read
    title: Issues
    description: Search issues, closed field list.
    upstream: { method: GET, path: /closed, response: { items: $, fields_from_arg: fields } }
    input_schema: { type: object, properties: { fields: { type: array, items: { type: string, enum: [id, title] } } }, required: [fields] }
    fields_arg: fields
    paging: none
  - id: issues.unpaged
    connection: tracker
    risk: read
    title: Issues
    description: Search issues, paging not declared.
    upstream: { method: GET, path: /unpaged }
    input_schema: { type: object, properties: { state: { type: string } } }
  - id: issues.comment
    connection: tracker
    risk: write_opaque
    title: Issues
    description: Comment on issues.
    upstream: { method: POST, path: /comments }
    input_schema: { type: object, properties: { ids: { type: array, items: { type: string } }, body: { type: string } }, required: [ids] }
`;
const ROLES = `roles:
  - id: release_manager
    grants:
      - { operation: issues.search }
      - { operation: issues.comment }
    approval: { required: always, steps: [{ role: approver }] }
    processes: [release.close]
  - id: approver
    grants: []
`;
const process = (steps: string, extra = '') => `processes:
  - id: release.close
    title: Close a release
    input_schema: { type: object, properties: { milestone: { type: string } }, required: [milestone] }
${extra}    steps:
${steps}`;
const GOOD_STEPS = `      - { id: open, call: issues.search, args: { milestone: { input: milestone }, state: open, fields: [id] } }
      - id: comment
        call: issues.comment
        submit: auto
        require:
          - { code: nothing_open, require: [{ equals: [{ from: open, count: true }, { value: 0 }] }] }
        args: { ids: { from: open, items: id }, body: Released. }
      - { id: after, call: issues.search, args: { state: closed, fields: [id] }, require: [{ code: wrote, require: [{ present: { from: comment, targets: written } }] }] }
`;

async function load(...parts: string[]) {
  return loadConfigurationSources([{ file: 'config.yaml', text: BASE + parts.join('') }]);
}
async function loaded(...parts: string[]): Promise<LoadedConfiguration> {
  const result = await load(...parts);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.configuration;
}
async function messages(...parts: string[]): Promise<string[]> {
  const result = await load(...parts);
  return result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`);
}

describe('PRC-1 loading processes', () => {
  it('a valid process loads as a definition with its validator, and paging and run settings are read', async () => {
    const config = await loaded(ROLES, process(GOOD_STEPS), 'process_runs: { expire_after_hours: 48 }\n');
    const definition = config.processes.get('release.close');
    expect(definition?.title).toBe('Close a release');
    expect(definition?.steps.map((s) => [s.id, s.call, s.submit])).toEqual([['open', 'issues.search', 'manual'], ['comment', 'issues.comment', 'auto'], ['after', 'issues.search', 'manual']]);
    expect(definition?.steps[1]?.args).toEqual({ ids: { from: 'open', items: 'id' }, body: 'Released.' });
    expect(definition?.inputSchema).toMatchObject({ type: 'object', required: ['milestone'] });
    expect(config.processValidators.get('release.close')?.({ milestone: '1.0' })).toEqual({ ok: true });
    expect(config.processValidators.get('release.close')?.({}).ok).toBe(false);
    expect(config.paging.get('issues.search')).toEqual({ pageArg: 'page', pageSizeArg: 'limit', pageSize: 100 });
    expect(config.paging.has('issues.unpaged')).toBe(false);
    expect(config.processRuns).toEqual({ expireAfterHours: 48 });
  });

  it('without the keys there are no processes and runs expire after 168 hours', async () => {
    const config = await loaded();
    expect(config.processes.size).toBe(0);
    expect(config.processRuns).toEqual({ expireAfterHours: 168 });
  });

  it.each([
    ['a duplicate process ID', process(GOOD_STEPS) + `  - { id: release.close, title: Again, input_schema: { type: object }, steps: [{ id: a, call: issues.unpaged }] }\n`, 'processes[1].id: duplicate ID'],
    ['a process named like an operation', `processes:\n  - { id: issues.search, title: T, input_schema: { type: object }, steps: [{ id: a, call: issues.unpaged }] }\n`, 'processes[0].id: is the name of an operation or a built-in tool'],
    ['a process named like a built-in tool', `processes:\n  - { id: get_changeset, title: T, input_schema: { type: object }, steps: [{ id: a, call: issues.unpaged }] }\n`, 'processes[0].id: is the name of an operation or a built-in tool'],
    ['a duplicate step ID', process(`      - { id: a, call: issues.unpaged }\n      - { id: a, call: issues.unpaged }\n`), 'processes[0].steps[1].id: duplicate step ID'],
    ['a call of an undefined operation', process(`      - { id: a, call: issues.gone }\n`), 'processes[0].steps[0].call: names an operation that is not defined'],
    ['a reference to a later step', process(`      - { id: a, call: issues.unpaged, args: { state: { from: b, value: state } } }\n      - { id: b, call: issues.unpaged }\n`), 'processes[0].steps[0].args.state.from: refers to a step that is not before this one'],
    ['a reference to the step itself', process(`      - { id: a, call: issues.unpaged, args: { state: { from: a, value: state } } }\n`), 'processes[0].steps[0].args.state.from: refers to a step that is not before this one'],
    ['items of a write step', process(`      - { id: w, call: issues.comment, args: { ids: [x] } }\n      - { id: b, call: issues.comment, args: { ids: { from: w, items: id } } }\n`), 'processes[0].steps[1].args.ids.from: refers to a write step'],
    ['targets of a read step', process(`      - { id: r, call: issues.search, args: { fields: [id] } }\n      - { id: b, call: issues.comment, args: { ids: { from: r, targets: written } } }\n`), 'processes[0].steps[1].args.ids.from: refers to a read step'],
    ['items of a read without paging', process(`      - { id: r, call: issues.unpaged }\n      - { id: b, call: issues.comment, args: { ids: { from: r, items: id } } }\n`), 'processes[0].steps[1].args.ids.from: needs paging declared on operation issues.unpaged'],
    ['a count of a read without paging, in a requirement', process(`      - { id: r, call: issues.unpaged }\n      - { id: b, call: issues.unpaged, require: [{ code: c, require: [{ equals: [{ from: r, count: true }, { value: 0 }] }] }] }\n`), 'processes[0].steps[1].require[0].require[0].equals[0].from: needs paging declared on operation issues.unpaged'],
    ['a field the read does not request', process(`      - { id: r, call: issues.search, args: { fields: [id] } }\n      - { id: b, call: issues.comment, args: { ids: { from: r, items: number } } }\n`), 'processes[0].steps[1].args.ids.items: field number is not requested by step r'],
    ['an input that is not in input_schema', process(`      - { id: a, call: issues.unpaged, args: { state: { input: status } } }\n`), 'processes[0].steps[0].args.state.input: is not a property of input_schema'],
    ['an argument taken from an input that is not required', process(`      - { id: a, call: issues.unpaged, args: { state: { input: status } } }\n`).replace('properties: { milestone: { type: string } }', 'properties: { milestone: { type: string }, status: { type: string } }'), 'processes[0].steps[0].args.state.input: must be a required property of input_schema'],
    ['a value taken from a list read', process(`      - { id: r, call: issues.search, args: { fields: [id] } }\n      - { id: b, call: issues.unpaged, args: { state: { from: r, value: id } } }\n`), 'processes[0].steps[1].args.state.from: refers to a list read'],
    ['an argument the operation does not have', process(`      - { id: r, call: issues.search, args: { fields: [id], bogus: 1 } }\n`), "processes[0].steps[0].args.bogus: is not an argument of operation issues.search"],
    ['a missing required argument', process(`      - { id: r, call: issues.search, args: { state: open } }\n`), "processes[0].steps[0].args: lacks the required argument fields of operation issues.search"],
    ['literal arguments the operation refuses', process(`      - { id: r, call: issues.search, args: { fields: [id], page: first } }\n`), "processes[0].steps[0].args: do not match the input_schema of operation issues.search"],
    ['a field outside the closed list of the read', process(`      - { id: r, call: issues.closed_fields, args: { fields: { from: zero, items: id } } }\n      - { id: b, call: issues.comment, args: { ids: { from: r, items: nosuch } } }\n`).replace('    steps:\n', '    steps:\n      - { id: zero, call: issues.search, args: { fields: [id] } }\n'), 'field nosuch is not a field of operation issues.closed_fields'],
    ['an input_schema that is not an object', `processes:\n  - { id: p.one, title: T, input_schema: { type: array }, steps: [{ id: a, call: issues.unpaged }] }\n`, 'processes[0].input_schema'],
    ['a reference nested in an array', process(`      - { id: b, call: issues.comment, args: { ids: [{ from: nowhere, value: id }] } }\n`), 'processes[0].steps[0].args.ids[0].from: refers to a step that is not before this one'],
  ])('refuses %s', async (_name, yaml, expected) => {
    const found = await messages(yaml);
    expect(found.join('\n')).toContain(expected);
  });

  it('PRC-5 refuses paging that names an argument the operation does not have', async () => {
    const yaml = BASE.replace('paging: { page_arg: page, page_size_arg: limit }', 'paging: { page_arg: page, page_size_arg: per_page }');
    const result = await loadConfigurationSources([{ file: 'config.yaml', text: yaml }]);
    expect(result.ok ? '' : result.issues.map((i) => `${i.path}: ${i.message}`).join('\n')).toContain('operations[0].paging.page_size_arg: is not an argument of the operation');
  });

  it('PRC-5 CFG-2 a page larger than an answer of the operation may be loads with a warning; a page of exactly that size does not', async () => {
    const warnings = async (yaml: string) => {
      const result = await loadConfigurationSources([{ file: 'config.yaml', text: yaml }]);
      return result.ok ? result.warnings.map((w) => `${w.path}: ${w.message}`) : result.issues;
    };
    // The answer limit is 100 unless the operation sets response.max_items.
    expect(await warnings(BASE.replace('paging: { page_arg: page, page_size_arg: limit }', 'paging: { page_arg: page, page_size_arg: limit, page_size: 200 }'))).toEqual([
      'operations[0].paging.page_size: is larger than response.max_items (100): every full page would be cut short',
    ]);
    expect(await warnings(BASE.replace('paging: { page_arg: page, page_size_arg: limit }', 'paging: { page_arg: page, page_size_arg: limit, page_size: 100 }'))).toEqual([]);
    expect(await warnings(BASE)).toEqual([]);
  });

  it('PRC-5 CFG-2 a paging declaration whose page_arg equals its page_size_arg loads with a warning', async () => {
    const yaml = BASE.replace('paging: { page_arg: page, page_size_arg: limit }', 'paging: { page_arg: page, page_size_arg: page }');
    const result = await loadConfigurationSources([{ file: 'config.yaml', text: yaml }]);
    expect(result.ok ? result.warnings.map((w) => `${w.file} ${w.path}: ${w.message}`) : result.issues).toEqual([
      'config.yaml operations[0].paging.page_size_arg: names the same argument as page_arg: a read of this operation cannot be paged',
    ]);
    expect(result.ok ? result.warnings[0]?.line : undefined).toBeTypeOf('number');
  });

  it('CFG-2 a configuration with nothing to remark loads with an empty warnings list', async () => {
    const result = await load(ROLES, process(GOOD_STEPS));
    expect(result.ok ? result.warnings : result.issues).toEqual([]);
  });

  it('PRC-5 refuses paging on an operation that is not a read', async () => {
    const yaml = BASE.replace('    input_schema: { type: object, properties: { ids:', '    paging: none\n    input_schema: { type: object, properties: { ids:');
    const result = await loadConfigurationSources([{ file: 'config.yaml', text: yaml }]);
    expect(result.ok ? '' : result.issues.map((i) => `${i.path}: ${i.message}`).join('\n')).toContain('operations[3].paging: is for read operations');
  });

  it('process_runs may be set in one document only', async () => {
    const result = await loadConfigurationSources([
      { file: 'a.yaml', text: BASE + 'process_runs: { expire_after_hours: 1 }\n' },
      { file: 'b.yaml', text: 'version: 1\nprocess_runs: { expire_after_hours: 2 }\n' },
    ]);
    expect(result.ok ? '' : result.issues.map((i) => i.message).join('\n')).toContain('may be set in one document only');
  });

  it('PRC-13 NFR-18 an operation or a process that already has the name of a tool a minor version added keeps loading, with a warning that the built-in tool is not offered', async () => {
    const MESSAGE = 'is the name of a built-in tool since 1.6.0: the built-in tool is not offered while this has the name';
    const asOperation = await loadConfigurationSources([{ file: 'config.yaml', text: BASE.replace('id: issues.unpaged', 'id: list_process_runs') }]);
    expect(asOperation.ok ? asOperation.warnings.map((w) => `${w.path}: ${w.message}`) : asOperation.issues).toEqual([expect.stringMatching(/^operations\[\d+\]\.id: /)]);
    expect(asOperation.ok ? asOperation.warnings[0]?.message : '').toBe(MESSAGE);
    const asProcess = await load(process(GOOD_STEPS).replace('- id: release.close', '- id: list_process_runs'));
    expect(asProcess.ok ? asProcess.warnings.map((w) => `${w.path}: ${w.message}`) : asProcess.issues).toContain(`processes[0].id: ${MESSAGE}`);
    // A name of 1.5.0 is still refused: nothing that loaded then had it.
    expect(BUILTIN_TOOL_NAMES).not.toContain('list_process_runs');
    expect(TOOL_NAMES_ADDED).toEqual(['list_process_runs']);
  });

  it('MCP-2 an operation named get_process_run or cancel_process_run stops loading', async () => {
    for (const name of ['get_process_run', 'cancel_process_run']) {
      const result = await loadConfigurationSources([{ file: 'config.yaml', text: BASE.replace('id: issues.unpaged', `id: ${name}`) }]);
      expect(result.ok ? '' : result.issues.map((i) => i.message).join('\n'), name).toContain('is reserved for a built-in tool');
    }
  });
});

describe('PRC-3 granting processes to roles', () => {
  it('a role lists the processes it may start', async () => {
    const config = await loaded(ROLES, process(GOOD_STEPS));
    expect([...(config.processGrants.get('release_manager') ?? [])]).toEqual(['release.close']);
    expect(config.processGrants.has('approver')).toBe(false);
  });

  it('refuses a role that names a process that is not defined', async () => {
    expect((await messages(ROLES)).join('\n')).toContain('roles[0].processes[0]: names a process that is not defined');
  });

  it('a role may be granted a process without one of its operations: the start decides (PRC-4)', async () => {
    const roles = ROLES.replace('      - { operation: issues.comment }\n', '');
    expect((await load(roles, process(GOOD_STEPS))).ok).toBe(true);
  });
});

describe('PRC-2 an optional input', () => {
  it('may be used in a requirement, where absent is a meaning of its own', async () => {
    const yaml = process(`      - { id: a, call: issues.unpaged, require: [{ code: no_status, require: [{ present: { input: status } }] }] }\n`).replace('properties: { milestone: { type: string } }', 'properties: { milestone: { type: string }, status: { type: string } }');
    expect(await messages(yaml)).toEqual([]);
  });
});

describe('ADR 0085 what a process loads with a warning for', () => {
  const warningsOf = async (...parts: string[]): Promise<string[]> => {
    const result = await load(...parts);
    return result.ok ? result.warnings.map((w) => `${w.path}: ${w.message}`) : [`refused: ${JSON.stringify(result.issues)}`];
  };

  it('PRC-3 CFG-2 a role that lists a process without granting an operation it calls loads with a warning naming the operation', async () => {
    const roles = ROLES.replace('      - { operation: issues.comment }\n', '');
    expect(await warningsOf(roles, process(GOOD_STEPS))).toEqual(['roles[0].processes[0]: the role does not grant issues.comment, which this process calls: its start is refused']);
  });

  it('PRC-5 CFG-2 a step that sets a page argument itself loads with a warning: the platform sets it while it reads the pages', async () => {
    const steps = `      - { id: open, call: issues.search, args: { page: 2, limit: { input: milestone }, fields: [id] } }\n`;
    const roles = ROLES.replace('    processes: [release.close]\n', '    processes: [release.close]\n');
    expect(await warningsOf(roles, process(steps))).toEqual([
      'processes[0].steps[0].args.limit: is set by the platform while it reads the pages; this value is not sent',
      'processes[0].steps[0].args.page: is set by the platform while it reads the pages; this value is not sent',
    ]);
  });

  it('PRC-12 CFG-2 a wait_until whose arguments refer to the record it waits for loads with a warning', async () => {
    const poll = `      - id: green
        wait_until:
          call: issues.unpaged
          args: { state: { from: green, value: state } }
          require: [{ equals: [{ record: state }, { value: done }] }]
          every_seconds: 120
          timeout_seconds: 7200
`;
    const roles = ROLES.replace('      - { operation: issues.comment }', '      - { operation: issues.unpaged }');
    expect(await warningsOf(roles, process(poll))).toEqual(['processes[0].steps[0].wait_until.args.state.from: refers to the record this step is waiting for; the run stops when it gets here']);
  });
});

describe('PRC-5 paging by cursor', () => {
  const CURSOR = 'paging: { cursor_arg: cursor, page_size_arg: limit }';
  const CURSOR_BASE = BASE.replace('page: { arg: page }', 'cursor: { arg: cursor }')
    .replace('page: { type: integer }', 'cursor: { type: string }')
    .replace('response: { items: $,', 'response: { items: data, next_cursor: meta.next,')
    .replace('paging: { page_arg: page, page_size_arg: limit }', CURSOR);
  const loadText = (text: string) => loadConfigurationSources([{ file: 'config.yaml', text }]);
  const issuesOf = async (text: string): Promise<string[]> => {
    const result = await loadText(text);
    return result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`);
  };
  const warningsOf = async (text: string): Promise<string[]> => {
    const result = await loadText(text);
    return result.ok ? result.warnings.map((w) => `${w.path}: ${w.message}`) : [`refused: ${JSON.stringify(result.issues)}`];
  };

  it('PRC-5 paging by cursor loads without a remark, with the path of the next cursor in the mapping', async () => {
    const result = await loadText(CURSOR_BASE);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.warnings).toEqual([]);
    const paging = result.configuration.paging.get('issues.search');
    expect(paging).toEqual({ cursorArg: 'cursor', pageSizeArg: 'limit', pageSize: 100 });
    expect(isCursorPaging(paging)).toBe(true);
    expect(isCursorPaging(result.configuration.paging.get('issues.closed_fields'))).toBe(false);
    expect(isCursorPaging({ pageArg: 'page', pageSizeArg: 'limit', pageSize: 100 })).toBe(false);
    expect(isCursorPaging(undefined)).toBe(false);
    expect(result.configuration.bindings.get('issues.search')).toMatchObject({ mapping: { response: { items: 'data', nextCursor: 'meta.next' } } });
  });

  it.each([
    ['a cursor_arg the operation does not have', CURSOR_BASE.replace('cursor_arg: cursor', 'cursor_arg: after'), 'operations[0].paging.cursor_arg: is not an argument of the operation'],
    ['a page_size_arg the operation does not have', CURSOR_BASE.replace('page_size_arg: limit', 'page_size_arg: per_page'), 'operations[0].paging.page_size_arg: is not an argument of the operation'],
    ['a cursor_arg that is not a string', CURSOR_BASE.replace('cursor: { type: string }', 'cursor: { type: integer }'), 'operations[0].paging.cursor_arg: must be an optional string argument'],
    ['a cursor_arg that is required', CURSOR_BASE.replace('required: [fields]', 'required: [fields, cursor]'), 'operations[0].paging.cursor_arg: must be an optional string argument'],
    ['a mapping that does not say where the next cursor is', CURSOR_BASE.replace(' next_cursor: meta.next,', ''), 'operations[0].paging: needs response.next_cursor'],
  ])('PRC-5 paging by cursor refuses %s', async (_name, text, expected) => {
    expect(await issuesOf(text)).toEqual([expected]);
  });

  it('PRC-5 paging by cursor is for read operations', async () => {
    const text = CURSOR_BASE.replace('    input_schema: { type: object, properties: { ids:', `    ${CURSOR}\n    input_schema: { type: object, properties: { ids:`);
    expect(await issuesOf(text)).toEqual(['operations[3].paging: is for read operations']);
  });

  it('PRC-5 CONN-1 paging by cursor is refused on an MCP-backed operation, whose answer has no next cursor', async () => {
    const text = `version: 1
connections:
  - { id: tools, adapter: mcp, mcp_url: https://tools.example.test/mcp }
operations:
  - id: tools.search
    connection: tools
    risk: read
    description: Search.
    upstream: { tool: search, pin: "sha256:${'a'.repeat(64)}" }
    input_schema: { type: object, properties: { cursor: { type: string }, limit: { type: integer } } }
    ${CURSOR}
`;
    expect(await issuesOf(text)).toEqual(['operations[0].paging: by cursor is not available on an MCP-backed operation']);
  });

  it('PRC-5 CFG-2 paging by cursor warns of the same things as paging by page', async () => {
    expect(await warningsOf(CURSOR_BASE.replace('page_size_arg: limit', 'page_size_arg: cursor'))).toEqual([
      'operations[0].paging.page_size_arg: names the same argument as cursor_arg: a read of this operation cannot be paged',
    ]);
    expect(await warningsOf(CURSOR_BASE.replace(CURSOR, 'paging: { cursor_arg: cursor, page_size_arg: limit, page_size: 200 }'))).toEqual([
      'operations[0].paging.page_size: is larger than response.max_items (100): every full page would be cut short',
    ]);
  });

  it('PRC-5 CFG-2 response.next_cursor of an operation that does not page by cursor loads with a warning', async () => {
    const expected = ['operations[0].upstream.response.next_cursor: is not read: the operation does not page by cursor'];
    expect(await warningsOf(BASE.replace('response: { items: $,', 'response: { items: $, next_cursor: meta.next,'))).toEqual(expected);
    expect(await warningsOf(CURSOR_BASE.replace(CURSOR, 'paging: none'))).toEqual(expected);
    expect(await warningsOf(CURSOR_BASE.replace(`    ${CURSOR}\n`, ''))).toEqual(expected);
  });

  it('PRC-5 the binding names the next cursor only when the operation pages by one', async () => {
    const responseOf = async (text: string) => {
      const result = await loadText(text);
      if (!result.ok) throw new Error(JSON.stringify(result.issues));
      const binding = result.configuration.bindings.get('issues.search');
      if (binding?.kind !== 'http') throw new Error('issues.search has no HTTP binding');
      return binding.mapping.response;
    };
    expect(await responseOf(CURSOR_BASE)).toHaveProperty('nextCursor', 'meta.next');
    expect(await responseOf(CURSOR_BASE.replace(CURSOR, 'paging: none'))).not.toHaveProperty('nextCursor');
    expect(await responseOf(CURSOR_BASE.replace(`    ${CURSOR}\n`, ''))).not.toHaveProperty('nextCursor');
  });

  it('PRC-5 RPT-4 CFG-2 paging by cursor: a step or a report source that sets the cursor or the page size loads with a warning', async () => {
    const set = 'is set by the platform while it reads the pages; this value is not sent';
    const steps = `      - { id: open, call: issues.search, args: { cursor: abc, limit: 5, fields: [id] } }\n`;
    expect(await warningsOf(CURSOR_BASE + ROLES + process(steps))).toEqual([`processes[0].steps[0].args.cursor: ${set}`, `processes[0].steps[0].args.limit: ${set}`]);
    const report = `reports:
  - id: issues.open
    title: Open
    input_schema: { type: object, properties: {} }
    sources: [{ id: found, call: issues.search, args: { cursor: abc, limit: 5, fields: [id] } }]
    blocks: [{ stat: { title: Open, source: found, count: true } }]
`;
    expect(await warningsOf(CURSOR_BASE + report)).toEqual([`reports[0].sources[0].args.cursor: ${set}`, `reports[0].sources[0].args.limit: ${set}`]);
  });

  it('PRC-5 PRC-12 a read that pages by cursor is a list read: its items may be taken, a value and a wait_until may not', async () => {
    expect(await issuesOf(CURSOR_BASE + ROLES + process(GOOD_STEPS))).toEqual([]);
    const value = `      - { id: r, call: issues.search, args: { fields: [id] } }\n      - { id: b, call: issues.unpaged, args: { state: { from: r, value: id } } }\n`;
    expect(await issuesOf(CURSOR_BASE + process(value))).toEqual(['processes[0].steps[1].args.state.from: refers to a list read']);
    const poll = `      - { id: p, wait_until: { call: issues.search, args: { fields: [state] }, require: [{ equals: [{ record: state }, { value: done }] }], every_seconds: 120, timeout_seconds: 7200 } }\n`;
    expect(await issuesOf(CURSOR_BASE + process(poll))).toEqual([
      'processes[0].steps[0].wait_until.call: must name a read of one record (an operation that declares no paging)',
      'processes[0].steps[0].wait_until.require[0].equals[0].from: refers to a list read',
    ]);
  });

  it('PRC-5 CFG-2 a changed cursor argument is a changed paging declaration in the configuration diff', async () => {
    const both = CURSOR_BASE.replace('cursor: { type: string }', 'cursor: { type: string }, after: { type: string }');
    const [before, after] = [await loadText(both), await loadText(both.replace('cursor_arg: cursor', 'cursor_arg: after'))];
    if (!before.ok || !after.ok) throw new Error('the fixture did not load');
    expect(diffConfigurations(before.configuration, after.configuration).changes).toEqual([{ kind: 'operation', id: 'issues.search', change: 'changed', keys: ['paging'] }]);
  });
});

describe('CFG-2 paging and run settings in the configuration diff', () => {
  it('lists a changed paging declaration on its operation and a changed process_runs setting', async () => {
    const before = await loaded();
    const paging = await loadConfigurationSources([{ file: 'config.yaml', text: BASE.replace('paging: { page_arg: page, page_size_arg: limit }', 'paging: none') }]);
    if (!paging.ok) throw new Error(JSON.stringify(paging.issues));
    expect(diffConfigurations(before, paging.configuration).changes).toEqual([{ kind: 'operation', id: 'issues.search', change: 'changed', keys: ['paging'] }]);
    const runs = await loaded('process_runs: { expire_after_hours: 1 }\n');
    expect(diffConfigurations(before, runs).changes).toEqual([{ kind: 'setting', id: 'process_runs', change: 'changed', keys: ['expireAfterHours'] }]);
  });
});

describe('CFG-2 processes in the configuration diff', () => {
  it('lists an added, a changed and a removed process', async () => {
    const none = await loaded(ROLES.replace('    processes: [release.close]\n', ''));
    const one = await loaded(ROLES, process(GOOD_STEPS));
    const changed = await loaded(ROLES, process(GOOD_STEPS).replace('Close a release', 'Close the release'));
    const pick = (a: LoadedConfiguration, b: LoadedConfiguration) => diffConfigurations(a, b).changes.filter((c) => c.kind === 'process');
    expect(pick(none, one)).toEqual([{ kind: 'process', id: 'release.close', change: 'added', keys: [] }]);
    expect(pick(one, changed)).toEqual([{ kind: 'process', id: 'release.close', change: 'changed', keys: ['title'] }]);
    expect(pick(one, none)).toEqual([{ kind: 'process', id: 'release.close', change: 'removed', keys: [] }]);
  });
});

describe('NFR-17 the process example of the configuration guide', () => {
  it('loads as written', async () => {
    const { readFileSync } = await import('node:fs');
    const guide = readFileSync(new URL('../../../docs/guide/configuration.md', import.meta.url), 'utf8');
    const section = guide.slice(guide.indexOf('### `processes`'), guide.indexOf('### `process_runs`'));
    const yaml = /```yaml\n([\s\S]*?)```/.exec(section)?.[1];
    expect(yaml).toContain('processes:');
    const result = await loadConfigurationSources([{ file: 'guide.yaml', text: yaml ?? '' }]);
    expect(result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`)).toEqual([]);
  });
});

describe('PRC-11 PRC-12 wait steps in a process', () => {
  const POLL = `      - id: green
        wait_until:
          call: issues.unpaged
          args: { state: { input: milestone } }
          require: [{ equals: [{ record: state }, { value: done }] }]
          every_seconds: 120
          timeout_seconds: 7200
`;
  const ROLES_POLL = ROLES.replace('      - { operation: issues.comment }', '      - { operation: issues.comment }\n      - { operation: issues.unpaged }');

  it('PRC-11 PRC-12 load as steps: a timer, and a polled read whose condition refers to its own record', async () => {
    const config = await loaded(ROLES_POLL, process(`      - { id: settle, wait: { seconds: 600 } }\n${POLL}      - { id: after, call: issues.unpaged, args: { state: { from: green, value: state } } }\n`));
    const steps = config.processes.get('release.close')?.steps;
    expect(steps?.[0]).toEqual({ id: 'settle', wait: { seconds: 600 }, args: {}, require: [], submit: 'manual' });
    expect(steps?.[1]).toEqual({
      id: 'green',
      call: 'issues.unpaged',
      args: { state: { input: 'milestone' } },
      require: [{ code: 'condition', require: [{ equals: [{ from: 'green', value: 'state' }, { value: 'done' }] }] }],
      submit: 'manual',
      poll: { everySeconds: 120, timeoutSeconds: 7200 },
    });
  });

  it.each([
    ['a wait_until over a write', POLL.replace('issues.unpaged', 'issues.comment').replace('args: { state: { input: milestone } }', 'args: { ids: [x] }'), 'processes[0].steps[0].wait_until.call: must name a read operation'],
    ['a wait_until over a list read', POLL.replace('issues.unpaged', 'issues.search').replace('args: { state: { input: milestone } }', 'args: { fields: [state] }'), 'processes[0].steps[0].wait_until.call: must name a read of one record (an operation that declares no paging)'],
    ['a wait_until over an undefined operation', POLL.replace('issues.unpaged', 'issues.gone'), 'processes[0].steps[0].wait_until.call: names an operation that is not defined'],
    ['a wait_until argument the operation does not have', POLL.replace('args: { state: { input: milestone } }', 'args: { state: open, bogus: 1 }').replace('issues.unpaged', 'issues.strict'), 'processes[0].steps[0].wait_until.args.bogus: is not an argument of operation issues.strict'],
    // `{ record }` exists only in the condition of a wait_until: the schema of a call step has no such reference.
    ['a record reference in the requirement of a call step', `      - { id: a, call: issues.unpaged, require: [{ code: c, require: [{ present: { record: state } }] }] }\n`, 'processes[0].steps[0]'],
    ['a reference to a wait step', `      - { id: settle, wait: { seconds: 60 } }\n      - { id: a, call: issues.unpaged, args: { state: { from: settle, value: state } } }\n`, 'processes[0].steps[1].args.state.from: refers to a wait step'],
    ['the items of a wait_until step', `${POLL}      - { id: b, call: issues.comment, args: { ids: { from: green, items: id } } }\n`, 'processes[0].steps[1].args.ids.from: needs paging declared on operation issues.unpaged'],
  ])('refuses %s', async (_name, steps, expected) => {
    const strict = `  - id: issues.strict
    connection: tracker
    risk: read
    description: One issue.
    upstream: { method: GET, path: /one }
    input_schema: { type: object, properties: { state: { type: string } }, additionalProperties: false }
`;
    const found = await messages(strict, ROLES_POLL, process(steps));
    expect(found.join('\n')).toContain(expected);
  });

  it('PRC-3 PRC-12 starting needs the grant for the operation a wait_until reads, and none for a wait', async () => {
    const steps = `      - { id: settle, wait: { seconds: 600 } }\n${POLL}`;
    const MAPPING = 'role_mapping:\n  - { group: release, roles: [release_manager] }\n';
    const granted = await loaded(ROLES_POLL, MAPPING, process(steps));
    expect(processStartCheck(granted, { subject: 'u', groups: ['release'] }, 'release.close')).toMatchObject({ effect: 'allow' });
    const lacking = await loaded(ROLES, MAPPING, process(steps));
    expect(processStartCheck(lacking, { subject: 'u', groups: ['release'] }, 'release.close')).toMatchObject({ effect: 'deny', reason: 'operation_not_granted', missing: ['issues.unpaged'] });
  });
});

describe('TRG-1 schedule triggers', () => {
  const ACCOUNTS = 'service_accounts:\n  - { client_id: release-bot, role: release_manager }\n  - { client_id: other-bot, role: approver }\n';
  const AUTO_STEPS = `      - { id: open, call: issues.search, args: { milestone: { input: milestone }, state: open, fields: [id] } }
      - { id: comment, call: issues.comment, submit: auto, args: { ids: { from: open, items: id }, body: Released. } }
`;
  const triggers = (yaml: string) => `    triggers:\n${yaml}`;
  const NIGHTLY = `      - { id: nightly, schedule: { cron: '0 2 * * *', timezone: Europe/Berlin }, as: release-bot, input: { milestone: next } }\n`;

  it('TRG-1 a trigger loads with its process, schedule, service account and input', async () => {
    const config = await loaded(ROLES, ACCOUNTS, process(AUTO_STEPS, triggers(NIGHTLY)));
    expect([...config.triggers.values()]).toEqual([{ id: 'nightly', processId: 'release.close', schedule: { cron: '0 2 * * *', timezone: 'Europe/Berlin' }, as: 'release-bot', input: { milestone: 'next' } }]);
  });

  it('TRG-1 without triggers there are none', async () => {
    expect((await loaded(ROLES, process(GOOD_STEPS))).triggers.size).toBe(0);
  });

  it.each([
    ['a service account that is not declared', NIGHTLY.replace('release-bot', 'ghost-bot'), 'processes[0].triggers[0].as: names a service account that is not declared'],
    ['a service account whose role does not list the process', NIGHTLY.replace('release-bot', 'other-bot'), 'processes[0].triggers[0].as: the role approver of this service account may not start the process'],
    ['an input the process refuses', NIGHTLY.replace('{ milestone: next }', '{ milestone: 7 }'), 'processes[0].triggers[0].input: does not match the input_schema of the process'],
    ['a cron with six fields', NIGHTLY.replace('0 2 * * *', '0 0 2 * * *'), 'processes[0].triggers[0].schedule.cron: must be five fields'],
    ['a cron with a minute out of range', NIGHTLY.replace('0 2 * * *', '60 2 * * *'), 'processes[0].triggers[0].schedule.cron: must be five fields'],
    ['a cron with a name', NIGHTLY.replace('0 2 * * *', '0 2 * * MON'), 'processes[0].triggers[0].schedule.cron: must be five fields'],
    ['an unknown time zone', NIGHTLY.replace('Europe/Berlin', 'Mars/Olympus'), 'processes[0].triggers[0].schedule.timezone: is not a known time zone'],
    ['a time zone given as an offset, which the scheduler does not take', NIGHTLY.replace('Europe/Berlin', "'+01:00'"), 'processes[0].triggers[0].schedule.timezone: is not a known time zone'],
    ['a time zone in the wrong case', NIGHTLY.replace('Europe/Berlin', 'europe/berlin'), 'processes[0].triggers[0].schedule.timezone: is not a known time zone'],
    ['a duplicate trigger ID', NIGHTLY + NIGHTLY, 'processes[0].triggers[1].id: duplicate trigger ID'],
  ])('TRG-1 refuses %s', async (_name, yaml, expected) => {
    const found = await messages(ROLES, ACCOUNTS, process(AUTO_STEPS, triggers(yaml)));
    expect(found.join('\n')).toContain(expected);
  });

  it('TRG-1 TRG-2 refuses a trigger on a process with a write step that is not submit: auto: nobody is there to submit it', async () => {
    const found = await messages(ROLES, ACCOUNTS, process(GOOD_STEPS.replace('        submit: auto\n', ''), triggers(NIGHTLY)));
    expect(found.join('\n')).toContain('processes[0].triggers: the write step comment must be submit: auto in a process with triggers');
  });

  it('TRG-1 a trigger ID is unique across processes', async () => {
    const second = `  - id: release.other\n    title: Other\n    input_schema: { type: object, properties: { milestone: { type: string } }, required: [milestone] }\n${triggers(NIGHTLY)}    steps:\n      - { id: a, call: issues.unpaged }\n`;
    const found = await messages(ROLES.replace('processes: [release.close]', 'processes: [release.close, release.other]').replace('      - { operation: issues.comment }', '      - { operation: issues.comment }\n      - { operation: issues.unpaged }'), ACCOUNTS, process(AUTO_STEPS, triggers(NIGHTLY)) + second);
    expect(found.join('\n')).toContain('processes[1].triggers[0].id: duplicate trigger ID');
  });

  it.each(['*/15 * * * *', '0 2 * * 1-5', '0,30 8-18/2 1 1,6 0', '59 23 31 12 7'])('TRG-1 accepts the cron %s', async (cron) => {
    const config = await loaded(ROLES, ACCOUNTS, process(AUTO_STEPS, triggers(NIGHTLY.replace('0 2 * * *', cron))));
    expect(config.triggers.get('nightly')?.schedule.cron).toBe(cron);
  });

  it('CFG-2 TRG-1 a changed trigger shows as a change of its process in the configuration diff', async () => {
    const before = await loaded(ROLES, ACCOUNTS, process(AUTO_STEPS, triggers(NIGHTLY)));
    const after = await loaded(ROLES, ACCOUNTS, process(AUTO_STEPS, triggers(NIGHTLY.replace('0 2 * * *', '0 3 * * *'))));
    expect(diffConfigurations(before, after).changes).toEqual([{ kind: 'process', id: 'release.close', change: 'changed', keys: ['triggers'] }]);
  });
});

describe('PRC-2 a requirement that a value is among the items of a list read', () => {
  const steps = (predicate: string, fields = '[id, title]') => `      - { id: open, call: issues.search, args: { state: open, fields: ${fields} } }
      - id: comment
        call: issues.comment
        require:
          - { code: unknown_milestone, require: [${predicate}] }
        args: { ids: { from: open, items: id }, body: Released. }
`;

  it('PRC-2 loads, and the reference it names is checked like any other', async () => {
    const good = '{ in: { input: milestone }, of: { from: open, items: title } }';
    const configuration = await loaded(ROLES, process(steps(good)));
    expect(configuration.processes.get('release.close')?.steps[1]?.require[0]?.require[0]).toEqual({ in: { input: 'milestone' }, of: { from: 'open', items: 'title' } });
    expect(await messages(ROLES, process(steps('{ in: { input: milestone }, of: { from: later, items: title } }')))).toEqual([
      'processes[0].steps[1].require[0].require[0].of.from: refers to a step that is not before this one',
    ]);
    expect(await messages(ROLES, process(steps(good, '[id]')))).toEqual(['processes[0].steps[1].require[0].require[0].of.items: field title is not requested by step open']);
    // Exactly one of `values` and `of`; `of` is a field over a list, nothing else.
    for (const bad of ['{ in: { input: milestone } }', "{ in: { input: milestone }, values: ['1.0'], of: { from: open, items: title } }", '{ in: { input: milestone }, of: { from: open, count: true } }', '{ in: { input: milestone }, of: { input: milestone } }']) {
      expect((await messages(ROLES, process(steps(bad)))).length, bad).toBeGreaterThan(0);
    }
  });

  it('PRC-2 CFG-2 ADR 0085 a comparison of a list with a value loads with a warning: it never holds', async () => {
    const result = await load(ROLES, process(steps('{ equals: [{ from: open, items: title }, { input: milestone }] }')));
    expect(result.ok && result.warnings.map((w) => `${w.path}: ${w.message}`)).toEqual([
      'processes[0].steps[1].require[0].require[0].equals[0]: is a list, which equals no value: the requirement never holds; use `in` with `of` to ask whether a value is among its items',
    ]);
    const membership = await load(ROLES, process(steps("{ in: { from: open, items: title }, values: ['1.0'] }")));
    expect(membership.ok && membership.warnings.map((w) => w.message)).toEqual(['is a list, which is none of the values: the requirement never holds']);
  });
});
