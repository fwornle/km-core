// Public API barrel for @fwornle/km-core.
//
// Plan 02: canonical type surface (CORE-01) plus UUIDv7 ID layer (CORE-03).
// Plan 03: PersistenceManager + Exporter primitives.
// Plan 04: GraphKMStore repository class — full library surface (CORE-01/02/03).

export const KM_CORE_VERSION = '0.1.0';

// CORE-02: GraphKMStore composition class — repository API + UUIDv7 stamping
// + events + atomic per-domain JSON export.
export { GraphKMStore, StoreReadOnlyError } from './store/GraphKMStore.js';
export type { GraphKMStoreOptions, HydrationStatus, ReloadStats } from './store/GraphKMStore.js';
// Dolt backend: connection options and database helpers (the caller
// resolves the connection; km-core never reads environment variables).
export { createDoltDatabase, dropDoltDatabase, DoltPersistence } from './store/dolt-persistence.js';
export type {
  DoltStoreOptions,
  CommitLogEntry,
  CommitDetail,
  CommitDetailEntity,
  CommitEntityInfo,
  CommitAddedEntity,
  KnowledgeTimeline,
  KnowledgeTimelineItem,
  KnowledgeTimelineDetail,
} from './store/dolt-persistence.js';
export { domainLayout } from './store/layout.js';
export type { ExportLayout } from './store/layout.js';
export { mergeGraphs, pruneTombstones, relationKey, tombstonesOf } from './store/merge.js';
export type { Tombstone, Tombstones, MergeStats } from './store/merge.js';

// CORE-03: UUIDv7 stamping + caller-supplied-id validation.
export { mintEntityId } from './ids/mint.js';
export { parseEntityId } from './ids/parse.js';

// CORE-01: canonical entity / relation / layer / id / serialized-graph types.
export type {
  Entity,
  Relation,
  Layer,
  SerializedGraph,
  ProvenanceStamp,
  EntityProvenance,
  SegmentConfirmation,
  DescriptionSegment,
  ResolutionRecord,
} from './types/entity.js';

export type { EntityId } from './ids/branded.js';

// Phase 57 D-03 — Project type registry (PROJECTS / Project / isProject).
// Closed-set vocabulary for `metadata.project` stamped on every km-core
// entity by Phase 57 writers (wave agents, canonical-mapper, km-core-adapter,
// online-mapper, legacy-ingest, backfill). Adding a new project = code
// change in src/types/project.ts + this file's consumers.
//
// Sub-path: `import { isProject } from '@fwornle/km-core/types';`
// Root barrel: `import { isProject } from '@fwornle/km-core';`
export { PROJECTS, isProject, PROJECT_RE, PROJECT_MAX, PLACEHOLDER_PROJECT } from './types/project.js';
export type { Project, KnownProject } from './types/project.js';

// Phase 60 D-14 + D-23 — Hierarchy roots registry (HIERARCHY_ROOTS const
// tuple, HierarchyRoot literal-union, HIERARCHY_ROOT_CLASS lookup map,
// isHierarchyRoot runtime typeguard). Closed-set of entity names whose
// `ontologyClass` is hard-locked at the writer + LLM-classifier boundary.
// Consumed by the Phase 60 writer guard
// (integrations/mcp-server-semantic-analysis/.../ontology-classification-agent.ts)
// and the one-shot repair script (scripts/repair-ck-ontology-class.mjs).
//
// Sub-path: `import { isHierarchyRoot } from '@fwornle/km-core/types';`
// Root barrel: `import { isHierarchyRoot } from '@fwornle/km-core';`
export { HIERARCHY_ROOTS, HIERARCHY_ROOT_CLASS, isHierarchyRoot } from './types/hierarchy-roots.js';
export type { HierarchyRoot } from './types/hierarchy-roots.js';

// Store API public types (D-17 BatchOp, D-18 FilterObject).
export type { BatchOp, FilterObject } from './store/types.js';

// Event payload types fired by GraphKMStore (D-16).
export type {
  EntityPutEvent,
  EntityDeleteEvent,
  RelationAddedEvent,
  RelationRemovedEvent,
} from './events/types.js';

// Pluggable ontology validator (D-19); v0.1 default is no-op.
// Phase 38 (ONTO-01/02): registryBackedValidator factory bridges the Phase 37
// pluggable-validator surface to the Phase 38 OntologyRegistry. Plan 38-05
// auto-wires this factory inside the GraphKMStore constructor when
// GraphKMStoreOptions.ontologyDir is set; standalone-usable for consumers
// that manage the registry lifecycle externally.
export type { OntologyValidator } from './validation/ontology.js';
export { noopOntologyValidator } from './validation/ontology.js';
export { registryBackedValidator } from './validation/ontology.js';

// Phase 38 (ONTO-01/02): OntologyRegistry — auto-discovers upper.json + sibling
// lower-ontology .json files in a configured directory, resolves per-class
// extends chains with child-wins property/relationship merging, exposes
// provenance + parent-chain accessors, and supports atomic reload (D-29).
// The registry is auto-wired into GraphKMStore by Plan 38-05 when
// GraphKMStoreOptions.ontologyDir is set; standalone use via the class.
export { OntologyRegistry } from './ontology/registry.js';
export type { OntologyRegistryOptions } from './ontology/registry.js';
export { loadOntologyFile } from './ontology/loader.js';
export { UPPER_CATEGORIES, isUpperCategory } from './ontology/categories.js';
export type { UpperCategory } from './ontology/categories.js';
// Phase 41 helper — bundled ontology dir for default-class resolution
// in resolveEntities. See ontology/defaultDir.ts for the rationale.
export { defaultOntologyDir } from './ontology/defaultDir.js';
export type {
  OntologyFile,
  OntologyClass,
  OntologyProperty,
  ResolvedClass,
} from './types/ontology.js';

// Phase 39 (DATA-02): per-segment provenance merge helper. Pure function,
// no store coupling; caller invokes BEFORE `store.putEntity` to fold new
// text into `entity.metadata.descriptionSegments[]` (append-confirmation
// on whitespace-normalized identical text per D-40, else push new segment
// per D-39). D-41 monitoring at the 100-segments / 50-confirmations
// thresholds via `process.stderr.write` (no `console.*`).
export { mergeDescriptionSegment } from './segments/merge.js';

// Phase 39 (DATA-01/DATA-02): backfillEntityDataModel library function +
// BackfillOptions + BackfillResolver + BackfillResult types. Per-system
// migration scripts (Phase 41 / 42 / 43) call this to stamp `validFrom`
// + synthetic `EntityProvenance` on legacy entities lacking them
// (D-36 + D-37 + D-38). Idempotent, resumable via atomic checkpoint
// (CF-D29 temp+rename), supports `dryRun:true`.
export { backfillEntityDataModel } from './backfill/index.js';
export type {
  BackfillOptions,
  BackfillResolver,
  BackfillResult,
} from './backfill/index.js';

// Phase 40 (PIPE-01 + DEDUP-01): 4-stage ingest framework + layered
// deduplication primitives. Caller-pluggable Extractor / Synthesizer /
// EmbeddingClient / LLMClient interfaces — A and B (Phase 41/42) wire
// their own concrete clients. Per-layer thresholds on the layer ctors;
// short-circuit-on-first-match per D-44. Pipeline threads ProvenanceStamp
// through all 4 stages; the store stage uses Phase 39 putEntity which
// handles supersession closure atomically (CR-01 widening covers legacy
// non-v7 predecessor ids).
export { IngestPipeline } from './pipeline/IngestPipeline.js';
export type {
  IngestPipelineOpts,
  IngestOpts,
  IngestResult,
  PhaseCallback,
  StageName,
  Extractor,
  Synthesizer,
} from './pipeline/types.js';

export { LayeredDeduplicator } from './dedup/LayeredDeduplicator.js';
export { JaccardNameMatcher } from './dedup/JaccardNameMatcher.js';
export { CosineEmbeddingMatcher } from './dedup/CosineEmbeddingMatcher.js';
export { LLMSemanticMatcher } from './dedup/LLMSemanticMatcher.js';
export type {
  ExactNameLayer,
  EmbeddingLayer,
  LLMSemanticLayer,
  MatchResult,
  DedupResult,
  EmbeddingClient,
  LLMClient,
} from './dedup/types.js';

// Phase 41 (INT-01 + PIPE-02): online-learning adapter +
// post-hoc resolveEntities + atomic mergeEntities primitive.
//
// INT-01 — Plan 41-02/04: thin read-only adapter that maps A's
// .data/observation-export/{observations,digests,insights}.json rows to
// KM-Core Entity instances, plus a library-function `reprojectFromOnlineStore`
// that pre-stamps Entity.legacyId (top-level, CF-D37) + emits aggregation
// edges. SC#2 enforced by construction — adapter never opens A's writer.
//
// PIPE-02 — Plan 41-05/06: atomic `mergeEntities` primitive (D-50 four-step
// batch: close duplicate + SUPERSEDED_BY edge + edge rewires + segment
// fold + survivor write) + user-facing `resolveEntities` post-hoc resolver
// that wraps Plans 01 (ontology) + 03 (getDegree) + 05 (mergeEntities) +
// 40 (LLMSemanticLayer) into one callable surface. Operators call
// `resolveEntities(store, { llmMatcher, provenance, classes?, dryRun? })`
// from a per-system script (Plan 41-07) or future Phase 44 REST route.
//
// Both sub-paths also ship as standalone sub-barrels for consumers who
// prefer narrower imports:
//   import { reprojectFromOnlineStore } from '@fwornle/km-core/adapters/online';
//   import { resolveEntities, mergeEntities } from '@fwornle/km-core/maintenance';
export { reprojectFromOnlineStore } from './adapters/online/index.js';
export type {
  ReprojectOptions,
  ReprojectResult,
  ReprojectCheckpoint,
  ReprojectSources,
  ProgressEvent,
} from './adapters/online/index.js';
export {
  mapObservationRow,
  mapDigestRow,
  mapInsightRow,
} from './adapters/online/index.js';
export type {
  ObservationRow,
  DigestRow,
  InsightRow,
} from './adapters/online/index.js';
export { resolveEntities, mergeEntities } from './maintenance/index.js';
export type {
  ResolveOptions,
  ResolveResult,
  ResolveEvent,
  MergeOptions,
  MergeResult,
} from './maintenance/index.js';

// Phase 42 (INT-02): Offline UKB Migration (B) surfaces.
//
// D-52  — Entity.embedding?: number[] schema extension lives in
//         src/types/entity.ts (no separate barrel — it's just a field).
// D-52a — syncQdrantFromStore maintenance op: rebuild a Qdrant index
//         from km-core's canonical entity store. km-core stays
//         Qdrant-agnostic; caller supplies the QdrantClient instance.
//         Re-exported from ./maintenance above for source-locality;
//         the additional re-export below covers callers who reach for
//         it directly via the root barrel.
// D-52c — FastembedEmbeddingClient: default EmbeddingClient impl
//         wrapping fastembed AllMiniLML6V2 (384-dim). Drop-in
//         replacement for any consumer of the Phase 40
//         EmbeddingClient interface (CosineEmbeddingMatcher,
//         LayeredDeduplicator, IngestPipeline).
//
// Sub-paths:
//   import { FastembedEmbeddingClient } from '@fwornle/km-core/embeddings';
//   import { syncQdrantFromStore } from '@fwornle/km-core/maintenance';
// Or via the root barrel (this file):
//   import { FastembedEmbeddingClient, syncQdrantFromStore } from '@fwornle/km-core';
export { syncQdrantFromStore } from './maintenance/syncQdrantFromStore.js';
export type {
  QdrantClient,
  SyncQdrantOptions,
  SyncQdrantResult,
  SyncQdrantEvent,
} from './maintenance/syncQdrantFromStore.js';
export { FastembedEmbeddingClient } from './embeddings/FastembedEmbeddingClient.js';
export type {
  FastembedEmbeddingClientOpts,
  FastembedQueryable,
  FlagEmbeddingInit,
} from './embeddings/FastembedEmbeddingClient.js';

// Phase 44 (API-01 + API-02): common REST router + Zod contracts + git-snapshot manager.
//
// API-01 — Plan 44-06: `createKmCoreRouter(store, router, opts)` factory ships
//          the canonical ~15-endpoint surface (entities CRUD, relations CRUD,
//          query, export, stats, ontology/*, graph/*, clusters, snapshots/*).
//          km-core stays framework-agnostic — consumer passes their own
//          express.Router(). Mount at `/api/v1/` on A/B/C.
//
// API-02 — Plan 44-04 + Plan 44-06: `SnapshotManager` git-backed snapshot/
//          restore over `.data/exports/`. Snapshot IDs = git tags
//          (`snapshot/<label>-<ts>`). Restore = `git checkout <tag> --
//          exportsRel/` + caller wipes LevelDB and restarts (S-2 hard-reset
//          + S-2 revised: handler wraps with restartRequired:true).
//          On a versioned (Dolt-backed) store (Dolt plan Step 6) the same
//          manager uses Dolt tags instead (`{ store }`), restores the running
//          store in place (no restart), and GET /entities/:id/history lists
//          the commits that changed an entity.
//
// A-4 — Plan 44-05: observation-view adapter (Entity → legacy reshape) for A's
//        typed views at /api/coding/{observations,digests,insights}.
//
// Sub-paths:
//   import { createKmCoreRouter } from '@fwornle/km-core/api';
//   import { EntitySchema } from '@fwornle/km-core/api/contracts';
//   import { SnapshotManager } from '@fwornle/km-core/snapshots';
// Or via the root barrel (this file).
export { createKmCoreRouter, createKMRoutes } from './api/index.js';
export type {
  KmCoreRouterOptions,
  RouterLike,
  RouteDescriptor,
} from './api/index.js';
export { EntityHistoryEntrySchema, EntityHistoryResponseSchema } from './api/contracts.js';
export type { EntityHistoryEntryWire, EntityHistoryResponseT } from './api/contracts.js';
export { SnapshotManager } from './snapshots/SnapshotManager.js';
export type {
  SnapshotEntry,
  SnapshotManagerOptions,
} from './snapshots/SnapshotManager.js';
export {
  observationToLegacy,
  digestToLegacy,
  insightToLegacy,
} from './adapters/observation-view.js';
export type {
  LegacyObservation,
  LegacyDigest,
  LegacyInsight,
} from './adapters/observation-view.js';

// Phase 44 Plan 12 (A-1 architectural close-out): inverse-direction
// adapter. Mirror of observation-view.ts above — the same field-map walked
// the other way. Used by:
//   * src/live-logging/ObservationWriter.js (live write-path cutover, R-4)
//   * scripts/migrate-sqlite-to-kmcore.mjs (one-shot SQLite → km-core
//     migration; previously duplicated this logic inline at lines 170-266).
// Both consumers share one source of truth so the legacyId placement,
// Pitfall 3 (BOTH entityType + ontologyClass), and Phase 39 D-30
// provenance stamp are encoded once.
//
// Sub-paths:
//   import { legacyObservationToEntity, ... } from '@fwornle/km-core/adapters/legacy-ingest';
//   import { legacyObservationToEntity, ... } from '@fwornle/km-core/adapters';
// Or via the root barrel (this file).
export {
  legacyObservationToEntity,
  legacyDigestToEntity,
  legacyInsightToEntity,
} from './adapters/legacy-ingest.js';
export type {
  LegacyObservationRow,
  LegacyDigestRow,
  LegacyInsightRow,
  LegacyIngestOptions,
} from './adapters/legacy-ingest.js';

// Changesets + curation policies (KM roadmap P1): every write as a
// reviewable unit, applied / held / discarded by the KB's policy.
export { CurationGate, evaluatePolicy, validatePolicy, gatedStore, CHANGESET_SOURCES, CHANGESET_KINDS, SOURCE_EDIT_OUTCOME_STATUSES, applyOntologyOps, revertOntologyOps, checkOntologyOp } from './changesets/index.js';
export type {
  CompactOptions, CurationGateOptions, ListFilter, PolicyContext, PolicyResult, SimilarityScore, GatedStore, ChangeContext,
  ChangeSet, ChangeSetInput, ChangeSetSource, ChangeSetKind, ChangeSetStatus,
  ChangeSetEvidence, ChangeSetDecision, ChangeSetReview,
  CurationAction, CurationRule, CurationPolicy, OntologyOp, OntologyUndoEntry, SourceEdit, SourceEditOutcome, ProducerSettings,
} from './changesets/index.js';
export type { RecordStore } from './store/persistence.js';

// Trust (KM roadmap P5): one derived 0–1 score per entity, shared by every KB.
export {
  computeTrust, storedTrust, trustChanged, pickCanonical, recomputeTrust,
  TRUST_FLOOR, SOURCE_AUTHORITY, CHANGESET_AUTHORITY, REVIEW_OVERDUE_FRESHNESS,
} from './trust/index.js';
export type { Trust, TrustSignals, TrustOptions, TrustStore, RecomputeOptions, RecomputeResult } from './trust/index.js';
