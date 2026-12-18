// Changesets: every write to a knowledge graph as one reviewable unit.
//
// A writer no longer calls `putEntity` / `batch` itself. It builds a
// ChangeSet (the same BatchOps it would have applied, plus who proposes it
// and why) and submits it to a CurationGate. The KB's curation policy then
// applies it, holds it for a human, or discards it.

import type { BatchOp } from '../store/types.js';
import type { ProvenanceStamp } from '../types/entity.js';
import type { ChangeSetUndo } from './undo.js';
import type { OntologyOp } from './ontology-edit.js';

export const CHANGESET_SOURCES = [
  'observation',
  'consolidation',
  'wave-analysis',
  'okb-ingest',
  'rca',
  'verifier',
  'gap-miner',
  'agent',
  'human',
  'migration',
  'source-alignment',
] as const;
export type ChangeSetSource = (typeof CHANGESET_SOURCES)[number];

export const CHANGESET_KINDS = [
  'add',
  'update',
  'merge',
  'supersede',
  'delete',
  'reclassify',
  'ontology',
  'source-edit',
] as const;
export type ChangeSetKind = (typeof CHANGESET_KINDS)[number];

/**
 * proposed → applied            (policy: apply)
 * proposed → held → accepted    (a reviewer accepts; the ops are applied then)
 *                 → rejected
 * proposed → discarded          (policy: discard)
 * proposed → failed             (apply threw; nothing was written)
 * applied|accepted → reverted   (undone; P4's evaluation gate, or a person)
 *                  → held       (undone and back in the review queue)
 */
export type ChangeSetStatus =
  | 'proposed'
  | 'applied'
  | 'held'
  | 'accepted'
  | 'rejected'
  | 'discarded'
  | 'failed'
  | 'reverted';

/** One piece of evidence behind a proposal: a session line, a capture, a URL. */
export interface ChangeSetEvidence {
  kind: string;
  ref: string;
  excerpt?: string;
}

export interface ChangeSetDecision {
  action: CurationAction;
  /** Index of the matching rule in the policy, or -1 for the default. */
  rule: number;
  reason: string;
  /** The near-duplicate score, when a rule asked for one. */
  similarity?: number;
  /** The existing entity that score is against, when the scorer named it. */
  similarTo?: string;
  at: string;
}

export interface ChangeSetReview {
  by: string;
  at: string;
  note?: string;
  /** The bulk accept this was part of (accept-bulk), for evaluating and reverting it as one. */
  batch?: string;
}

export interface ChangeSet {
  id: string;
  source: ChangeSetSource;
  kind: ChangeSetKind;
  ops: BatchOp[];
  /** Class edits (kind `ontology` only); applied to the gate's ontology directory. */
  ontologyOps?: OntologyOp[];
  /**
   * Edits to a source OUTSIDE the graph — a Confluence page, a knowledge-pack
   * file, code (kind `source-edit` only). Accepting one changes nothing in the
   * graph: it records the decision, and whatever `action` names is carried
   * out by an applier listening for `changeset:accepted`.
   */
  sourceEdits?: SourceEdit[];
  /** The finding a source-edit changeset came from, as its producer wrote it. */
  finding?: Record<string, unknown>;
  /**
   * What carrying out an accepted source-edit did, one entry per attempt,
   * newest last (recordOutcome). The applier runs outside the KB — it holds
   * the credentials for Confluence, git and the issue tracker.
   */
  outcomes?: SourceEditOutcome[];
  provenance: ProvenanceStamp;
  rationale: string;
  evidence: ChangeSetEvidence[];
  /** Groups changesets reviewed together, e.g. one wave-analysis run. */
  groupId?: string;
  /** Layer the change touches (L0–L3 for the coding KB), when known. */
  layer?: string;
  createdAt: string;
  status: ChangeSetStatus;
  decision?: ChangeSetDecision;
  review?: ChangeSetReview;
  appliedAt?: string;
  error?: string;
  /** What applying changed, for revert(); absent on changesets applied before undo existed. */
  undo?: ChangeSetUndo;
  /** The Dolt commit that holds exactly this changeset's writes (a versioned
   *  store only); `revert()` tries `DOLT_REVERT` of it first. */
  commit?: string;
  /** Each time it was undone, newest last. */
  reverts?: ChangeSetRevert[];
  /**
   * Held only: later submissions folded into this one instead of being
   * stored on their own (CurationGate.submit). A write that names an entity
   * this changeset adds joins it, so it lands when the entity does; a newer
   * held proposal of the same entity (same source, type and name) replaces
   * the entity's content here instead of stacking a second copy.
   */
  joined?: ChangeSetJoin[];
  /** Entity ids a folded proposal minted → the id this changeset keeps. */
  aliases?: Record<string, string>;
}

export interface SourceEdit {
  target: {
    /** confluence | pack | mkdocs | code, or another source kind */
    kind: string;
    /** The source's id in the producer's config. */
    source: string;
    /** The item inside it: `confluence:<pageId>`, `<source>:<path>`. */
    itemId: string;
    title?: string;
    url?: string;
    locator?: Record<string, unknown>;
  };
  /** The text as it is now ('' = nothing there yet: an addition). */
  current: string;
  proposed: string;
  /** What accepting it does: edit | comment | change-request | pull-request | issue | draft-pr | none. */
  action: string;
}

export interface SourceEditOutcome {
  /** Index into `sourceEdits`; -1 for the changeset as a whole (e.g. an undecided finding). */
  edit: number;
  /** The action that ran — the one configured when it ran, which can differ from `SourceEdit.action`. */
  action: string;
  status: 'done' | 'failed' | 'skipped';
  /** Where the result is: the PR, comment, issue or page version URL, or a file path. */
  ref?: string;
  /** What went wrong, or why it was skipped. */
  error?: string;
  by: string;
  at: string;
}

export const SOURCE_EDIT_OUTCOME_STATUSES = ['done', 'failed', 'skipped'] as const;

export interface ChangeSetJoin {
  /** The id the folded submission would have had. */
  id: string;
  at: string;
  why: 'names-held-entity' | 'same-entity-proposed-again';
  rationale: string;
}

export interface ChangeSetRevert extends ChangeSetReview {
  /** Back to `held` (true) or `reverted` for good. */
  hold: boolean;
  /** The commit the revert made (a versioned store only). */
  commit?: string;
  /** How it was undone: `DOLT_REVERT` of the changeset's commit, or the
   *  recorded undo ops (no commit, or the commit was out of scope). */
  method?: 'dolt-revert' | 'undo-ops';
}

/** What a writer hands to `submit()`: everything but the bookkeeping. */
export type ChangeSetInput = Omit<
  ChangeSet,
  'id' | 'createdAt' | 'status' | 'decision' | 'review' | 'appliedAt' | 'error' | 'undo' | 'commit' | 'reverts' | 'joined' | 'aliases' | 'outcomes'
> & { id?: string };

export type CurationAction = 'apply' | 'hold' | 'discard';

/**
 * One policy rule. Every field that is present must match; absent fields
 * match anything. First matching rule wins.
 */
export interface CurationRule {
  source?: ChangeSetSource | ChangeSetSource[];
  kind?: ChangeSetKind | ChangeSetKind[];
  /** Matches when ANY put op's entityType is listed. */
  entityType?: string | string[];
  /** Matches the changeset's `layer`. */
  layer?: string | string[];
  /** Matches only when the caller-supplied similarity is above this. */
  nearDuplicateAbove?: number;
  /**
   * Matches only when the caller-supplied evidence count (e.g. distinct days
   * among a new insight's sources) is below this. No evidence hook, or a
   * non-finite count, means the rule does not apply.
   */
  evidenceBelow?: number;
  action: CurationAction;
  reason?: string;
}

export interface CurationPolicy {
  /** Name of the KB the policy governs (for messages only). */
  kb: string;
  rules: CurationRule[];
  /** When no rule matches. Default `hold`. */
  default?: CurationAction;
}
