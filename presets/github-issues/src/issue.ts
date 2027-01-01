// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The normalised GitHub issue and milestone the code reads answer (OPS-5), with the names of the
 * tracker profile: `id` is the issue number or the milestone number as a string, `open` a boolean
 * beside GitHub's own `state`. Upstream content is data (SEC-5): only the keys below leave this
 * module. `scope` comes from the address GitHub gives in the issue or the milestone, so core's scope
 * check compares what the upstream says, not the arguments (POL-2); no request is ever built from it.
 */
import { type RepoScope, toRepoScope } from './args.js';

export type GitHubState = 'open' | 'closed';

export interface GitHubIssue {
  /** The issue number, as a decimal string. */
  readonly id: string;
  readonly title: string;
  readonly state: GitHubState;
  /** True exactly when `state` is `open`. */
  readonly open: boolean;
  /** Label names, sorted by code point. */
  readonly labels: readonly string[];
  /** The milestone's title; null for none. A GitHub issue has at most one. */
  readonly milestone: string | null;
  /** Login names. */
  readonly assignees: readonly string[];
  readonly updated_at: string;
  /** The issue's page, as GitHub gives it. */
  readonly url: string;
  /** `owner/repo` of the issue's own repository. */
  readonly scope: string;
  readonly body: string;
}

export interface GitHubMilestone {
  /** The milestone number, as a decimal string. */
  readonly id: string;
  readonly title: string;
  readonly state: GitHubState;
  /** True exactly when `state` is `open`. */
  readonly open: boolean;
  /** The due date as GitHub gives it; null for none. */
  readonly due_on: string | null;
  /** `owner/repo` of the milestone's own repository. */
  readonly scope: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isState(value: unknown): value is GitHubState {
  return value === 'open' || value === 'closed';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** True when the raw issue is a pull request: GitHub's issue endpoints answer both and mark one by the key `pull_request`. */
export function isPullRequest(raw: unknown): boolean {
  return isRecord(raw) && raw.pull_request !== undefined && raw.pull_request !== null;
}

/** The repository in an address that ends in `/repos/{owner}/{repo}`, with `/milestones/{n}` after it for a milestone. */
const ADDRESS = /\/repos\/([^/]+\/[^/]+)(?:\/milestones\/[0-9]+)?$/;

function scopeOfAddress(address: unknown): string | undefined {
  return typeof address === 'string' ? toRepoScope(ADDRESS.exec(address)?.[1])?.scope : undefined;
}

/** The names in a list whose entries are objects with `key` or, as the API description allows for labels, the names themselves. */
function namesOf(raw: unknown, key: string): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names: string[] = [];
  for (const entry of raw as unknown[]) {
    const name = isRecord(entry) ? entry[key] : entry;
    if (typeof name !== 'string') return undefined;
    names.push(name);
  }
  return names;
}

/** The normalised issue; undefined for a pull request or a malformed issue. */
export function toIssue(raw: unknown): GitHubIssue | undefined {
  if (!isRecord(raw) || isPullRequest(raw)) return undefined;
  const { number, title, state, updated_at: updatedAt, html_url: url, milestone } = raw;
  if (!isNumber(number) || typeof title !== 'string' || typeof updatedAt !== 'string' || typeof url !== 'string' || !isState(state)) return undefined;
  const scope = scopeOfAddress(raw.repository_url);
  const labels = namesOf(raw.labels, 'name');
  // `assignees` is not a required key of the API description; `body` is null for an issue without a text.
  const assignees = namesOf(raw.assignees ?? [], 'login');
  const body = raw.body ?? '';
  if (scope === undefined || labels === undefined || assignees === undefined || typeof body !== 'string') return undefined;
  let milestoneTitle: string | null = null;
  if (milestone !== null && milestone !== undefined) {
    if (!isRecord(milestone) || typeof milestone.title !== 'string') return undefined;
    milestoneTitle = milestone.title;
  }
  return { id: String(number), title, state, open: state === 'open', labels: labels.sort(), milestone: milestoneTitle, assignees, updated_at: updatedAt, url, scope, body };
}

/** The normalised milestone; undefined for a malformed one. */
export function toMilestone(raw: unknown): GitHubMilestone | undefined {
  if (!isRecord(raw)) return undefined;
  const { number, title, state } = raw;
  const dueOn = raw.due_on ?? null;
  const scope = scopeOfAddress(raw.url);
  if (!isNumber(number) || typeof title !== 'string' || !isState(state) || scope === undefined) return undefined;
  if (dueOn !== null && typeof dueOn !== 'string') return undefined;
  return { id: String(number), title, state, open: state === 'open', due_on: dueOn, scope };
}

/** `/repos/<owner>/<repo>`, each segment percent-encoded; the segments were checked by `toRepoScope`. */
export function repoPath(repo: RepoScope): string {
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
}
