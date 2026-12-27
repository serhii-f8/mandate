// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code module of the GitLab issues preset (`mandate.code`, OPS-5), written to the operation
 * profile for tracker presets (ADR 0078, ADR 0087): three reads, three record writers and the
 * comment call. The SDK is imported as types only, so the built module needs nothing but its own
 * files.
 */
import type { PresetModule } from '@mandate/connector-sdk';
import { comment } from './comment.js';
import { setLabels } from './labels.js';
import { closeMilestones } from './milestones.js';
import { getIssues, searchIssues, searchMilestones } from './reads.js';
import { updateFields } from './update.js';

export default {
  operations: {
    search_issues: { kind: 'read', read: searchIssues },
    get_issues: { kind: 'read', read: getIssues },
    search_milestones: { kind: 'read', read: searchMilestones },
    update_fields: { kind: 'write', write: updateFields },
    set_labels: { kind: 'write', write: setLabels },
    close_milestones: { kind: 'write', write: closeMilestones },
    comment: { kind: 'call', call: comment },
  },
} satisfies PresetModule;
