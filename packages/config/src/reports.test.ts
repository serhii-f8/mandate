// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { diffConfigurations } from './diff.js';
import { loadConfigurationSources, type LoadedConfiguration } from './load.js';
import { reportViewCheck } from './report-grant.js';

const BASE = `version: 1
connections:
  - { id: tracker, adapter: openapi, base_url: https://tracker.example.test/api, credential_ref: tracker-token, auth: { scheme: bearer } }
operations:
  - id: issues.search
    connection: tracker
    risk: read
    title: Issues
    description: Search issues.
    upstream: { method: GET, path: /issues, query: { milestone: { arg: milestone }, page: { arg: page }, limit: { arg: limit } }, response: { items: $, fields_from_arg: fields } }
    input_schema:
      type: object
      properties: { milestone: { type: string }, page: { type: integer }, limit: { type: integer }, fields: { type: array, items: { type: string } } }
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
  - id: issues.comment
    connection: tracker
    risk: write_opaque
    title: Issues
    description: Comment on issues.
    upstream: { method: POST, path: /comments }
    input_schema: { type: object, properties: { ids: { type: array, items: { type: string } } }, required: [ids] }
processes:
  - { id: release.close, title: Close, input_schema: { type: object }, steps: [{ id: a, call: issues.closed_fields, args: { fields: [id] } }] }
`;
const ROLES = `roles:
  - id: release_manager
    grants:
      - { operation: issues.search }
    reports: [release.status]
  - id: onlooker
    grants: []
    reports: [release.status]
  - id: outsider
    grants:
      - { operation: issues.search }
role_mapping:
  - { group: release, roles: [release_manager] }
  - { group: onlookers, roles: [onlooker] }
  - { group: outside, roles: [outsider] }
`;
const SOURCES = `      - { id: issues, call: issues.search, args: { milestone: { input: milestone }, fields: [id, title, state, labels, points] }, max_records: 2000 }
`;
const BLOCKS = `      - stat: { title: Issues, source: issues, count: true }
      - stat: { title: Points, source: issues, sum: points }
      - bars: { title: By state, source: issues, count_by: state }
      - table: { title: Open, source: issues, where: [{ equals: [{ record: state }, { value: open }] }], columns: [id, title, labels] }
`;
const report = (sources = SOURCES, blocks = BLOCKS, id = 'release.status') => `reports:
  - id: ${id}
    title: Release status
    input_schema: { type: object, additionalProperties: false, required: [milestone], properties: { milestone: { type: string, maxLength: 100 }, state: { type: string } } }
    sources:
${sources}    blocks:
${blocks}`;

async function load(...parts: string[]) {
  return loadConfigurationSources([{ file: 'config.yaml', text: BASE + parts.join('') }]);
}
async function loaded(...parts: string[]): Promise<LoadedConfiguration> {
  const result = await load(...parts);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.configuration;
}
async function messages(...parts: string[]): Promise<string> {
  const result = await load(...parts);
  return result.ok ? '' : result.issues.map((i) => `${i.path}: ${i.message}`).join('\n');
}

describe('RPT-1 loading reports', () => {
  it('RPT-1 a valid report loads with its sources, blocks and input validator', async () => {
    const config = await loaded(ROLES, report());
    const definition = config.reports.get('release.status');
    expect(definition).toMatchObject({ id: 'release.status', title: 'Release status' });
    expect(definition?.sources).toEqual([{ id: 'issues', call: 'issues.search', args: { milestone: { input: 'milestone' }, fields: ['id', 'title', 'state', 'labels', 'points'] }, maxRecords: 2000 }]);
    expect(definition?.blocks).toEqual([
      { kind: 'stat', title: 'Issues', source: 'issues', where: [] },
      { kind: 'stat', title: 'Points', source: 'issues', where: [], sum: 'points' },
      { kind: 'bars', title: 'By state', source: 'issues', where: [], countBy: 'state' },
      // A record field is the field of the source's own record.
      { kind: 'table', title: 'Open', source: 'issues', where: [{ equals: [{ from: 'issues', value: 'state' }, { value: 'open' }] }], columns: ['id', 'title', 'labels'] },
    ]);
    expect(config.reportValidators.get('release.status')?.({ milestone: 'v1' })).toEqual({ ok: true });
    expect(config.reportValidators.get('release.status')?.({}).ok).toBe(false);
  });

  it('RPT-1 a source over an operation bound to an upstream MCP tool is refused: it has no records to read', async () => {
    const mcp = `  - id: tools.list
    connection: tools
    risk: read
    description: List things.
    upstream: { tool: list_things, pin: sha256:${'ab'.repeat(32)} }
`;
    const result = await loadConfigurationSources([
      { file: 'config.yaml', text: BASE.replace('operations:\n', `operations:\n${mcp}`).replace('connections:\n', 'connections:\n  - { id: tools, adapter: mcp, mcp_url: https://tools.example.test/mcp }\n') + ROLES + report(`      - { id: issues, call: tools.list }\n`, `      - stat: { title: Things, source: issues, count: true }\n`) },
    ]);
    expect(result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`)).toEqual(['reports[0].sources[0].call: must name an operation read over HTTP or by preset code']);
  });

  it('SEC-10 rate_limits.reports_user_per_minute is 30 unless set', async () => {
    expect((await loaded(ROLES, report())).rateLimits.reportsUserPerMinute).toBe(30);
    expect((await loaded(ROLES, report(), 'rate_limits: { reports_user_per_minute: 5 }\n')).rateLimits.reportsUserPerMinute).toBe(5);
  });

  it('RPT-1 max_records is 5000 unless given, and without the key there are no reports', async () => {
    const config = await loaded(ROLES, report(SOURCES.replace(', max_records: 2000', '')));
    expect(config.reports.get('release.status')?.sources[0]?.maxRecords).toBe(5000);
    expect((await loaded()).reports.size).toBe(0);
  });

  it.each([
    ['a duplicate report ID', report() + report().replace('reports:\n', ''), 'reports[1].id: duplicate ID'],
    ['a report named like an operation', report(SOURCES, BLOCKS, 'issues.search'), 'reports[0].id: is the name of an operation, a process or a built-in tool'],
    ['a report named like a process', report(SOURCES, BLOCKS, 'release.close'), 'reports[0].id: is the name of an operation, a process or a built-in tool'],
    ['a report named like a built-in tool', report(SOURCES, BLOCKS, 'get_changeset'), 'reports[0].id: is the name of an operation, a process or a built-in tool'],
    ['a source over an undefined operation', report(SOURCES.replace('issues.search', 'issues.gone')), 'reports[0].sources[0].call: names an operation that is not defined'],
    ['a source over a write', report(`      - { id: issues, call: issues.comment, args: { ids: [a] } }\n`, `      - stat: { title: N, source: issues, count: true }\n`), 'reports[0].sources[0].call: must name a read operation'],
    ['a duplicate source ID', report(SOURCES + SOURCES), 'reports[0].sources[1].id: duplicate source ID'],
    ['an argument the operation does not have', report(SOURCES.replace('milestone: { input: milestone }', 'sprint: s1')), 'reports[0].sources[0].args.sprint: is not an argument of operation issues.search'],
    ['a source without a required argument', report(`      - { id: issues, call: issues.search, args: { milestone: v1 } }\n`, `      - stat: { title: N, source: issues, count: true }\n`), 'reports[0].sources[0].args: lacks the required argument fields of operation issues.search'],
    ['an input that is not declared', report(SOURCES.replace('{ input: milestone }', '{ input: sprint }')), 'reports[0].sources[0].args.milestone.input: is not a property of input_schema'],
    ['an optional input as an argument', report(SOURCES.replace('{ input: milestone }', '{ input: state }')), 'reports[0].sources[0].args.milestone.input: must be a required property of input_schema'],
    ['a reference to a step', report(SOURCES.replace('{ input: milestone }', '{ from: other, value: id }')), 'reports[0].sources[0].args.milestone: a report source takes literals and inputs only'],
    ['a block over an unknown source', report(SOURCES, `      - stat: { title: N, source: other, count: true }\n`), 'reports[0].blocks[0].stat.source: names a source that is not defined'],
    ['a count_by field the source does not ask for', report(SOURCES, `      - bars: { title: B, source: issues, count_by: assignee }\n`), 'reports[0].blocks[0].bars.count_by: field assignee is not requested by source issues'],
    ['a column the source does not ask for', report(SOURCES, `      - table: { title: T, source: issues, columns: [id, assignee] }\n`), 'reports[0].blocks[0].table.columns[1]: field assignee is not requested by source issues'],
    ['a sum field the source does not ask for', report(SOURCES, `      - stat: { title: S, source: issues, sum: hours }\n`), 'reports[0].blocks[0].stat.sum: field hours is not requested by source issues'],
    ['a where field the source does not ask for', report(SOURCES, `      - stat: { title: S, source: issues, count: true, where: [{ present: { record: assignee } }] }\n`), 'reports[0].blocks[0].stat.where[0].present.record: field assignee is not requested by source issues'],
    ['a where input that is not declared', report(SOURCES, `      - stat: { title: S, source: issues, count: true, where: [{ equals: [{ record: state }, { input: wanted }] }] }\n`), 'reports[0].blocks[0].stat.where[0].equals[1].input: is not a property of input_schema'],
    ['a field outside the closed field list of the operation', report(`      - { id: closed, call: issues.closed_fields, args: { fields: [id, state] } }\n`, `      - stat: { title: N, source: closed, count: true }\n`), 'reports[0].sources[0].args: do not match the input_schema of operation issues.closed_fields'],
    ['a role that lists an undefined report', ROLES.replace('reports: [release.status]\n  - id: onlooker', 'reports: [release.gone]\n  - id: onlooker') + report(), 'roles[0].reports[0]: names a report that is not defined'],
  ])('RPT-1 refuses %s', async (_name, yaml, expected) => {
    const text = yaml.startsWith('roles:') ? yaml : ROLES + yaml;
    expect(await messages(text)).toContain(expected);
  });

  it.each([
    ['six sources', report(Array.from({ length: 6 }, (_, i) => SOURCES.replace('id: issues', `id: s${String(i)}`)).join(''))],
    ['no block', report(SOURCES, '      []\n').replace('    blocks:\n      []\n', '    blocks: []\n')],
    ['thirteen blocks', report(SOURCES, `      - stat: { title: N, source: issues, count: true }\n`.repeat(13))],
    ['max_records above 5000', report(SOURCES.replace('2000', '5001'))],
    ['a block of an unknown kind', report(SOURCES, `      - chart: { title: N, source: issues }\n`)],
    ['a stat with neither count nor sum', report(SOURCES, `      - stat: { title: N, source: issues }\n`)],
    ['a table with 21 columns', report(SOURCES, `      - table: { title: T, source: issues, columns: [${Array.from({ length: 21 }, () => 'id').join(', ')}] }\n`)],
  ])('RPT-1 the schema refuses %s', async (_name, yaml) => {
    expect((await load(ROLES, yaml)).ok).toBe(false);
  });
});

describe('ADR 0085 what a report loads with a warning for', () => {
  const warningsOf = async (...parts: string[]): Promise<string[]> => {
    const result = await load(...parts);
    return result.ok ? result.warnings.map((w) => `${w.path}: ${w.message}`) : [`refused: ${JSON.stringify(result.issues)}`];
  };

  it('RPT-1 CFG-2 a where over an input that is not required loads with a warning', async () => {
    const blocks = `      - stat: { title: In state, source: issues, where: [{ equals: [{ record: state }, { input: state }] }], count: true }\n`;
    const roles = ROLES.replace('  - id: onlooker\n    grants: []\n    reports: [release.status]\n', '  - id: onlooker\n    grants: []\n');
    expect(await warningsOf(roles, report(SOURCES, blocks))).toEqual(['reports[0].blocks[0].stat.where[0].equals[1].input: refers to an input that is not required: a view without it is refused']);
  });

  it('RPT-1 CFG-2 present and absent over an input that is not required load without a warning: an input not given is what they ask about', async () => {
    const blocks = `      - stat: { title: Unfiltered, source: issues, where: [{ absent: { input: state } }], count: true }\n      - stat: { title: Filtered, source: issues, where: [{ present: { input: state } }], count: true }\n`;
    const roles = ROLES.replace('  - id: onlooker\n    grants: []\n    reports: [release.status]\n', '  - id: onlooker\n    grants: []\n');
    expect(await warningsOf(roles, report(SOURCES, blocks))).toEqual([]);
  });

  it('RPT-2 CFG-2 a role that lists a report without granting a source operation loads with a warning naming the operation', async () => {
    expect(await warningsOf(ROLES, report())).toEqual(['roles[1].reports[0]: the role does not grant issues.search, which this report reads: its view is refused']);
  });

  it('RPT-3 CFG-2 a source that sets a page argument itself loads with a warning', async () => {
    const sources = `      - { id: issues, call: issues.search, args: { page: 3, fields: [id, title, state, labels, points] } }\n`;
    const roles = ROLES.replace('  - id: onlooker\n    grants: []\n    reports: [release.status]\n', '  - id: onlooker\n    grants: []\n');
    expect(await warningsOf(roles, report(sources))).toEqual(['reports[0].sources[0].args.page: is set by the platform while it reads the pages; this value is not sent']);
  });
});

describe('RPT-2 who may see a report', () => {
  const caller = (groups: string[]) => ({ subject: 'u', groups });

  it('RPT-2 a caller whose role lists the report and grants every source operation may see it, by the rule role/report', async () => {
    const config = await loaded(ROLES, report());
    expect(reportViewCheck(config, caller(['release']), 'release.status')).toEqual({ effect: 'allow', role: 'release_manager', rule: 'role:release_manager/report:release.status' });
  });

  it('RPT-2 SEC-1 a role that grants the operations but does not list the report is denied no_grant', async () => {
    const config = await loaded(ROLES, report());
    expect(reportViewCheck(config, caller(['outside']), 'release.status')).toEqual({ effect: 'deny', reason: 'no_grant' });
    expect(reportViewCheck(config, caller([]), 'release.status')).toEqual({ effect: 'deny', reason: 'no_grant' });
  });

  it('RPT-2 SEC-1 a role that lists the report without a grant for a source operation is denied operation_not_granted, and the operation is named', async () => {
    const config = await loaded(ROLES, report());
    expect(reportViewCheck(config, caller(['onlookers']), 'release.status')).toEqual({ effect: 'deny', reason: 'operation_not_granted', role: 'onlooker', missing: ['issues.search'] });
  });

  it('RPT-2 an unknown report is denied as unknown_report', async () => {
    const config = await loaded(ROLES, report());
    expect(reportViewCheck(config, caller(['release']), 'release.gone')).toEqual({ effect: 'deny', reason: 'unknown_report' });
  });

  it('CFG-2 a report and a role\'s reports show in the configuration diff', async () => {
    const before = await loaded(ROLES.replaceAll('    reports: [release.status]\n', ''));
    const after = await loaded(ROLES, report());
    expect(diffConfigurations(before, after).changes).toEqual(
      expect.arrayContaining([
        { kind: 'report', id: 'release.status', change: 'added', keys: [] },
        { kind: 'role', id: 'release_manager', change: 'changed', keys: ['reports'] },
      ]),
    );
  });
});

describe('RPT-7 a report source over the installation\'s own record', () => {
  const AUDITORS = ROLES.replace('  - id: onlooker\n    grants: []\n    reports: [release.status]', '  - id: onlooker\n    grants: []\n    view_audit: true\n    reports: [release.status]');
  const window = '{ from: { input: milestone }, to: 2027-01-01 }';
  const records = (extra = '', kind = 'changesets', w = window) => `      - { id: changes, records: ${kind}, window: ${w}${extra} }\n`;
  const blocks = (block: string) => `      - ${block}\n`;
  const COUNT = blocks('stat: { title: Changes, source: changes, count: true }');
  const only = (sources: string, b = COUNT) => report(sources, b);

  it('RPT-7 loads with its window and its cap, beside a source over an operation', async () => {
    const configuration = await loaded(AUDITORS, report(SOURCES + records(), BLOCKS + COUNT + blocks('stat: { title: Time to approval, source: changes, avg: approval_seconds }') + blocks('bars: { title: Per week, source: changes, count_by: created_week }')));
    const definition = configuration.reports.get('release.status');
    expect(definition?.sources[1]).toEqual({ id: 'changes', records: 'changesets', window: { from: { input: 'milestone' }, to: '2027-01-01' }, maxRecords: 50_000 });
    expect(definition?.blocks.at(-2)).toMatchObject({ kind: 'stat', avg: 'approval_seconds' });
    expect((await loaded(AUDITORS, only(records(', max_records: 100', 'approvals')))).reports.get('release.status')?.sources[0]).toMatchObject({ records: 'approvals', maxRecords: 100 });
  });

  it('RPT-7 a source is a call or a set of records, never both or neither; the caps differ', async () => {
    for (const bad of [
      '      - { id: changes }\n',
      '      - { id: changes, call: issues.search, records: changesets, window: { from: 2026-01-01, to: 2026-02-01 } }\n',
      '      - { id: changes, records: changesets }\n',
      '      - { id: changes, records: audit, window: { from: 2026-01-01, to: 2026-02-01 } }\n',
      '      - { id: changes, call: issues.search, window: { from: 2026-01-01, to: 2026-02-01 } }\n',
      '      - { id: changes, records: changesets, window: { from: 2026-01-01, to: 2026-02-01 }, args: { a: 1 } }\n',
      records(', max_records: 50001'),
      '      - { id: changes, call: issues.search, args: { fields: [id] }, max_records: 5001 }\n',
    ]) {
      expect(await messages(AUDITORS, only(bad)), bad).not.toBe('');
    }
    expect(await messages(AUDITORS, only(records(', max_records: 50000')))).toBe('');
  });

  it('RPT-7 a field outside the closed list is refused wherever a block names one', async () => {
    const at = (block: string) => messages(AUDITORS, only(records(), blocks(block)));
    expect(await at('stat: { title: T, source: changes, sum: arguments }')).toBe('reports[0].blocks[0].stat.sum: field arguments is not a field of changesets records');
    expect(await at('stat: { title: T, source: changes, avg: approver }')).toBe('reports[0].blocks[0].stat.avg: field approver is not a field of changesets records');
    expect(await at('bars: { title: T, source: changes, count_by: comment }')).toBe('reports[0].blocks[0].bars.count_by: field comment is not a field of changesets records');
    expect(await at('table: { title: T, source: changes, columns: [id, items_json] }')).toBe('reports[0].blocks[0].table.columns[1]: field items_json is not a field of changesets records');
    expect(await at('stat: { title: T, source: changes, count: true, where: [{ equals: [{ record: target }, { value: x }] }] }')).toBe('reports[0].blocks[0].stat.where[0].equals[0].record: field target is not a field of changesets records');
    expect(await messages(AUDITORS, only(records('', 'approvals'), blocks('table: { title: T, source: changes, columns: [approver, decision, requester] }')))).toBe(
      'reports[0].blocks[0].table.columns[2]: field requester is not a field of approvals records',
    );
  });

  it('RPT-7 a window names required inputs or dates; a literal window that is empty, inverted, too long or no date is refused', async () => {
    const at = (w: string) => messages(AUDITORS, only(records('', 'changesets', w)));
    expect(await at('{ from: 2026-01-01, to: 2027-01-02 }')).toBe('');
    expect(await at('{ from: 2026-01-01, to: 2027-01-03 }')).toBe('reports[0].sources[0].window: is not a window of at most 366 days from an earlier to a later date');
    expect(await at('{ from: 2026-02-01, to: 2026-01-01 }')).toContain('is not a window of at most 366 days');
    expect(await at('{ from: tomorrow, to: 2026-01-01 }')).toContain('reports[0].sources[0].window.from');
    expect(await at('{ from: { input: since }, to: 2026-01-01 }')).toBe('reports[0].sources[0].window.from.input: is not a property of input_schema');
    expect(await at('{ from: { input: state }, to: 2026-01-01 }')).toBe('reports[0].sources[0].window.from.input: must be a required property of input_schema');
    expect(await at('{ from: 2026-01-01 }')).not.toBe('');
  });

  it('RPT-7 CFG-2 ADR 0085 a role that lists such a report without view_audit loads with a warning: the report is not shown to it', async () => {
    const result = await load(ROLES, only(records()));
    expect(result.ok && result.warnings.map((w) => `${w.path}: ${w.message}`)).toEqual([
      'roles[0].reports[0]: this report reads the record of change-sets and approvals, which only a role with view_audit may see: it is not shown to this role',
      'roles[1].reports[0]: this report reads the record of change-sets and approvals, which only a role with view_audit may see: it is not shown to this role',
    ]);
    const quiet = await load(AUDITORS.replace('      - { operation: issues.search }\n    reports: [release.status]', '      - { operation: issues.search }\n    view_audit: true\n    reports: [release.status]'), only(records()));
    expect(quiet.ok && quiet.warnings).toEqual([]);
  });
});
