# Changelog

## [Unreleased]

### Changed

- The knowledge timeline reads lineage under `derived_from`, the single lineage edge type coding
  writes from now on, as well as the older `derivedFrom` (digest → observation) and
  `synthesizedFrom` (insight → digest), which every earlier commit still carries.

### Fixed

- `batch()` found each `removeRelation` op's edge by scanning every edge in the graph, so a
  batch removing tens of thousands of relations was quadratic. It now looks among the edges
  between the two endpoints.

## [0.2.8] - 2026-12-20

### Security

- `mysql2` (the Dolt client) 3.25.0 → 3.26.6: GHSA-v93x-5vhm-8mm2 (high, CVSS 8.2) and
  GHSA-c9h3-m48x-p3gh (medium, CVSS 5.3).

## [0.2.7] - 2026-12-20

### Fixed

- The graph-reading routes (`/clusters`, `/stats`, `/export`, `/graph/*`) answered 500 on a
  router mounted on a store without progressive hydration (OKM's `GraphStore`): 0.2.6 called
  `store.whenHydrated()` unconditionally. They now wait only when the store has it.

## [0.2.6] - 2026-12-20

### Added

- **Dolt persistence backend.** `GraphKMStore({ dolt: { url | host/port, database, readOnly?, … } })`
  persists the graph row by row in a Dolt database (`entities`, `relations`, `records`,
  `tombstones`), as the alternative to `dbPath` (LevelDB). One outermost write is one SQL
  transaction. Commits are debounced (`commitDebounceMs`, default 5 s). Coherence across
  processes works by database hash (`coherenceMs`), with a full-reload backstop every 10 min.
  `readOnly` opens reject every write.
- **Versioning on Dolt.** `commitVersion`, snapshot tags (`createSnapshotTag`,
  `listSnapshotTags`, `restoreToTag`, also behind the snapshot endpoints), `revertCommit`
  scoped to a changeset, `entityHistory` (`GET /entities/:id/history`), and `commitLog` /
  `commitDetail` with paging and optional dropping of empty housekeeping commits. Changesets
  are recorded as Dolt commits.
- **Progressive hydration.** `progressive: { classes, hotDays = 14, pageSize = 2000 }` makes
  `open()` resolve after loading everything except the old history of `classes`. The rest pages
  in newest-first in the background, and the JSON exports are merged after the last page.
  Reads the loaded part answers completely are served at once: `getEntity` of a loaded id, any
  other class, and `findByOntologyClass(cls, { since })` / `findRecentByAgent` inside the
  window. Every other read, every write, exports, reloads and restores wait.
  `hydration` (stage, cutoff, loaded, history, hotMs, completeMs), `whenHydrated()`, and the
  events `store:hydration` / `store:hydrated`.
- `findByOntologyClass(cls, { since })` filters on `createdAt`.
- `ExportLayout.bucketOf(metadata, entity?)` receives the whole entity, so a layout can file by
  class and date (e.g. month-sharded history).
- `KmCoreRouterOptions.relationFilter` for `GET /relations` (sync or async), the counterpart
  of `entityFilter`.
- Changesets: `evidenceBelow` policy rule, `GatedStore.gate`, client-named batches for
  accept-bulk, and `compact()` with statuses and `dryRun`.
- `entity:delete` events carry the removed entity.

### Changed

- Dolt schema: index `ix_class_created (ontology_class, created_at)`, added once to existing
  databases on the first writable connect (one schema commit).

### Fixed

- A Dolt revert tombstones the rows it removes; `restore` carries the payload's tombstones.
- An unknown Dolt database or denied access fails at once instead of retrying for 30 s.

## [0.2.5] - 2026-12-14

### Added

- **Withdraw a held changeset.** `CurationGate.withdraw(id, by, note?)` and
  `POST /api/v1/changesets/:id/withdraw`: the producer takes back a proposal
  still in review (e.g. a source-alignment finding a later run reports as
  resolved, or folded into a broader one). It becomes `discarded` with
  `review.by` / `review.note`; not a rejection, so a reviewer's precision is
  untouched. Only held changesets (409 otherwise). Event `changeset:withdrawn`.

## [0.2.4] - 2026-12-14

### Added

- **Outcomes on source-edit changesets.** `CurationGate.recordOutcome(id, …)`
  and `POST /api/v1/changesets/:id/outcome` record what carrying out an
  accepted `source-edit` did — per edit: the action that ran, `done` /
  `failed` / `skipped`, a `ref` (the PR, comment, issue or page version) or
  the `error`. The applier runs outside the KB (it holds the credentials);
  the review shows whether the change exists. Event `changeset:outcome`.
- **Producer settings.** `getSettings` / `setSettings` and
  `GET|PUT /api/v1/changesets/settings/:source` keep one settings document
  per changeset source next to the queue — e.g. what accepting a
  source-alignment finding does, set from the viewer's config button.
  km-core stores it as given; the producer validates it. Journaled like
  decisions, so it survives a rebuilt LevelDB.

## [0.2.3] - 2026-12-14

### Added

- **`source-edit` changesets** (source `source-alignment`): edits to a source
  outside the graph — a Confluence page, a knowledge-pack file, code — as a
  `sourceEdits` list (target, current text, proposed text, action) plus the
  `finding` they came from. They go through the same policy and review as
  graph changes; accepting one changes nothing in the graph and records the
  decision, for an applier listening for `changeset:accepted` to carry out.
- **A decision names what a near-duplicate matched.** The similarity hook may
  return `{ score, match }`; the decision then carries `similarTo` (the
  existing entity's id), so a reviewer can compare the two. A bare number
  still works.

## [0.2.2] - 2026-12-13

### Fixed

- **Writes that follow up on a held entity no longer go wrong.** A held
  entity is invisible until accepted, so `CurationGate.submit` now folds two
  kinds of submission into the held changeset (returned, status `held`)
  instead of storing them on their own:
  - one naming an entity only a held changeset adds (a relation to it, an
    attribute merge). Applied at once it failed ("names a node that does not
    exist") and was never retried, so the entity arrived edgeless on accept;
  - a held proposal of an entity a held changeset of the same source already
    proposes (same type and name, case and spacing aside). An upsert cannot
    see the held copy, so every run stacked another; now the newest content
    replaces the held one and its id is recorded in `aliases`, so later
    writes naming that id are renamed to the kept one.
  Folded submissions are listed in the new `joined` field. A write whose
  missing endpoint no held changeset supplies fails as before.

## [0.2.1] - 2026-12-13

The first published release (the v0.2.0 tag has no release: its publish run
failed on the close() race fixed here). Same content as 0.2.0 plus:

### Fixed

- `close()` waits for a debounced export already in flight.
- An export right after `reloadSources()` writes over the file it merged.
- Overlapping `exportJson` calls are queued; an explicit export drops a
  pending debounced one.

## [0.2.0] - 2026-12-13 — changesets, trust, shared ontology

First release consumed by version (GitHub release tarball) instead of a
vendored copy. Additive: every 0.1.0 call keeps working.

### Added

- **Changesets and curation** (`CurationGate`, `gatedStore`, policies,
  `/api/v1/changesets`): every write as a reviewable unit, applied / held /
  discarded by the KB's policy; a journal survives a LevelDB rebuild.
- **Undo** of applied changesets (`revert`, `revertGroup`, `revertBatch`),
  refused while a touched entity changed since.
- **Trust** (`computeTrust`, `recomputeTrust`, `pickCanonical`,
  `TRUST_FLOOR`): one derived 0–1 score per entity from authority,
  freshness, verification, confirmations and feedback; written past the gate,
  only when it moved. Freshness counts from `metadata.reviewedAt` when a
  document has one and is capped once `metadata.reviewDue` has passed.
- **Shared upper ontology** (`UPPER_CATEGORIES`,
  `OntologyRegistry.categoryOf`): seven categories every class of every KB
  maps to; `/ontology/classes?withDisplay=true` carries `category`.
- **Ontology changesets**: kind `ontology` with `ontologyOps`
  (putClass / deleteClass), applied to the gate's ontology directory with
  registry reload and undo.
- Union-merge hydrate across per-project exports, tombstones, `entityFilter`.

### Fixed

- `SnapshotManager.createSnapshot` commits only the export directory and only
  when it changed (no empty commits, nothing else from the index).
- Reads no longer rewrite the graph on close.

## [0.1.0] - 2026-05-31 — Phase 43 pre-req verification (no schema change)

Pre-req verification for **Phase 43 (OKM Cross-Repo Migration C, INT-03)**. No
source schema changes shipped — D-G4.2 confirmed in place, and OKM-side
OntologyRegistry accessor parity confirmed via grep against the existing public
surface.

### Verified

- `Entity.layer: 'evidence' | 'pattern'` is already a REQUIRED field on the
  canonical Entity (`src/types/entity.ts:27,120`). D-G4.2's "add `layer?`"
  wording was OKM-local-perspective; km-core already supports the union OKM
  uses. Outcome A per plan 43-01.
- `OntologyRegistry` exposes every accessor OKM consumers currently call:
  `isValidClass`, `getClass`, `getAllClassNames`, `getClassesForPrompt`,
  `getDefaultLayer`, `getValidRelationships`, `getLoadedDomains`. All confirmed
  at `src/ontology/registry.ts` (lines 173, 177, 181, 189, 201, 205, 211). No
  accessors added.

### Added

- `tests/unit/entity-layer-field.test.ts` — 3 round-trip tests covering
  `layer:'evidence'` and `layer:'pattern'` via `putEntity → getEntity →
  iterate → exportJson`. Locks the contract so OKM's post-cutover consumers
  (Plan 43-04+) compile + run cleanly.

### Documented (for Plan 43-04 adaptation, not a km-core change)

- OKM's local registry uses `new OntologyRegistry()` + `.load(dir)` (sync,
  two-step). km-core uses `new OntologyRegistry({ ontologyDir })` (auto-load
  in constructor) + async `reload()` for re-scan. Plan 43-04 must rewrite the
  call site at `_work/rapid-automations/integrations/operational-knowledge-management/src/index.ts:88-89`
  to use the constructor idiom. No km-core change required.

### Why

Phase 43 (OKM Cross-Repo Migration C) replaces OKM's local OntologyRegistry +
storage backend with km-core. This release verifies the cross-repo contract
without changing the public surface — Plans 43-02..43-11 pin against this
SHA via OKM's vendor tarball.
