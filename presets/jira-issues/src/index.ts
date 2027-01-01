// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Curated operations and manifests for Jira Cloud issues (preset `preset.yaml`, CONN-8), written to the
 * operation profile for tracker presets (ADR 0078, ADR 0087, ADR 0099). The default export is the code
 * module of `mandate.code` (OPS-5): three reads, three writers and the comment call. The SDK is
 * imported as types only, so the built module needs nothing but its own files.
 */
import { fileURLToPath } from 'node:url';
import type { PresetModule } from '@mandate/connector-sdk';
import { comment } from './comment.js';
import { setLabels } from './labels.js';
import { closeMilestones } from './milestones.js';
import { getIssues, listMilestones, searchIssues } from './reads.js';
import { updateFields } from './update.js';

/** Absolute directory of this preset package (holds `package.json`, `preset.yaml` and `spec/`); same from `src/` and `dist/`. */
export const PRESET_DIR: string = fileURLToPath(new URL('..', import.meta.url));

export default {
  operations: {
    search_issues: { kind: 'read', read: searchIssues },
    get_issues: { kind: 'read', read: getIssues },
    list_milestones: { kind: 'read', read: listMilestones },
    update_fields: { kind: 'write', write: updateFields },
    set_labels: { kind: 'write', write: setLabels },
    close_milestones: { kind: 'write', write: closeMilestones },
    comment: { kind: 'call', call: comment },
  },
} satisfies PresetModule;
