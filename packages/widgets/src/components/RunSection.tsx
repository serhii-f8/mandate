// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { ReactElement } from 'react';
import type { RunModel } from '../model.js';

/** PRC-7: the api's `PROCESS_ENDED_TEXT`, the same sentence. */
export const RUN_ENDED_TEXT = 'The process run this change-set belongs to has ended, so it will not be executed. Cancel it, or start the process again.';

/**
 * APR-5, UI-8: the process run a change-set is a step of: which step, of how many, of which
 * process. The title and the step ID come from configuration and render as text only (SEC-5).
 * The link to the run's page is there only when the answer gave it one, which the server does
 * for the run's starter and for audit viewers: the browser decides nothing.
 * PRC-7: when the run has ended before the change-set was started, it says so, unless the view says it itself (`showEnd`).
 */
export function RunSection({ run, showEnd = true }: { run: RunModel | undefined; showEnd?: boolean }): ReactElement | null {
  if (run === undefined) return null;
  return (
    <section className="run" aria-label="Process run">
      <p>{`Step ${String(run.position)} of ${String(run.of)} (${run.step}) of process "${run.title}"`}</p>
      {run.href === undefined ? null : <a href={run.href}>Open the run</a>}
      {showEnd && run.ended === true ? <p>{RUN_ENDED_TEXT}</p> : null}
    </section>
  );
}
