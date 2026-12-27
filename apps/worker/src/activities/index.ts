// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/** Activities registered on the worker. Names and argument shapes are part of workflow history (ADR 0006). */
import type { ChangesetActivities, ProcessActivities, ProcessNotifyActivities, TriggerActivities } from '@mandate/temporal';
import type { echo } from './echo.js';

export { echo } from './echo.js';
export { createActivities, type ActivityDeps } from './changeset.js';
export { createProcessActivities, withRunNotification, type ProcessActivityDeps } from './process.js';
export { createTriggerActivities, type TriggerActivityDeps } from './trigger.js';
export { createExecutionGuard, type ExecutionGuardDeps } from './guard.js';
export { executionSettings, type ExecutionSettings } from './settings.js';

/** Every activity the worker registers: the smoke workflow's `echo`, the change-set activities, those of a process run and the firing of a trigger. */
export type WorkerActivities = ChangesetActivities & ProcessActivities & ProcessNotifyActivities & TriggerActivities & { readonly echo: typeof echo };
