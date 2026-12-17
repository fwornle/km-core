// Changesets and curation policies: every write as a reviewable unit.
export { CurationGate, changesetCommitMessage } from './gate.js';
export type { CompactOptions, CurationGateOptions, ListFilter, ProducerSettings, RevertOptions, RevertResult } from './gate.js';
export { fingerprint } from './undo.js';
export { applyOntologyOps, revertOntologyOps, ontologyConflicts, checkOntologyOp } from './ontology-edit.js';
export type { OntologyOp, OntologyUndoEntry } from './ontology-edit.js';
export type { ChangeSetUndo } from './undo.js';
export { evaluatePolicy, validatePolicy } from './policy.js';
export type { PolicyContext, PolicyResult, SimilarityScore } from './policy.js';
export { CHANGESET_SOURCES, CHANGESET_KINDS, SOURCE_EDIT_OUTCOME_STATUSES } from './types.js';
export type {
  ChangeSet,
  ChangeSetInput,
  ChangeSetSource,
  ChangeSetKind,
  ChangeSetStatus,
  ChangeSetEvidence,
  ChangeSetDecision,
  ChangeSetReview,
  ChangeSetRevert,
  ChangeSetJoin,
  SourceEdit,
  SourceEditOutcome,
  CurationAction,
  CurationRule,
  CurationPolicy,
} from './types.js';
export { gatedStore } from './gated-store.js';
export type { GatedStore, ChangeContext } from './gated-store.js';
