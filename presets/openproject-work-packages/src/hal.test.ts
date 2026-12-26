// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { recordedBody } from '../test/replay.ts';
import { toCurrent, toIssue, toMilestone, toNamed, wholeList } from './hal.ts';

const WORK_PACKAGE = 'GET /api/v3/work_packages/44';

/** The recorded work package 44 with other `_links`. */
async function withLinks(links: Record<string, unknown>): Promise<Record<string, unknown>> {
  const raw = await recordedBody('get-many-website', WORK_PACKAGE);
  return { ...raw, _links: { ...(raw._links as Record<string, unknown>), ...links } };
}

describe('OPS-5 SEC-5 what is read from a HAL work package', () => {
  it('OPS-5 a recorded work package comes out under the profile names, with nothing else', async () => {
    const issue = toIssue(await recordedBody('get-many-website', WORK_PACKAGE));
    expect(issue).toEqual({ id: 44, title: 'Website item 07', state: 'Closed', milestone: null, milestones: [], assignees: [], updated_at: expect.any(String) as string, scope: '3', body: '' });
  });

  it('OPS-5 the assignee is a list of one name, the description is the body', async () => {
    const raw = await withLinks({ assignee: { href: '/api/v3/users/9', title: 'Ada Example' } });
    expect(toIssue({ ...raw, description: { format: 'markdown', raw: 'Steps:\n1. open', html: '<p>ignored</p>' } })).toMatchObject({ assignees: ['Ada Example'], body: 'Steps:\n1. open' });
    expect(toIssue(await withLinks({ assignee: { href: '/api/v3/users/9' } }))).toBeUndefined();
  });

  it('OPS-5 one target version is the milestone; several make the milestone the list of their names, never null', async () => {
    const one = await withLinks({ targetVersions: [{ href: '/api/v3/versions/5', title: '1.0' }] });
    expect(toIssue(one)).toMatchObject({ milestone: '1.0', milestones: ['1.0'] });
    expect(toCurrent(one)).toMatchObject({ targetVersions: 1, scope: '3' });
    const two = await withLinks({ targetVersions: [{ href: '/api/v3/versions/5', title: '1.0' }, { href: '/api/v3/versions/6', title: '1.1' }] });
    expect(toIssue(two)).toMatchObject({ milestone: ['1.0', '1.1'], milestones: ['1.0', '1.1'] });
    // No target version is the only thing that reads as null.
    expect(toIssue(await withLinks({ targetVersions: [] }))).toMatchObject({ milestone: null, milestones: [] });
    // What OpenProject 17.9.12 answered for a work package with two target versions.
    const recorded = await recordedBody('observed/two-target-versions', 'PATCH /api/v3/work_packages/46');
    expect(toIssue(recorded)).toMatchObject({ id: 46, milestone: ['1.0', '1.1'], milestones: ['1.0', '1.1'] });
    expect(toCurrent(recorded)).toMatchObject({ targetVersions: 2 });
    expect(toCurrent(two)).toMatchObject({ targetVersions: 2 });
  });

  it('OPS-5 a work package without a status title, a project link of this API or a list of target versions is not read at all', async () => {
    expect(toIssue(await withLinks({ status: { href: '/api/v3/statuses/12' } }))).toBeUndefined();
    expect(toIssue(await withLinks({ project: { href: '/api/v3/portfolios/3', title: 'P' } }))).toBeUndefined();
    expect(toIssue(await withLinks({ project: { href: '/api/v3/projects/acme', title: 'P' } }))).toBeUndefined();
    expect(toIssue(await withLinks({ targetVersions: undefined }))).toBeUndefined();
    expect(toIssue(await withLinks({ targetVersions: [{ href: '/api/v3/versions/5' }] }))).toBeUndefined();
    expect(toCurrent(await withLinks({ targetVersions: undefined }))).toBeUndefined();
    expect(toCurrent({ ...(await withLinks({})), lockVersion: '0' })).toBeUndefined();
    for (const raw of [null, [], 'x', {}, { id: 1 }]) expect(toIssue(raw)).toBeUndefined();
  });

  it('OPS-5 a project below a path prefix is still read: the link ends in the project path', async () => {
    expect(toIssue(await withLinks({ project: { href: '/openproject/api/v3/projects/3', title: 'P' } }))).toMatchObject({ scope: '3' });
  });
});

describe('OPS-5 SEC-5 statuses, versions and lists', () => {
  it('OPS-5 a status or version is taken with its own link only when the link is plain and names the same ID', () => {
    const status = (href: unknown): unknown => ({ id: 12, name: 'Closed', _links: { self: { href } } });
    expect(toNamed(status('/api/v3/statuses/12'), 'statuses')).toEqual({ id: 12, name: 'Closed', href: '/api/v3/statuses/12' });
    expect(toNamed(status('/openproject/api/v3/statuses/12'), 'statuses')).toMatchObject({ href: '/openproject/api/v3/statuses/12' });
    for (const href of ['/api/v3/statuses/1', '/api/v3/versions/12', 'https://other.example.test/api/v3/statuses/12', '/api/v3/statuses/12"', '/a b/api/v3/statuses/12', null]) {
      expect(toNamed(status(href), 'statuses'), String(href)).toBeUndefined();
    }
    expect(toNamed({ id: 12, _links: { self: { href: '/api/v3/statuses/12' } } }, 'statuses')).toBeUndefined();
  });

  it('OPS-5 a version comes out as a milestone: name as title, status as state, end date as due_on', () => {
    expect(toMilestone({ id: 5, name: '1.0', status: 'open', endDate: null, sharing: 'none' })).toEqual({ id: 5, title: '1.0', state: 'open', due_on: null });
    expect(toMilestone({ id: 5, name: '1.0', status: 'locked', endDate: '2027-03-31' })).toEqual({ id: 5, title: '1.0', state: 'locked', due_on: '2027-03-31' });
    expect(toMilestone({ id: 5, name: '1.0' })).toBeUndefined();
    expect(toMilestone({ id: 5, name: '1.0', status: 'open', endDate: 20270331 })).toBeUndefined();
  });

  it('OPS-6 a list that holds fewer elements than its total is not read as the whole list', () => {
    expect(wholeList({ total: 2, _embedded: { elements: [{}, {}] } })).toHaveLength(2);
    expect(wholeList({ total: 3, _embedded: { elements: [{}, {}] } })).toBeUndefined();
    expect(wholeList({ _embedded: { elements: [] } })).toBeUndefined();
    expect(wholeList([])).toBeUndefined();
  });
});
