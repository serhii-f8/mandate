// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The normalised Gitea issue and milestone the code reads answer (OPS-5), with the names of the
 * tracker profile: `id` is the issue number or the milestone ID as a string, `open` a boolean
 * beside Gitea's own `state`. Upstream content is data (SEC-5): only the keys below leave this
 * module, and an issue's `scope` comes from its own `repository`, so core's scope check compares
 * what the upstream says, not the arguments (POL-2).
 */
import type { RepoScope } from './args.js';

export type GiteaState = 'open' | 'closed';

export interface GiteaIssue {
  /** The issue number, as a decimal string. */
  readonly id: string;
  readonly title: string;
  readonly state: GiteaState;
  /** True exactly when `state` is `open`. */
  readonly open: boolean;
  /** Label names, sorted by code point. */
  readonly labels: readonly string[];
  /** The milestone's title; null for none. A Gitea issue has at most one. */
  readonly milestone: string | null;
  /** Login names. */
  readonly assignees: readonly string[];
  readonly updated_at: string;
  /** The issue's page, as Gitea gives it. */
  readonly url: string;
  /** `owner/repo` of the issue's own repository. */
  readonly scope: string;
  readonly body: string;
}

export interface GiteaMilestone {
  /** The milestone ID, as a decimal string. */
  readonly id: string;
  readonly title: string;
  readonly state: GiteaState;
  /** True exactly when `state` is `open`. */
  readonly open: boolean;
  /** The due date as Gitea gives it; null for none. */
  readonly due_on: string | null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isState(value: unknown): value is GiteaState {
  return value === 'open' || value === 'closed';
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** True when the raw issue is a pull request (`pull_request` present and not null). */
export function isPullRequest(raw: unknown): boolean {
  return isRecord(raw) && raw.pull_request !== undefined && raw.pull_request !== null;
}

/** The `key` of every entry of a list Gitea answers as objects; `null` (Gitea's empty list) is `[]`. */
function namesOf(raw: unknown, key: string): string[] | undefined {
  if (raw === null) return [];
  if (!Array.isArray(raw)) return undefined;
  const names: string[] = [];
  for (const entry of raw as unknown[]) {
    const name = isRecord(entry) ? entry[key] : undefined;
    if (typeof name !== 'string') return undefined;
    names.push(name);
  }
  return names;
}

/** The normalised issue; undefined for a pull request or a malformed issue. */
export function toIssue(raw: unknown): GiteaIssue | undefined {
  if (!isRecord(raw) || isPullRequest(raw)) return undefined;
  const { number, title, state, updated_at: updatedAt, html_url: url, repository, milestone } = raw;
  if (!isId(number) || typeof title !== 'string' || typeof updatedAt !== 'string' || typeof url !== 'string' || !isState(state)) return undefined;
  if (!isRecord(repository) || typeof repository.owner !== 'string' || typeof repository.name !== 'string') return undefined;
  const labels = namesOf(raw.labels, 'name');
  const assignees = namesOf(raw.assignees ?? null, 'login');
  if (labels === undefined || assignees === undefined) return undefined;
  let milestoneTitle: string | null = null;
  if (milestone !== null && milestone !== undefined) {
    if (!isRecord(milestone) || typeof milestone.title !== 'string') return undefined;
    milestoneTitle = milestone.title;
  }
  // Gitea answers `""` for an issue without a text.
  const body = raw.body ?? '';
  if (typeof body !== 'string') return undefined;
  return {
    id: String(number),
    title,
    state,
    open: state === 'open',
    labels: labels.sort(),
    milestone: milestoneTitle,
    assignees,
    updated_at: updatedAt,
    url,
    scope: `${repository.owner}/${repository.name}`,
    body,
  };
}

/** The normalised milestone; undefined for a malformed one. */
export function toMilestone(raw: unknown): GiteaMilestone | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, title, state } = raw;
  const dueOn = raw.due_on ?? null;
  if (!isId(id) || typeof title !== 'string' || !isState(state)) return undefined;
  if (dueOn !== null && typeof dueOn !== 'string') return undefined;
  return { id: String(id), title, state, open: state === 'open', due_on: dueOn };
}

/** `/repos/<owner>/<repo>`, each segment percent-encoded; the segments were checked by `toRepoScope`. */
export function repoPath(repo: RepoScope): string {
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
}
