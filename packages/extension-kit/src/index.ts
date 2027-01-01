// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The public interface of `@mandate/extension-kit` (EXT-5, NFR-18): what a preset package written
 * outside the Mandate repository needs to load itself as the server does and to run its contract
 * tests. Nothing here names a type of the platform's internal packages; the types an author
 * writes against come from `@mandate/connector-sdk`.
 */
export {
  contractRead,
  contractWrite,
  presetConnectionYaml,
  recordingsFreeOf,
  replayRecordings,
  type ContractBinding,
  type RecordedExchange,
} from '../../testing/src/preset-contract.js';
export {
  profileOperationsOf,
  trackerProfileContract,
  trackerProfileFindings,
  type ProfileOperation,
  type ProfilePaging,
  type ProfileSource,
  type TrackerProfileFinding,
  type TrackerProfileInput,
} from '../../testing/src/tracker-profile.js';
export { startFakeUpstream, type FakeHandler, type FakeResponse, type FakeUpstream, type RecordedRequest } from '../../testing/src/fake-upstream.js';
export { loadPreset, type KitAdapter, type KitIssue, type KitOperation, type KitPreset, type LoadPresetInput, type LoadPresetResult } from './load-preset.js';
// Lines of their own: the report is compared line by line, and a changed line reads as a removed one (NFR-18).
export { loadBoundContent, type BoundContentResult } from './load-preset.js';
export { type ProfileConfiguration, type ProfileCursorPaging } from '../../testing/src/tracker-profile.js';
export { EXTENSION_KIT_VERSION } from './version.js';
