// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { useCallback, useRef, useState } from 'react';
import { RUN_ENDED_TEXT } from '../components/RunSection.js';
import type { ActionResult } from '../model.js';

export interface Action {
  busy: boolean;
  message?: string;
  run<T>(prefix: string, call: () => Promise<ActionResult<T>>, onOk: (value: T) => void): void;
}

/** PRC-7: the page's API refuses with a code. This one is a race with the end of the run, so no view hides the button in time. */
const refusalText = (message: string): string => (message === 'process_ended' ? RUN_ENDED_TEXT : message);

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** One action in flight per view: `run` is ignored while another call is pending. */
export function useAction(): Action {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>(undefined);
  // The ref closes the window between a click and React's re-render (a double click).
  const inFlight = useRef(false);

  const run = useCallback(
    <T>(prefix: string, call: () => Promise<ActionResult<T>>, onOk: (value: T) => void): void => {
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setMessage(undefined);
      const done = (failure?: string): void => {
        inFlight.current = false;
        setBusy(false);
        if (failure !== undefined) setMessage(prefix + failure);
      };
      let pending: Promise<ActionResult<T>>;
      try {
        pending = call();
      } catch (e) {
        done(errorText(e));
        return;
      }
      pending.then(
        (r) => {
          if (r.ok) {
            done();
            onOk(r.value);
          } else done(refusalText(r.message));
        },
        (e: unknown) => {
          done(errorText(e));
        },
      );
    },
    [],
  );

  return { busy, ...(message === undefined ? {} : { message }), run };
}
