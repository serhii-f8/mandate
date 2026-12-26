// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { ReactElement } from 'react';
import type { RunModel } from '../model.js';

/**
 * APR-2, UI-8: the process run a change-set is a step of: which step, of how many, of which
 * process. The title and the step ID come from configuration and render as text only (SEC-5).
 * The link to the run's page is there only when the answer gave it one, which the server does
 * for the run's starter and for audit viewers: the browser decides nothing.
 */
export function RunSection({ run }: { run: RunModel | undefined }): ReactElement | null {
  if (run === undefined) return null;
  return (
    <section className="run" aria-label="Process run">
      <p>{`Step ${String(run.position)} of ${String(run.of)} (${run.step}) of process "${run.title}"`}</p>
      {run.href === undefined ? null : <a href={run.href}>Open the run</a>}
    </section>
  );
}
