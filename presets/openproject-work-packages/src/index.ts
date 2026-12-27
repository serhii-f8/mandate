// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Curated operations and manifests for OpenProject work packages (preset `preset.yaml`, CONN-8),
 * conforming to the operation profile for tracker presets (ADR 0078, ADR 0087). The default export
 * is the code module of `mandate.code` (OPS-5): three reads, the field writer, the version closer
 * and the comment call. The SDK is imported as types only, so the built module needs nothing but
 * its own files.
 */
import type { PresetModule } from '@mandate/connector-sdk';
import { closeMilestones } from './close.js';
import { comment } from './comment.js';
import { getIssues, searchIssues, searchMilestones } from './reads.js';
import { updateFields } from './update.js';

export default {
  operations: {
    search_issues: { kind: 'read', read: searchIssues },
    get_issues: { kind: 'read', read: getIssues },
    search_milestones: { kind: 'read', read: searchMilestones },
    update_fields: { kind: 'write', write: updateFields },
    close_milestones: { kind: 'write', write: closeMilestones },
    comment: { kind: 'call', call: comment },
  },
} satisfies PresetModule;
