// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
export type {
  ArgTemplate,
  ProcessDefinition,
  ProcessLiteral,
  ProcessOperand,
  ProcessPredicate,
  ProcessReference,
  ProcessRequirement,
  ProcessStep,
  StepResult,
} from './model.js';
export { asReference, failedRequirement, referencedFields, resolveArgs, stepReferences, type ResolveContext, type Resolved } from './references.js';
