// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { profileOperationsOf, trackerProfileContract, trackerProfileFindings, type ProfileOperation, type TrackerProfileInput } from './tracker-profile.js';

const STRINGS = { type: 'array', items: { type: 'string' } };
const PAGED = { pageArg: 'page', pageSizeArg: 'page_size', pageSize: 50 } as const;
const schema = (properties: Record<string, unknown>) => ({ type: 'object', properties, additionalProperties: false });

const search: ProfileOperation = {
  id: 'issues.search',
  risk: 'read',
  inputSchema: schema({ scope: { type: 'string' }, q: { type: 'string' }, open: { type: 'boolean' }, labels: STRINGS, milestone: { type: 'string' }, page: { type: 'integer' }, page_size: { type: 'integer' }, fields: STRINGS }),
  paging: PAGED,
  maxItems: 50,
};
const getMany: ProfileOperation = { id: 'issues.get_many', risk: 'read', inputSchema: schema({ scope: { type: 'string' }, ids: STRINGS, fields: STRINGS }), paging: 'none', maxItems: 100 };
const setLabels: ProfileOperation = { id: 'issues.set_labels', risk: 'write', inputSchema: schema({ scope: { type: 'string' }, ids: STRINGS, changes: schema({ labels: STRINGS }) }), manifest: { readBefore: { operation: 'issues.get_many', idsArg: 'ids' } } };
const comment: ProfileOperation = { id: 'issues.comment', risk: 'write_opaque', inputSchema: schema({ scope: { type: 'string' }, id: { type: 'string' }, body: { type: 'string' } }) };
const milestones: ProfileOperation = { id: 'issues.milestones', risk: 'read', inputSchema: schema({ scope: { type: 'string' }, open: { type: 'boolean' }, ids: STRINGS, fields: STRINGS }), paging: 'none', maxItems: 100 };
const closeMilestone: ProfileOperation = { id: 'issues.close_milestone', risk: 'write', inputSchema: schema({ scope: { type: 'string' }, ids: STRINGS, changes: schema({ open: { type: 'boolean', enum: [false] } }) }), manifest: { readBefore: { operation: 'issues.milestones', idsArg: 'ids' } } };

const RECORDS = {
  'issues.search': { id: '12', open: true, title: 'A', milestone: null },
  'issues.get_many': { id: '12', open: false },
  'issues.milestones': { id: '3', open: true, title: '1.0' },
};
const conforming: TrackerProfileInput = { operations: [search, getMany, setLabels, comment, milestones, closeMilestone], records: RECORDS };
const withOperation = (changed: ProfileOperation, records: TrackerProfileInput['records'] = RECORDS): string[] =>
  trackerProfileFindings({ operations: conforming.operations.map((o) => (o.id === changed.id ? changed : o)), records }).map((f) => `${f.operation}: ${f.message}`);

describe('PSET-14 the tracker profile as a suite', () => {
  it('PSET-14 a preset that offers the profile as written has no finding', () => {
    expect(trackerProfileFindings(conforming)).toEqual([]);
    expect(() => {
      trackerProfileContract(conforming);
    }).not.toThrow();
  });

  it('PSET-14 a profile operation that is not offered is not a finding, and an operation outside the profile is not looked at', () => {
    const extra: ProfileOperation = { id: 'issues.create', risk: 'write_opaque', inputSchema: schema({ anything: { type: 'number' } }) };
    expect(trackerProfileFindings({ operations: [search, extra], records: { 'issues.search': RECORDS['issues.search'] } })).toEqual([]);
  });

  it('PSET-14 a profile name with another risk is a finding', () => {
    expect(withOperation({ ...comment, risk: 'write' })).toEqual(['issues.comment: risk is write, the profile says write_opaque']);
  });

  it('PSET-14 an argument the profile does not have for the operation is a finding', () => {
    expect(withOperation({ ...setLabels, inputSchema: schema({ ids: STRINGS, changes: schema({ labels: STRINGS }), with_labels: STRINGS }) })).toEqual(['issues.set_labels: takes the argument with_labels, which the profile does not have for it']);
  });

  it('PSET-14 a write without ids or without changes is a finding: what is absent cannot be called as the profile says', () => {
    expect(withOperation({ ...setLabels, inputSchema: schema({ scope: { type: 'string' }, changes: schema({ labels: STRINGS }) }) })).toEqual(['issues.set_labels: has no argument ids']);
    expect(withOperation({ ...closeMilestone, inputSchema: schema({ scope: { type: 'string' }, ids: STRINGS }) })).toEqual(['issues.close_milestone: has no argument changes']);
    expect(withOperation({ ...comment, inputSchema: schema({ id: { type: 'string' } }) })).toEqual(['issues.comment: has no argument body']);
  });

  it('PSET-14 an argument the profile leaves optional may not be required: a caller written to the profile does not send it', () => {
    expect(withOperation({ ...search, inputSchema: { ...(search.inputSchema as object), required: ['scope', 'fields', 'q'] } })).toEqual(['issues.search: requires the argument q, which the profile leaves optional']);
    expect(withOperation({ ...setLabels, inputSchema: { ...(setLabels.inputSchema as object), required: ['scope', 'ids', 'changes'] } })).toEqual([]);
  });

  it('PSET-14 labels of a record are names and its milestone is a title or null', () => {
    expect(withOperation(search, { ...RECORDS, 'issues.search': { id: '1', open: true, labels: [{ name: 'bug' }], milestone: 3 } })).toEqual([
      'issues.search: labels of a record must be a list of names',
      'issues.search: milestone of a record is a number, the profile says a title or null',
    ]);
    expect(withOperation(search, { ...RECORDS, 'issues.search': { id: '1', open: true, labels: ['bug'], milestone: '1.0' } })).toEqual([]);
  });

  it('PSET-14 a write takes its values in changes, an object with the keys the profile has for the operation and their types', () => {
    // The loader takes a manifest's values from an object argument only, so a bare `labels` cannot carry them.
    expect(withOperation({ ...setLabels, inputSchema: schema({ ids: STRINGS, labels: STRINGS }) })).toEqual([
      'issues.set_labels: takes the argument labels, which the profile does not have for it',
      'issues.set_labels: has no argument changes',
    ]);
    expect(withOperation({ ...setLabels, inputSchema: schema({ ids: STRINGS, changes: STRINGS }) })).toEqual(['issues.set_labels: the argument changes must be an object']);
    expect(withOperation({ ...setLabels, inputSchema: schema({ ids: STRINGS, changes: schema({ labels: STRINGS, color: { type: 'string' } }) }) })).toEqual(['issues.set_labels: changes takes the key color, which the profile does not have for it']);
    expect(withOperation({ ...setLabels, inputSchema: schema({ ids: STRINGS, changes: schema({ labels: { type: 'string' } }) }) })).toEqual(['issues.set_labels: the key labels of changes must be an array of strings']);
    expect(withOperation({ ...closeMilestone, inputSchema: schema({ ids: STRINGS, changes: schema({ open: { type: 'string' } }) }) })).toEqual(['issues.close_milestone: the key open of changes must be a boolean']);
    expect(withOperation({ ...closeMilestone, inputSchema: schema({ ids: STRINGS, changes: schema({ state: { type: 'string' } }) }) })).toEqual(['issues.close_milestone: changes takes the key state, which the profile does not have for it']);
  });

  it('PSET-14 a profile argument with another type is a finding: ids of numbers, a numeric id, open as a string', () => {
    expect(withOperation({ ...getMany, inputSchema: schema({ ids: { type: 'array', items: { type: 'integer' } }, fields: STRINGS }) })).toEqual(['issues.get_many: the argument ids must be an array of strings']);
    expect(withOperation({ ...comment, inputSchema: schema({ id: { type: 'integer' }, body: { type: 'string' } }) })).toEqual(['issues.comment: the argument id must be a string']);
    expect(withOperation({ ...search, inputSchema: schema({ open: { type: 'string' }, page: { type: 'integer' }, page_size: { type: 'integer' }, fields: STRINGS }) })).toEqual(['issues.search: the argument open must be a boolean']);
  });

  it('PSET-14 a search that does not page by page or by cursor is a finding, and so is a list read without a declaration', () => {
    const { paging: _none, ...undeclared } = search; // eslint-disable-line @typescript-eslint/no-unused-vars -- the declaration is what is left out
    expect(withOperation(undeclared)).toEqual(['issues.search: declares no paging; the profile pages it by page and page_size, or by cursor and page_size']);
    expect(withOperation({ ...search, paging: 'none' })).toEqual(['issues.search: declares paging none; the profile pages it by page and page_size, or by cursor and page_size']);
    expect(withOperation({ ...search, paging: { pageArg: 'page', pageSizeArg: 'limit', pageSize: 50 } })).toEqual(['issues.search: pages by page and limit; the profile says page and page_size']);
    const { paging: _gone, ...bare } = milestones; // eslint-disable-line @typescript-eslint/no-unused-vars -- as above
    expect(withOperation(bare)).toEqual(['issues.milestones: declares no paging; a list read declares page and page_size, cursor and page_size, or none']);
  });

  const CURSOR = { cursorArg: 'cursor', pageSizeArg: 'page_size', pageSize: 50 } as const;
  /** The operation as a preset that pages by cursor declares it: `cursor` in place of `page`, `cursorPaging` in place of `paging`. */
  const byCursor = (operation: ProfileOperation, cursorPaging: NonNullable<ProfileOperation['cursorPaging']> = CURSOR): ProfileOperation => {
    const { paging: _paging, ...rest } = operation; // eslint-disable-line @typescript-eslint/no-unused-vars -- a cursor replaces the page declaration
    const { page: _page, ...properties } = (operation.inputSchema as { properties: Record<string, unknown> }).properties; // eslint-disable-line @typescript-eslint/no-unused-vars -- and the page argument
    return { ...rest, inputSchema: schema({ ...properties, [cursorPaging.cursorArg]: { type: 'string' }, page_size: { type: 'integer' } }), cursorPaging };
  };

  it('PSET-14 a list read pages by page or by cursor: search and milestones with cursor and page_size have no finding', () => {
    expect(withOperation(byCursor(search))).toEqual([]);
    expect(withOperation(byCursor(milestones))).toEqual([]);
    expect(withOperation({ ...milestones, paging: PAGED, inputSchema: schema({ ids: STRINGS, fields: STRINGS, page: { type: 'integer' }, page_size: { type: 'integer' } }) })).toEqual([]);
    // get_many is read by ids: the profile names no paging argument for it, so only the declaration is looked at.
    const { paging: _paging, ...bare } = getMany; // eslint-disable-line @typescript-eslint/no-unused-vars -- each form is given in turn
    for (const declared of [{ paging: 'none' }, { paging: PAGED }, { cursorPaging: CURSOR }] as const) expect(withOperation({ ...bare, ...declared })).toEqual([]);
  });

  it('PSET-14 PRC-5 a list read pages by cursor under the names cursor and page_size; others are a finding', () => {
    expect(withOperation(byCursor(search, { ...CURSOR, cursorArg: 'after' }))).toEqual([
      'issues.search: takes the argument after, which the profile does not have for it',
      'issues.search: pages by after and page_size; the profile says cursor and page_size',
    ]);
    expect(withOperation({ ...byCursor(milestones), cursorPaging: { ...CURSOR, pageSizeArg: 'limit' } })).toEqual(['issues.milestones: pages by cursor and limit; the profile says cursor and page_size']);
  });

  it('PSET-14 the argument cursor is a string', () => {
    const operation = byCursor(search);
    const { properties } = operation.inputSchema as { properties: Record<string, unknown> };
    expect(withOperation({ ...operation, inputSchema: schema({ ...properties, cursor: { type: 'integer' } }) })).toEqual(['issues.search: the argument cursor must be a string']);
  });

  it('PSET-14 a list read that takes both cursor and page is a finding, whichever of the two it declares', () => {
    const both = ['issues.search: takes both cursor and page; a list pages by one of them'];
    const operation = byCursor(search);
    const { properties } = operation.inputSchema as { properties: Record<string, unknown> };
    const inputSchema = schema({ ...properties, page: { type: 'integer' } });
    expect(withOperation({ ...operation, inputSchema })).toEqual(both);
    expect(withOperation({ ...search, inputSchema })).toEqual(both);
  });

  it('PSET-14 PRC-5 the cursor declaration of a loaded configuration is what the check reads', () => {
    const [loaded] = profileOperationsOf({ policy: { operations: [byCursor(search)] }, paging: new Map([['issues.search', CURSOR]]), bindings: new Map() });
    if (loaded === undefined) throw new Error('one operation was given');
    expect(loaded).toMatchObject({ cursorPaging: CURSOR });
    expect(loaded).not.toHaveProperty('paging');
    expect(withOperation(loaded)).toEqual([]);
  });

  it('PSET-14 a page larger than an answer of the operation may be is a finding', () => {
    expect(withOperation({ ...search, paging: { ...PAGED, pageSize: 200 }, maxItems: 100 })).toEqual(['issues.search: its page of 200 is larger than the 100 records an answer may hold']);
    expect(withOperation({ ...byCursor(search, { ...CURSOR, pageSize: 200 }), maxItems: 100 })).toEqual(['issues.search: its page of 200 is larger than the 100 records an answer may hold']);
  });

  it('PSET-14 a write whose manifest does not read before through the profile is a finding', () => {
    const { manifest: _manifest, ...bare } = setLabels; // eslint-disable-line @typescript-eslint/no-unused-vars -- the manifest is what is left out
    expect(withOperation(bare)).toEqual(['issues.set_labels: a write needs a manifest that reads before through issues.get_many or issues.search']);
    expect(withOperation({ ...closeMilestone, manifest: { readBefore: { operation: 'issues.search' } } })).toEqual(['issues.close_milestone: a write needs a manifest that reads before through issues.milestones']);
  });

  it('PSET-14 a record whose id is not a string, or whose open is not a boolean, is a finding; a read without a record is one too', () => {
    expect(withOperation(search, { ...RECORDS, 'issues.search': { id: 12, open: 'opened' } })).toEqual(['issues.search: the id of a record is a number, the profile says a string', 'issues.search: open of a record is a string, the profile says a boolean']);
    expect(withOperation(search, { 'issues.get_many': RECORDS['issues.get_many'], 'issues.milestones': RECORDS['issues.milestones'] })).toEqual(['issues.search: no recorded record was given to check']);
    expect(withOperation(search, { ...RECORDS, 'issues.search': { id: '12' } })).toEqual(['issues.search: a record has no open']);
    expect(withOperation(search, { ...RECORDS, 'issues.search': { number: 12, open: true } })).toEqual(['issues.search: a record has no id']);
  });

  it('PSET-14 operations under a prefix are found by what follows the first segment', () => {
    const prefixed = conforming.operations.map((o) => ({ ...o, id: o.id.replace(/^issues\./, 'gt.'), ...(o.manifest === undefined ? {} : { manifest: { readBefore: { operation: (o.manifest.readBefore as { operation: string }).operation.replace(/^issues\./, 'gt.') } } }) }));
    const records = Object.fromEntries(Object.entries(RECORDS).map(([k, v]) => [k.replace(/^issues\./, 'gt.'), v]));
    expect(trackerProfileFindings({ operations: prefixed, records, prefix: 'gt' })).toEqual([]);
  });

  it('PSET-14 the contract throws one error that lists every finding', () => {
    const broken = { operations: [{ ...comment, risk: 'write' }, { ...search, maxItems: 10 }], records: { 'issues.search': RECORDS['issues.search'] } };
    expect(() => {
      trackerProfileContract(broken);
    }).toThrow('issues.comment: risk is write, the profile says write_opaque\nissues.search: its page of 50 is larger than the 10 records an answer may hold');
  });

  it('PSET-14 the operations of a loaded configuration are read with their paging and their answer limit, one connection at a time', () => {
    const loaded = {
      policy: {
        operations: [
          { id: 'issues.search', risk: 'read', connection: 'gitea', inputSchema: search.inputSchema },
          { id: 'issues.set_labels', risk: 'write', connection: 'gitea', inputSchema: setLabels.inputSchema, manifest: setLabels.manifest },
          { id: 'issues.code_read', risk: 'read', connection: 'gitea', inputSchema: {} },
          { id: 'other.search', risk: 'read', connection: 'other', inputSchema: {} },
        ],
      },
      paging: new Map([['issues.search', PAGED]]),
      bindings: new Map<string, { kind: string; mapping?: { response: { maxItems: number } }; response?: { maxItems: number } }>([
        ['issues.search', { kind: 'http', mapping: { response: { maxItems: 50 } } }],
        ['issues.set_labels', { kind: 'http', mapping: { response: { maxItems: 100 } } }],
        ['issues.code_read', { kind: 'code', response: { maxItems: 20 } }],
      ]),
    };
    expect(profileOperationsOf(loaded, 'gitea')).toEqual([
      { id: 'issues.search', risk: 'read', inputSchema: search.inputSchema, paging: PAGED, maxItems: 50 },
      { id: 'issues.set_labels', risk: 'write', inputSchema: setLabels.inputSchema, manifest: setLabels.manifest },
      { id: 'issues.code_read', risk: 'read', inputSchema: {}, maxItems: 20 },
    ]);
    expect(profileOperationsOf(loaded).map((o) => o.id)).toContain('other.search');
  });
});
