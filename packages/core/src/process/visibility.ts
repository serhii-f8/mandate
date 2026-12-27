// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { ProcessRun, RunStatus } from './run.js';

/**
 * Whose runs a caller may see (PRC-13, TRG-2), written once: the single-run checks and the list
 * are built from it, so a list never shows a run its own surface would answer "not found" for.
 */
export interface RunVisibility {
  readonly subject: string;
  /** The processes a role of the caller lists under the active configuration. */
  readonly triggerProcessIds: readonly string[];
  /** A viewer of the audit log, on a page. The tools never set it: the audit log is a page (UI-5). */
  readonly all: boolean;
}

/**
 * A run is visible to its starter; to everyone `all` is set for; and, when a trigger started it,
 * to callers one of whose roles lists its process: its starter is a service account, which opens
 * no page. A run a person started stays that person's, whoever else may start the process.
 */
export function runVisibleTo(visibility: RunVisibility, run: Pick<ProcessRun, 'starter' | 'trigger' | 'processId'>): boolean {
  if (visibility.all || run.starter.subject === visibility.subject) return true;
  return run.trigger !== undefined && visibility.triggerProcessIds.includes(run.processId);
}

/** What `ProcessRunRepository.list` returns: visible runs, newest first, then by ID descending. */
export interface RunListFilter {
  readonly visibleTo: RunVisibility;
  readonly status?: RunStatus;
  readonly processId?: string;
  /** The last run of the page before: only runs after it in the order are returned. */
  readonly before?: { readonly createdAt: Date; readonly id: string };
  readonly limit: number;
}
