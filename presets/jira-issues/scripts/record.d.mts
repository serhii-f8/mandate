// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** What the unit test of the scrub rule imports; running the script records, importing it does nothing. */
export function createScrubber(input: { readonly site: string; readonly email: string; readonly token: string }): (value: unknown) => unknown;

export interface RecordedStep {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}
interface Named {
  readonly id: string;
  readonly name: string;
}
export function createIdNames(sandbox: { readonly versions: readonly Named[]; readonly statuses: readonly Named[] }): {
  readonly version: (recorded: string) => string;
  readonly learn: (step: RecordedStep, body: unknown) => void;
  readonly toSandbox: (step: RecordedStep) => RecordedStep;
  readonly toRecorded: (step: RecordedStep, body: unknown) => unknown;
};
