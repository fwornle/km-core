// CORE-02 + CORE-03: GraphKMStore — repository class composing
// MultiDirectedGraph (graphology) + PersistenceManager + Exporter +
// UUIDv7 stamping + ontology validation + EventEmitter for hot-write
// notifications.
//
// SOURCES (composite per 37-PATTERNS §"src/store/GraphKMStore.ts"):
//   1. coding/integrations/mcp-server-semantic-analysis/src/storage/
//      graph-database-adapter.ts (B) — repository-class API shape, the
//      mergeAttributes hot path (lines 343-347 of analog).
//   2. _work/.../okm/src/store/graph-store.ts (C) — in-memory Graphology
//      CRUD primitives (addEntity@69, getEntity@80, deleteEntity@135,
//      addEdge@141, filterByLayer@256, export@328, import@332).
//   3. _work/.../okm/src/store/persistence.ts (C) — LevelDB hydrate/
//      fallback wiring; reused via PersistenceManager (Plan 03).
//   4. coding/src/knowledge-management/GraphKnowledgeExporter.js (B) —
//      debounce pattern; reused via Exporter (Plan 03).
//
// DELTAS applied (per 37-PATTERNS §src/store/GraphKMStore.ts DELTAS):
//
//   1. STRIP B's VKB-API fork. No use-api / api-client branches —
//      KM-Core is VKB-unaware. Only the "direct" path is preserved.
//
//   2. EVENT NAMES — emit `entity:put`, `entity:delete`,
//      `relation:added`, `relation:removed` (per D-16). NOT B's
//      legacy "entity-stored" / "relationship-stored" tokens.
//
//   3. PLAIN UUIDv7 nodeIds — NodeId is `entity.id` directly (the
//      UUIDv7 string). NOT C's "layer-colon-uuid" prefix scheme
//      (RESEARCH Open Question #2 — C's Phase 43 migration strips the
//      prefix; KM-Core never introduces it).
//
//   4. EXTEND Node's `EventEmitter` (NOT Redis pub/sub — D-16 explicit
//      in-process emitter; cross-process bridge is a consumer concern).
//
//   5. NO `setEntityProvenance` / `setProvenance` in v0.1 — Phase 39
//      adds those; v0.1 just declares the provenance types.
//
//   6. CONSTRUCTOR takes a `GraphKMStoreOptions` object (D-14) — NOT
//      B's positional `(dbPath, team)` historical accident.
//
//   7. NO `team` concept — KM-Core has no concept of teams. Domain
//      bucketing in the Exporter replaces team-based filing.
//
// Atomicity contract:
//   - `batch(ops)` validates ALL ops FIRST (D-17), then mutates the
//     in-memory graph and fires events. If any op fails validation,
//     the in-memory state is unchanged AND zero events have fired
//     (the round-trip "no event leak on rollback" test exercises this).
//
// Threat-model mitigations:
//   - T-37-04-01 (caller-supplied EntityId injection): putEntity validates
//     caller-supplied `id` via `parseEntityId` BEFORE the entity is stored
//     (skipped when `skipOntologyCheck: true` because that flag implies
//     a trusted bulk-import context — fixture replay, migration backfill).
//   - T-37-04-02 (batch mid-op corruption): validate-all-first design.
//
// Close-time contract (Plan 03 §"Behavior surprises"):
//   - `close()` must `await exporter.flush()` to drain any pending
//     debounced write. The Exporter's `flush` clears the timer and
//     awaits the in-flight `exportJson` if any. The PersistenceManager
//     then persists the final snapshot to LevelDB before closing.

import { MultiDirectedGraph } from 'graphology';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { mintEntityId } from '../ids/mint.js';
import { parseEntityId } from '../ids/parse.js';
import { PersistenceManager } from './persistence.js';
import type { PersistenceBackend, RecordStore } from './persistence.js';
import {
  DOLT_HASH_RE,
  DoltPersistence,
  type CommitDetail,
  type CommitLogEntry,
  type KnowledgeTimeline,
  type KnowledgeTimelineDetail,
  type DoltChanges,
  type DoltStoreOptions,
  type EntityHistoryEntry,
  type HistoryWindow,
  type RelationTriple,
  type SyncStats,
  type TagInfo,
} from './dolt-persistence.js';
import { Exporter } from './exporter.js';
import { type ExportLayout, TOMBSTONE_META_KEYS } from './layout.js';
import {
  TOMBSTONES_ATTR,
  pruneTombstones,
  relationKey,
  tombstonesOf,
  unionTombstones,
  type MergeStats,
  type Tombstones,
} from './merge.js';
import {
  noopOntologyValidator,
  registryBackedValidator,
  type OntologyValidator,
} from '../validation/ontology.js';
import { OntologyRegistry } from '../ontology/registry.js';
import type {
  Entity,
  Relation,
  Layer,
  SerializedGraph,
  EntityProvenance,
} from '../types/entity.js';
import type { EntityId } from '../ids/branded.js';
import type { EntityDeleteEvent } from '../events/types.js';
import type { BatchOp, FilterObject, PutEntityOpts } from './types.js';

/**
 * Constructor options for `GraphKMStore`. Object-form per D-14 (NOT
 * positional). All paths are caller-supplied; the library never
 * resolves against process.cwd implicitly.
 */
export interface GraphKMStoreOptions {
  /** LevelDB directory (created if absent). Pass exactly one of `dbPath`
   *  and `dolt`. */
  dbPath?: string;
  /** Dolt database the store persists to, row by row (dolt-persistence.ts).
   *  Pass exactly one of `dbPath` and `dolt`. The caller resolves the
   *  connection; km-core never reads environment variables. */
  dolt?: DoltStoreOptions;
  /** Per-domain JSON export directory (created if absent). */
  exportDir: string;
  /** Debounce window for the auto-exporter in ms. Default 5000 (D-22).
   *  Tests typically pass `0` to force synchronous flushes. */
  debounceMs?: number;
  /** Known domain names for per-domain bucketing. Default `['general']`.
   *  Consumers bring their own list (B passes `['coding']`, C passes
   *  `['raas','kpifw','general']`). */
  domains?: readonly string[];
  /** Pluggable ontology validator (D-19). Default is the no-op
   *  validator from `noopOntologyValidator`; Phase 38 wires a strict
   *  registry-backed validator. */
  ontologyValidator?: OntologyValidator;
  /** Directory containing upper.json + lower ontology JSON files
   *  (Phase 38, D-28). When set, GraphKMStore instantiates an
   *  OntologyRegistry internally and auto-wires it as the validator
   *  (unless `ontologyValidator` is ALSO set, which takes precedence —
   *  allows tests to inject stubs).
   *
   *  Default behavior when omitted: no registry; falls back to
   *  `ontologyValidator` or `noopOntologyValidator`. km-core does NOT
   *  default to `<cwd>/ontology/` — D-28 forbids env-var/cwd pickup
   *  buried in helper code. Consumers wire defaults at the call site
   *  (e.g. `ontologyDir: process.env.KM_ONTOLOGY_DIR ?? './ontology'`). */
  ontologyDir?: string;
  /** When true, treats malformed lower-ontology files as fatal
   *  (re-throws) instead of skip+warn. Default false (atomic-build per
   *  D-29). Forwarded to `OntologyRegistry({ strict })`. */
  ontologyStrict?: boolean;
  /** Whether `close()` writes the in-memory snapshot back to LevelDB
   *  (no effect on a Dolt store, where every write is already durable).
   *  Default `true` — every existing consumer keeps its current
   *  behavior.
   *
   *  Pass `false` when the store is opened purely to READ. `persistGraph`
   *  is a single `db.put('graph:state', JSON.stringify(graph))`, so a
   *  read-only open that closes normally still rewrites the WHOLE graph
   *  as one multi-megabyte value. A request-scoped open/read/close on a
   *  polled HTTP route therefore appends a fresh ~8 MB SST every few
   *  seconds, and LevelDB cannot compact a single hot key fast enough to
   *  keep up: the coding project's experiment store reached 4,821 files /
   *  4.6 GB backing a graph that exports to 8.3 MB, at which point
   *  `open()` alone exceeded the container's 4 GiB cgroup limit and the
   *  kernel OOM-killed the server on every poll (175 kills). Reads must
   *  not write. */
  persistOnClose?: boolean;
  /** Where the graph is persisted as JSON, and which files hydrate merges
   *  (layout.ts). Default: one file per `domains` entry in `exportDir`.
   *  `exportDir` is still created and still holds nothing else. */
  layout?: ExportLayout;
  /** How long a deletion is remembered (and carried in the exports) so a
   *  copy that still has the entity cannot bring it back. Default 90 days. */
  tombstoneTtlDays?: number;
  /**
   * Progressive hydration (Dolt only; ignored on LevelDB). `open()` loads
   * everything EXCEPT the entities of `classes` created more than `hotDays`
   * ago, and resolves — the store answers at once. The rest streams in
   * newest-first in pages of `pageSize`, yielding the event loop between
   * pages; the JSON exports are merged after the last page.
   *
   * While that runs (`hydration.stage === 'warm'`):
   *   - a read the hot part can answer completely is served at once:
   *     `getEntity` of a loaded id, `findByOntologyClass` /
   *     `countByOntologyClass` / `lastModifiedByClass` of any other class,
   *     and `findByOntologyClass(cls, { since })` / `findRecentByAgent` with
   *     a bound inside the hot window;
   *   - every other read, every write, `exportJson`, `reloadSources` and
   *     `restore` wait for the hydration to finish (`whenHydrated()`), so
   *     no answer, write or export is ever computed from a partial graph;
   *   - coherence checks are suspended (the hydration itself reads Dolt).
   *
   * Meant for append-mostly history (observations, digests) that is large
   * and rarely read past its newest weeks.
   */
  progressive?: {
    classes: readonly string[];
    /** Default 14. */
    hotDays?: number;
    /** Default 2000. */
    pageSize?: number;
  };
}

/** Where a store's hydration stands (`GraphKMStore.hydration`). */
export interface HydrationStatus {
  /** `hot`: before `open()` resolved · `warm`: history still loading in the
   *  background · `complete`: the whole graph is loaded · `failed`: the
   *  background load failed and so did the fallback full load. */
  stage: 'hot' | 'warm' | 'complete' | 'failed';
  /** The hot window's lower bound (ISO), null without progressive hydration. */
  cutoff: string | null;
  /** History entities loaded so far, of `history`. */
  loaded: number;
  history: number;
  /** ms from `open()` to the hot part being served, and to completion. */
  hotMs: number | null;
  completeMs: number | null;
  error?: string;
}

/** Thrown by every mutation of a store opened read-only. */
export class StoreReadOnlyError extends Error {
  constructor(op: string) {
    super(`GraphKMStore: ${op} refused — the store is opened read-only`);
    this.name = 'StoreReadOnlyError';
  }
}

/** What one outermost write touched (decision D-10c). The Dolt rows of
 *  every touched key are rewritten from the graph's state after the write. */
interface WriteJournal {
  entities: Set<string>;
  relations: Map<string, RelationTriple>;
  tombstones: Map<string, { kind: 'entity' | 'relation'; key: string }>;
}

/** Result of `commitVersion`. */
export interface VersionCommit {
  committed: boolean;
  /** HEAD after the commit. */
  commit?: string;
  /** Set when the store is not versioned (LevelDB). */
  reason?: 'not-versioned';
}

/** Result of `restoreToTag`. */
export interface TagRestore {
  restored: boolean;
  commit?: string;
  reason?: 'not-versioned';
}

/** What a revert may touch: the changeset's own entities and relations. */
export interface RevertScope {
  entities: Iterable<string>;
  relations: Iterable<RelationTriple>;
}

/** Result of `revertCommit`. */
export interface CommitRevert {
  status: 'reverted' | 'outside-scope' | 'conflict' | 'not-versioned';
  /** The revert commit (status `reverted`). */
  commit?: string;
  reason?: string;
}

/** Emitted as `store:reloaded` when the graph is reloaded from Dolt. */
export interface DoltReloadEvent {
  reason: 'coherence' | 'restore' | 'revert';
  nodes: number;
  edges: number;
}

/** What `reloadSources()` changed in the live graph. */
export interface ReloadStats extends MergeStats {
  added: number;
  removed: number;
}

/**
 * GraphKMStore — composition class wrapping Graphology in-memory graph
 * with LevelDB persistence and per-domain JSON export, exposing the
 * D-14 repository API (`putEntity`, `getEntity`, `deleteEntity`,
 * `findByOntologyClass`, `countByOntologyClass`, `lastModifiedByClass`,
 * `findByLegacyId`, `findByContentHash`, `findRecentByAgent`,
 * `addRelation`, `findRelations`, `batch`, `iterate`, `exportJson`,
 * `mergeAttributes`, `restore`, `open`, `close`).
 *
 * Emits typed events (D-16) on mutation: `entity:put`, `entity:delete`,
 * `relation:added`, `relation:removed`. Consumers can wire these to a
 * cross-process bridge (e.g. coding's Redis pub/sub) as needed.
 */
export class GraphKMStore extends EventEmitter {
  private graph: MultiDirectedGraph<Entity, Relation>;
  private persistence: PersistenceBackend;
  /** The Dolt backend, or null on LevelDB. */
  private readonly dolt: DoltPersistence | null;
  private readonly journal = new AsyncLocalStorage<WriteJournal>();
  // Versioning (Dolt): writes outside a changeset are committed in debounced
  // batches (D-11).
  private readonly commitDebounceMs: number;
  private commitTimer: NodeJS.Timeout | null = null;
  private pendingWrites = 0;
  private readonly inFlight = new Set<Promise<unknown>>();
  // Coherence (D-13): Dolt is the shared truth, this graph a cache.
  private readonly coherenceMs: number;
  private lastSeenHash: string | null = null;
  private lastCheckAt = 0;
  private lastFullReloadAt = 0;
  private stale = false;
  private freshening: Promise<void> | null = null;
  /** Full reloads from Dolt so far (coherence, restore, revert, backstop). */
  reloadCount = 0;
  private exporter: Exporter;
  private validator: OntologyValidator;
  private readonly registry: OntologyRegistry | undefined;
  private readonly persistOnClose: boolean;
  private readonly tombstoneTtlMs: number;
  private initialized = false;
  private readonly progressive: { classes: readonly string[]; hotDays: number; pageSize: number } | null;
  private hydrationStatus: HydrationStatus = {
    stage: 'hot', cutoff: null, loaded: 0, history: 0, hotMs: null, completeMs: null,
  };
  /** The background half of a progressive hydration while it runs. */
  private hydrating: Promise<void> | null = null;
  /** Relations read in the hot part whose endpoint is still to come. */
  private deferredEdges: SerializedGraph['edges'] = [];
  private closing = false;

  constructor(opts: GraphKMStoreOptions) {
    super();
    this.persistOnClose = opts.persistOnClose ?? true;
    this.progressive = opts.progressive && opts.dolt && opts.progressive.classes.length > 0
      ? {
          classes: [...opts.progressive.classes],
          hotDays: opts.progressive.hotDays ?? 14,
          pageSize: opts.progressive.pageSize ?? 2000,
        }
      : null;
    this.tombstoneTtlMs = (opts.tombstoneTtlDays ?? 90) * 86_400_000;
    this.graph = new MultiDirectedGraph<Entity, Relation>();
    const hasDb = typeof opts.dbPath === 'string' && opts.dbPath !== '';
    if (hasDb === (opts.dolt !== undefined && opts.dolt !== null)) {
      throw new Error('GraphKMStore: pass exactly one of dbPath (LevelDB) or dolt (Dolt)');
    }
    this.commitDebounceMs = opts.dolt?.commitDebounceMs ?? 5000;
    this.coherenceMs = opts.dolt?.coherenceMs ?? 1000;
    if (opts.dolt) {
      this.dolt = new DoltPersistence(opts.dolt, opts.exportDir, {
        domains: opts.domains,
        layout: opts.layout,
      });
      this.persistence = this.dolt;
    } else {
      this.dolt = null;
      this.persistence = new PersistenceManager(opts.dbPath!, opts.exportDir, {
        domains: opts.domains,
        layout: opts.layout,
      });
    }
    this.exporter = new Exporter({
      exportDir: opts.exportDir,
      domains: opts.domains,
      layout: opts.layout,
      debounceMs: opts.debounceMs,
    });

    // A learning checkout's file changed under us (git pull): merge it in
    // before anything overwrites it. Only meaningful with a shared layout;
    // the default domain layout's files are ours alone.
    if (opts.layout) {
      this.exporter.onExternalChange = (files) => {
        process.stderr.write(`[km-core/store] ${files.length} export file(s) changed on disk; merging before the next write\n`);
        this.reloadSources().catch((err: unknown) => {
          process.stderr.write(`[km-core/store] reload after external change failed: ${err instanceof Error ? err.message : String(err)}\n`);
        });
      };
    }

    // Phase 38: Ontology registry (D-28 — constructor-injected, no env pickup).
    // Build the registry FIRST so the auto-wired validator below can reference it.
    if (opts.ontologyDir !== undefined) {
      this.registry = new OntologyRegistry({
        ontologyDir: opts.ontologyDir,
        strict: opts.ontologyStrict ?? false,
      });
    } else {
      this.registry = undefined;
    }

    // Validator resolution order (most-specific wins):
    //   1. Explicit opts.ontologyValidator (test stubs, custom validators)
    //   2. Auto-wired registry-backed validator (when ontologyDir is set)
    //   3. noopOntologyValidator (legacy / unconfigured default — Phase 37)
    this.validator =
      opts.ontologyValidator
      ?? (this.registry ? registryBackedValidator(this.registry) : noopOntologyValidator);
  }

  /**
   * Read-only access to the OntologyRegistry instance. Returns undefined when
   * `ontologyDir` was not supplied at construction time (legacy / unconfigured
   * stores keep the Phase 37 noop-validator default).
   *
   * Use cases (Phase 39+):
   *   - await store.ontology?.reload() — pick up new ontology files (D-29)
   *   - store.ontology?.getAllClassNames() — enumerate valid classes for UI
   *   - store.ontology?.parentChainOf(class) — extension provenance traversal
   *   - store.ontology?.domains — set of loaded ontology domain names
   *
   * The validator field itself stays private; the registry is the consumer-
   * facing API. The validator is internal plumbing.
   */
  get ontology(): OntologyRegistry | undefined {
    return this.registry;
  }

  /**
   * Keyed records stored in this store's LevelDB next to the graph
   * (changesets use it). Each write is durable immediately.
   */
  get records(): RecordStore {
    if (!this.dolt) return this.persistence;
    // On Dolt a record write is row-level SQL like any other write: it counts
    // toward the next debounced commit (D-11), so the changeset record a gate
    // saves after a changeset's commit lands in the following one.
    if (!this.recordView) {
      const p = this.persistence;
      this.recordView = {
        putRecord: async (prefix, id, value) => { await p.putRecord(prefix, id, value); await this.noteWrite(); },
        getRecord: (prefix, id) => p.getRecord(prefix, id),
        deleteRecord: async (prefix, id) => { await p.deleteRecord(prefix, id); await this.noteWrite(); },
        listRecords: (prefix) => p.listRecords(prefix),
      };
    }
    return this.recordView;
  }
  private recordView: RecordStore | null = null;

  /** Which durable store backs this graph. */
  get backend(): 'leveldb' | 'dolt' {
    return this.dolt ? 'dolt' : 'leveldb';
  }

  /** True when every mutation throws `StoreReadOnlyError` (a Dolt store
   *  opened with `readOnly`). */
  get readOnly(): boolean {
    return this.dolt?.readOnly === true;
  }

  private assertWritable(op: string): void {
    if (this.readOnly) throw new StoreReadOnlyError(op);
  }

  // ------------------------------------------------------------------
  // Write-through (Dolt). One OUTERMOST write call = one SQL transaction
  // (D-10c): mutations record what they touch in the active journal; a
  // nested call (batch → putEntity, supersession → batch/addRelation) joins
  // the outer journal. AsyncLocalStorage, not a depth counter, so two
  // concurrent independent calls stay two transactions. With LevelDB every
  // helper here is a no-op.
  // ------------------------------------------------------------------

  private async writeScope<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.dolt || this.journal.getStore()) return fn();
    const dolt = this.dolt;
    await this.awaitHydration();
    await this.ensureFresh();
    const j: WriteJournal = { entities: new Set(), relations: new Map(), tombstones: new Map() };
    const run = (async () => {
      try {
        const out = await this.journal.run(j, fn);
        const changes = this.changesFor(j);
        if (changes) {
          const h = await dolt.applyChanges(changes);
          this.adoptHash(h.before, h.after);
          await this.noteWrite();
        }
        return out;
      } catch (err) {
        // Memory may hold half a write that never reached Dolt: reload it.
        // A call that failed before touching anything (a validation throw)
        // changed nothing, so it needs no reload.
        if (j.entities.size + j.relations.size + j.tombstones.size === 0) throw err;
        await this.reloadFromDolt().catch((e: unknown) => {
          process.stderr.write(`[km-core/store] reload after a failed write failed: ${e instanceof Error ? e.message : String(e)}\n`);
        });
        throw err;
      }
    })();
    this.inFlight.add(run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(run);
    }
  }

  /** D-13: own writes move the hash without making the cache stale. */
  private adoptHash(before: string, after: string): void {
    if (this.lastSeenHash === null || before === this.lastSeenHash) this.lastSeenHash = after;
    else this.stale = true;
  }

  /** Count a write toward the next debounced commit (D-11). */
  private async noteWrite(): Promise<void> {
    if (!this.dolt || this.dolt.readOnly) return;
    this.pendingWrites++;
    if (this.commitDebounceMs <= 0) {
      await this.commitPending();
      return;
    }
    if (this.commitTimer) return;
    this.commitTimer = setTimeout(() => {
      this.commitTimer = null;
      this.commitPending().catch((err: unknown) => {
        process.stderr.write(`[km-core/store] debounced commit failed: ${err instanceof Error ? err.message : String(err)}\n`);
      });
    }, this.commitDebounceMs);
    this.commitTimer.unref();
  }

  private cancelCommitTimer(): void {
    if (this.commitTimer) clearTimeout(this.commitTimer);
    this.commitTimer = null;
  }

  /** Commit the writes counted since the last commit, if any. */
  private async commitPending(): Promise<void> {
    if (!this.dolt || this.dolt.readOnly || this.pendingWrites === 0) return;
    this.cancelCommitTimer();
    const n = this.pendingWrites;
    this.pendingWrites = 0;
    const r = await this.dolt.commit(`km-core: ${n} write(s)`);
    this.adoptHash(r.before, r.after);
  }

  /** Wait until no outermost write is in flight. */
  private async settle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  // ------------------------------------------------------------------
  // Coherence (D-13). Dolt is the shared source of truth and this graph is
  // a cache: before reads and outermost writes, at most every coherenceMs,
  // compare the database hash with the last one seen and reload on a
  // difference; a full reload also runs as a 10 min backstop.
  //
  // The backstop was 60 s. A reload reads and re-imports the WHOLE graph, so
  // its cost grows with the history kept in the store, and the hash check
  // above already catches every change but one: a foreign write landing
  // inside one of our own transactions (adoptHash takes the combined hash
  // as ours). That case is rare enough for a 10 min net.
  // ------------------------------------------------------------------

  private static readonly BACKSTOP_MS = 600_000;

  private ensureFresh(force = false): Promise<void> {
    const dolt = this.dolt;
    if (!dolt || !this.initialized || this.journal.getStore()) return Promise.resolve();
    // The background hydration reads Dolt itself and re-checks the hash when
    // it is done; a reload now would drop the history loaded so far.
    if (this.hydrating) return Promise.resolve();
    const now = Date.now();
    const backstop = now - this.lastFullReloadAt >= GraphKMStore.BACKSTOP_MS;
    if (!force && !this.stale && !backstop && now - this.lastCheckAt < this.coherenceMs) return Promise.resolve();
    if (this.freshening) return this.freshening;
    this.freshening = (async () => {
      try {
        this.lastCheckAt = Date.now();
        const h = await dolt.dbHash();
        const changed = this.stale || h !== this.lastSeenHash;
        if (!changed && !backstop) return;
        if (this.inFlight.size > 0) {
          // Never reload under an in-flight write: try again on the next read.
          if (changed) this.stale = true;
          return;
        }
        await this.reloadFromDolt();
        if (changed) {
          this.emit('store:reloaded', { reason: 'coherence', nodes: this.graph.order, edges: this.graph.size } satisfies DoltReloadEvent);
          if (!dolt.readOnly) this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
        }
      } finally {
        this.freshening = null;
      }
    })();
    return this.freshening;
  }

  /** Check Dolt for other writers' changes now (ignores `coherenceMs`). */
  async refresh(): Promise<void> {
    await this.ensureFresh(true);
  }

  private touchEntity(id: string): void {
    this.journal.getStore()?.entities.add(String(id));
  }

  private touchRelation(from: string, type: string, to: string): void {
    const j = this.journal.getStore();
    if (j) j.relations.set(relationKey(String(from), String(type), String(to)), { from: String(from), type: String(type), to: String(to) });
  }

  private touchTombstone(kind: 'entities' | 'relations', key: string): void {
    const j = this.journal.getStore();
    if (!j) return;
    const k = kind === 'entities' ? 'entity' : 'relation';
    j.tombstones.set(`${k}\u0000${key}`, { kind: k, key });
  }

  /** The live attributes of relation `t`, or undefined when absent. */
  private relationAt(t: RelationTriple): Relation | undefined {
    if (!this.graph.hasNode(t.from) || !this.graph.hasNode(t.to)) return undefined;
    const k = this.graph.edges(t.from, t.to).find((e) => String((this.graph.getEdgeAttributes(e) as Relation).type) === t.type);
    return k === undefined ? undefined : (this.graph.getEdgeAttributes(k) as Relation);
  }

  /** The rows a journal touched, read from the CURRENT graph: present →
   *  upsert, absent → delete. Null when nothing was touched. */
  private changesFor(j: WriteJournal): DoltChanges | null {
    if (j.entities.size + j.relations.size + j.tombstones.size === 0) return null;
    const c: Required<DoltChanges> = {
      upsertEntities: [], deleteEntities: [], upsertRelations: [], deleteRelations: [],
      upsertTombstones: [], deleteTombstones: [],
    };
    for (const id of j.entities) {
      if (this.graph.hasNode(id)) c.upsertEntities.push({ key: id, attributes: this.graph.getNodeAttributes(id) as Entity });
      else c.deleteEntities.push(id);
    }
    for (const t of j.relations.values()) {
      const attrs = this.relationAt(t);
      if (attrs) c.upsertRelations.push({ ...t, attributes: attrs });
      else c.deleteRelations.push(t);
    }
    const stones = this.tombstones();
    for (const { kind, key } of j.tombstones.values()) {
      const tomb = (kind === 'entity' ? stones.entities : stones.relations)[key];
      if (tomb) c.upsertTombstones.push({ kind, key, tombstone: tomb });
      else c.deleteTombstones.push({ kind, key });
    }
    return c;
  }

  /** Replace the in-memory graph with what Dolt holds. The hash is read
   *  first, so a write landing during the read shows as a change next time. */
  private async reloadFromDolt(): Promise<void> {
    if (!this.dolt) return;
    const h = await this.dolt.dbHash();
    const g = await this.dolt.readGraph();
    this.graph.clear();
    this.graph.replaceAttributes({});
    this.tolerantImport(g);
    this.setTombstones(tombstonesOf(g));
    this.lastSeenHash = h;
    this.stale = false;
    this.lastCheckAt = this.lastFullReloadAt = Date.now();
    this.reloadCount++;
  }

  /** After a bulk `syncGraph`: count the write and adopt the new hash. */
  private async afterSync(stats: SyncStats): Promise<void> {
    if (!this.dolt) return;
    const n = stats.entitiesWritten + stats.entitiesDeleted + stats.relationsWritten +
      stats.relationsDeleted + stats.tombstonesWritten + stats.tombstonesDeleted;
    this.lastSeenHash = await this.dolt.dbHash();
    this.stale = false;
    if (n > 0) await this.noteWrite();
  }

  // ------------------------------------------------------------------
  // Versioning (Dolt). On LevelDB every method answers "not versioned"
  // (null, [] or reason 'not-versioned') and never throws.
  // ------------------------------------------------------------------

  /** True on Dolt: commits, tags, revert and history are available. */
  get versioned(): boolean {
    return this.dolt !== null;
  }

  /**
   * Commit all working changes now, authored `<name> <<name>@km-core>`
   * (name sanitised to `[A-Za-z0-9._-]`). Waits for in-flight writes and
   * cancels the debounce timer. Nothing to commit → `{ committed: false }`.
   */
  async commitVersion(message: string, author = 'km-core'): Promise<VersionCommit> {
    if (!this.dolt) return { committed: false, reason: 'not-versioned' };
    this.assertWritable('commitVersion');
    await this.settle();
    this.cancelCommitTimer();
    const name = author.replace(/[^A-Za-z0-9._-]/g, '_') || 'km-core';
    const r = await this.dolt.commit(message, `${name} <${name}@km-core>`);
    this.pendingWrites = 0;
    this.adoptHash(r.before, r.after);
    return r.committed ? { committed: true, commit: r.hash } : { committed: false };
  }

  /** Tag HEAD (allowed on a read-only store). Null when not versioned. */
  async createSnapshotTag(name: string, message?: string): Promise<TagInfo | null> {
    if (!this.dolt) return null;
    return this.dolt.createTag(name, message ?? name);
  }

  /** Tags starting with `prefix`, newest first. Empty when not versioned. */
  async listSnapshotTags(prefix = 'snapshot/'): Promise<TagInfo[]> {
    if (!this.dolt) return [];
    return this.dolt.listTags(prefix);
  }

  /**
   * Move this store (and the database) back to tag `name` on the running
   * server: pending writes are committed first, records written since the
   * tag survive (resetHard), the graph is reloaded in place, `store:reloaded`
   * is emitted and a JSON export is scheduled.
   */
  async restoreToTag(name: string): Promise<TagRestore> {
    if (!this.dolt) return { restored: false, reason: 'not-versioned' };
    this.assertWritable('restoreToTag');
    await this.awaitHydration();
    await this.settle();
    await this.commitPending();
    const r = await this.dolt.resetHard(name);
    await this.reloadFromDolt();
    this.emit('store:reloaded', { reason: 'restore', nodes: this.graph.order, edges: this.graph.size } satisfies DoltReloadEvent);
    this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
    return { restored: true, commit: r.commit };
  }

  /**
   * `DOLT_REVERT` one commit, if it touched nothing outside `scope`.
   *
   * Dolt's working set is shared by every writer on the branch, so one
   * commit can carry another writer's rows. A commit that touched any entity
   * or relation outside `scope`, or any record row, is refused with
   * `outside-scope` and nothing changes. A revert that fails is `conflict`.
   */
  async revertCommit(hash: string, scope: RevertScope, author = 'km-core'): Promise<CommitRevert> {
    if (!this.dolt) return { status: 'not-versioned' };
    if (typeof hash !== 'string' || !DOLT_HASH_RE.test(hash)) {
      throw new Error(`revertCommit: invalid commit hash ${JSON.stringify(hash)}`);
    }
    this.assertWritable('revertCommit');
    await this.awaitHydration();
    await this.settle();
    await this.commitPending();
    let touched;
    try {
      touched = await this.dolt.commitTouches(hash);
    } catch (err) {
      return { status: 'conflict', reason: err instanceof Error ? err.message : String(err) };
    }
    const ents = new Set([...scope.entities].map(String));
    const rels = new Set([...scope.relations].map((r) => relationKey(String(r.from), String(r.type), String(r.to))));
    const outside: string[] = [];
    for (const id of touched.entities) if (!ents.has(id)) outside.push(`entity ${id}`);
    for (const r of touched.relations) {
      const k = relationKey(r.from, r.type, r.to);
      if (!rels.has(k)) outside.push(`relation ${r.from} -${r.type}-> ${r.to}`);
    }
    for (const t of touched.tombstones) {
      if (t.kind === 'entity' ? !ents.has(t.key) : !rels.has(t.key)) outside.push(`tombstone ${t.kind} ${t.key.replace(/\u0000/g, '|')}`);
    }
    if (touched.records > 0) outside.push(`${touched.records} record row(s)`);
    if (outside.length > 0) {
      return { status: 'outside-scope', reason: `commit ${hash} also touched ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ` and ${outside.length - 5} more` : ''}` };
    }
    const name = author.replace(/[^A-Za-z0-9._-]/g, '_') || 'km-core';
    // What exists now, with the tombstone metadata it would get: a row the
    // revert removes needs a tombstone, or an older JSON export (a
    // teammate's, or our own not yet rewritten) brings it back on merge.
    const had = {
      entities: touched.entities.filter((id) => this.graph.hasNode(id)).map((id) => ({ id, meta: this.tombstoneMeta(id) })),
      relations: touched.relations.filter((r) => this.relationAt(r) !== undefined).map((r) => ({ r, meta: this.tombstoneMeta(r.from) })),
    };
    let commit: string;
    try {
      commit = await this.dolt.revert(hash, `${name} <${name}@km-core>`);
    } catch (err) {
      await this.reloadFromDolt().catch(() => undefined);
      return { status: 'conflict', reason: err instanceof Error ? err.message : String(err) };
    }
    await this.reloadFromDolt();
    commit = (await this.tombstoneReverted(had, `${name} <${name}@km-core>`)) ?? commit;
    this.emit('store:reloaded', { reason: 'revert', nodes: this.graph.order, edges: this.graph.size } satisfies DoltReloadEvent);
    if (!this.dolt.readOnly) this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
    return { status: 'reverted', commit };
  }

  /**
   * After a `DOLT_REVERT`: tombstone every row in `had` that the revert
   * removed and amend the tombstones into the revert commit. Returns the
   * amended commit, or null when the revert removed nothing. A row the
   * revert brought back needs nothing: the commit that deleted it also wrote
   * its tombstone, and the revert took that tombstone out again.
   */
  private async tombstoneReverted(
    had: { entities: Array<{ id: string; meta: Record<string, unknown> }>; relations: Array<{ r: RelationTriple; meta: Record<string, unknown> }> },
    author: string,
  ): Promise<string | null> {
    if (!this.dolt) return null;
    const at = new Date().toISOString();
    const stones = this.tombstones();
    const upsertTombstones: NonNullable<DoltChanges['upsertTombstones']> = [];
    for (const { id, meta } of had.entities) {
      if (this.graph.hasNode(id)) continue;
      stones.entities[id] = { at, meta };
      upsertTombstones.push({ kind: 'entity', key: id, tombstone: stones.entities[id] });
    }
    for (const { r, meta } of had.relations) {
      if (this.relationAt(r) !== undefined) continue;
      const key = relationKey(r.from, r.type, r.to);
      stones.relations[key] = { at, meta };
      upsertTombstones.push({ kind: 'relation', key, tombstone: stones.relations[key] });
    }
    if (upsertTombstones.length === 0) return null;
    this.setTombstones(stones);
    const h = await this.dolt.applyChanges({ upsertTombstones });
    this.adoptHash(h.before, h.after);
    const c = await this.dolt.commit(null, author, { amend: true });
    this.adoptHash(c.before, c.after);
    return c.hash ?? null;
  }

  /** Every commit that changed entity `id`, oldest first. Null when not versioned. */
  async entityHistory(id: string): Promise<EntityHistoryEntry[] | null> {
    if (!this.dolt) return null;
    return this.dolt.entityHistory(id);
  }

  /** Recent commits with per-commit entity diff counts, newest first.
   *  `from`/`to` bound the commit date (inclusive, ISO-8601). Null when not
   *  versioned. */
  async commitLog(from?: string, to?: string, limit?: number, includeEmpty = true, offset = 0): Promise<CommitLogEntry[] | null> {
    if (!this.dolt) return null;
    return this.dolt.commitLog(from, to, limit ?? 100, includeEmpty, offset);
  }

  /** One commit's full diff (entity rows sanitized). Null when not versioned;
   *  throws when the commit is not in the log. */
  async commitDetail(hash: string): Promise<CommitDetail | null> {
    if (!this.dolt) return null;
    return this.dolt.commitDetail(hash);
  }

  /** Observations, digests and insights at their own dates, with their
   *  source links. Null when not versioned. */
  async knowledgeTimeline(
    opts: { from?: string; to?: string; kinds?: string[]; limit?: number } = {},
  ): Promise<KnowledgeTimeline | null> {
    if (!this.dolt) return null;
    return this.dolt.knowledgeTimeline(opts);
  }

  /** One knowledge-timeline entity in full (sanitized). Null when not
   *  versioned or not a timeline entity. */
  async knowledgeTimelineDetail(id: string): Promise<KnowledgeTimelineDetail | null> {
    if (!this.dolt) return null;
    return this.dolt.knowledgeTimelineDetail(id);
  }

  /** A copy of the live graph (the migration verifies against it). */
  async toSerialized(): Promise<SerializedGraph> {
    await this.readable(false);
    return structuredClone(this.graph.export() as SerializedGraph);
  }

  /**
   * Hydrate the in-memory graph from durable storage. LevelDB FIRST
   * (cache hot-path), fall back to per-domain JSON exports if LevelDB
   * has nothing (LEVEL_NOT_FOUND). Idempotent — safe to call more than
   * once; only the first call performs the import.
   */
  async open(): Promise<void> {
    if (this.initialized) return;
    if (this.progressive && this.dolt) return this.openProgressive(this.dolt, this.progressive);
    const t0 = Date.now();
    const hydrated = await this.persistence.hydrate();
    if (hydrated !== null) {
      // Tolerant import: Graphology's native import() throws on the
      // first bad edge (missing source/target node). We replay nodes
      // then edges with graceful skipping (matches OKM's
      // graph-store.ts:336-365 pattern).
      this.tolerantImport(hydrated);
      // Dolt holds what hydrate imported; drop the expired tombstones there too.
      await this.dropExpiredTombstones(hydrated);
    }
    if (this.dolt) {
      this.lastSeenHash = await this.dolt.dbHash();
      this.lastCheckAt = this.lastFullReloadAt = Date.now();
    }
    this.exporter.setDangling(this.persistence.lastReport?.dangling ?? new Map());
    if (this.persistence.lastReport?.read) this.exporter.noteRead(this.persistence.lastReport.read);
    this.initialized = true;
    const ms = Date.now() - t0;
    this.hydrationStatus = { stage: 'complete', cutoff: null, loaded: 0, history: 0, hotMs: ms, completeMs: ms };
  }

  /** Where the hydration stands (see `GraphKMStoreOptions.progressive`). */
  get hydration(): HydrationStatus {
    return { ...this.hydrationStatus };
  }

  /**
   * Resolves once the whole graph is loaded — at once without progressive
   * hydration. Rejects when the background load failed (`hydration.stage
   * === 'failed'`).
   */
  async whenHydrated(): Promise<void> {
    await this.awaitHydration();
  }

  private async awaitHydration(): Promise<void> {
    if (this.hydrating) await this.hydrating;
    if (this.hydrationStatus.stage === 'failed') {
      throw new Error(`km-core/store: hydration failed: ${this.hydrationStatus.error ?? 'unknown error'}`);
    }
  }

  /**
   * Gate for reads: `hot` = the loaded part answers this read completely, so
   * it need not wait for the background hydration.
   */
  private async readable(hot: boolean): Promise<void> {
    if (!hot || this.hydrationStatus.stage === 'failed') await this.awaitHydration();
    await this.ensureFresh();
  }

  /** True when entities of `cls` may still be loading in the background. */
  private isDeferredClass(cls: string): boolean {
    return this.hydrating !== null && this.progressive !== null && this.progressive.classes.includes(cls);
  }

  /** True when a read bounded below by `sinceISO` is inside the hot window. */
  private insideHotWindow(sinceISO: string | undefined): boolean {
    const cutoff = this.hydrationStatus.cutoff;
    return typeof sinceISO === 'string' && cutoff !== null && sinceISO >= cutoff;
  }

  /**
   * Stage 1 of a progressive hydration: everything but the old history,
   * then start stage 2 in the background and return.
   */
  private async openProgressive(
    dolt: DoltPersistence,
    p: { classes: readonly string[]; hotDays: number; pageSize: number },
  ): Promise<void> {
    const t0 = Date.now();
    const window: HistoryWindow = {
      classes: p.classes,
      before: new Date(t0 - p.hotDays * 86_400_000).toISOString(),
    };
    const startHash = await dolt.dbHash();
    const [hot, history] = await Promise.all([dolt.readGraph(window), dolt.countHistory(window)]);
    this.importHot(hot);
    this.setTombstones(tombstonesOf(hot));
    this.lastSeenHash = startHash;
    this.lastCheckAt = this.lastFullReloadAt = Date.now();
    this.initialized = true;
    this.hydrationStatus = {
      stage: 'warm', cutoff: window.before, loaded: 0, history, hotMs: Date.now() - t0, completeMs: null,
    };
    process.stderr.write(
      `[km-core/store] hydrate (progressive): ${this.graph.order} nodes served after ${this.hydrationStatus.hotMs} ms; ` +
        `${history} ${p.classes.join('/')} entities older than ${window.before} loading in the background\n`,
    );
    this.hydrating = this.completeHydration(dolt, window, p.pageSize, startHash, t0)
      .catch((err: unknown) => this.hydrationFallback(err, t0))
      .finally(() => {
        this.hydrating = null;
      });
    this.hydrating.catch(() => undefined);
  }

  /** Nodes, then the edges whose endpoints are both here; the rest wait. */
  private importHot(data: SerializedGraph): void {
    for (const node of data.nodes) {
      if (!this.graph.hasNode(node.key)) this.graph.addNode(node.key, node.attributes);
    }
    this.deferredEdges = [];
    for (const edge of data.edges) {
      if (!this.graph.hasNode(edge.source) || !this.graph.hasNode(edge.target)) {
        this.deferredEdges.push(edge);
        continue;
      }
      try {
        this.graph.addDirectedEdgeWithKey(edge.key, edge.source, edge.target, edge.attributes);
      } catch {
        // duplicate edge — skip
      }
    }
  }

  /** Add the held edges whose endpoints have arrived. */
  private attachDeferredEdges(): void {
    const still: SerializedGraph['edges'] = [];
    for (const edge of this.deferredEdges) {
      if (!this.graph.hasNode(edge.source) || !this.graph.hasNode(edge.target)) {
        still.push(edge);
        continue;
      }
      try {
        this.graph.addDirectedEdgeWithKey(edge.key, edge.source, edge.target, edge.attributes);
      } catch {
        // duplicate edge — skip
      }
    }
    this.deferredEdges = still;
  }

  /**
   * Stage 2: page the old history in, newest first, yielding between pages;
   * then merge the JSON exports over the complete graph (what a plain
   * hydrate does up front) and re-check the database hash.
   */
  private async completeHydration(
    dolt: DoltPersistence,
    window: HistoryWindow,
    pageSize: number,
    startHash: string,
    t0: number,
  ): Promise<void> {
    let after: { createdAt: string; id: string } | null = null;
    for (;;) {
      if (this.closing) return;
      const page = await dolt.readEntityPage(window, after, pageSize);
      // Synchronous from here to the yield: a reader sees whole pages only.
      for (const node of page) {
        if (!this.graph.hasNode(node.key)) this.graph.addNode(node.key, node.attributes);
      }
      this.attachDeferredEdges();
      this.hydrationStatus.loaded += page.length;
      this.emit('store:hydration', this.hydration);
      if (page.length < pageSize) break;
      const last = page[page.length - 1]!;
      after = { createdAt: String(last.attributes.createdAt), id: last.key };
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (this.closing) return;
    // Dolt's foreign keys keep every relation's endpoints in `entities`, so
    // an edge still waiting now points at something deleted meanwhile.
    this.deferredEdges = [];

    const beforeMerge = await dolt.dbHash();
    const live = this.graph.export() as SerializedGraph;
    const merged = await dolt.hydrateOver(live);
    if (merged !== null && !sameGraph(live, merged)) {
      // Synchronous swap: no reader observes the graph half-rebuilt.
      this.graph.clear();
      this.graph.replaceAttributes({});
      this.tolerantImport(merged);
    }
    await this.dropExpiredTombstones(merged ?? live);
    this.exporter.setDangling(dolt.lastReport?.dangling ?? new Map());
    if (dolt.lastReport?.read) this.exporter.noteRead(dolt.lastReport.read);
    this.lastSeenHash = await dolt.dbHash();
    // Another writer moved the database while the pages were read: the next
    // read reloads the whole graph.
    if (beforeMerge !== startHash) this.stale = true;
    this.lastCheckAt = this.lastFullReloadAt = Date.now();
    this.hydrationStatus = { ...this.hydrationStatus, stage: 'complete', completeMs: Date.now() - t0 };
    process.stderr.write(
      `[km-core/store] hydrate (progressive): complete — ${this.graph.order} nodes, ${this.graph.size} edges ` +
        `after ${this.hydrationStatus.completeMs} ms\n`,
    );
    this.emit('store:hydrated', this.hydration);
  }

  /** The background load failed: load the whole graph the plain way. */
  private async hydrationFallback(err: unknown, t0: number): Promise<void> {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[km-core/store] progressive hydration failed (${msg}); loading the whole graph\n`);
    try {
      const full = await this.persistence.hydrate();
      this.graph.clear();
      this.graph.replaceAttributes({});
      if (full !== null) {
        this.tolerantImport(full);
        await this.dropExpiredTombstones(full);
      }
      this.exporter.setDangling(this.persistence.lastReport?.dangling ?? new Map());
      if (this.persistence.lastReport?.read) this.exporter.noteRead(this.persistence.lastReport.read);
      if (this.dolt) this.lastSeenHash = await this.dolt.dbHash();
      this.stale = false;
      this.hydrationStatus = { ...this.hydrationStatus, stage: 'complete', completeMs: Date.now() - t0 };
      this.emit('store:hydrated', this.hydration);
    } catch (e) {
      const m2 = e instanceof Error ? e.message : String(e);
      this.hydrationStatus = { ...this.hydrationStatus, stage: 'failed', error: `${msg}; fallback: ${m2}` };
      process.stderr.write(`[km-core/store] full load after a failed progressive hydration failed too: ${m2}\n`);
      this.emit('store:hydrated', this.hydration);
    }
  }

  /** Drop tombstones past their TTL, in memory and (writable Dolt) in the database. */
  private async dropExpiredTombstones(source: SerializedGraph): Promise<void> {
    const all = tombstonesOf(source);
    const kept = pruneTombstones(all, this.tombstoneTtlMs);
    this.setTombstones(kept);
    if (this.dolt && !this.dolt.readOnly) {
      const deleteTombstones: NonNullable<DoltChanges['deleteTombstones']> = [];
      for (const k of Object.keys(all.entities)) if (!(k in kept.entities)) deleteTombstones.push({ kind: 'entity', key: k });
      for (const k of Object.keys(all.relations)) if (!(k in kept.relations)) deleteTombstones.push({ kind: 'relation', key: k });
      if (deleteTombstones.length > 0) {
        await this.dolt.applyChanges({ deleteTombstones });
        await this.noteWrite();
      }
    }
  }

  /**
   * Merge every JSON source the layout names into the LIVE graph — what a
   * long-running owner calls after `git pull` brought in a teammate's
   * export, instead of restarting. Same rule as `open()` (merge.ts), with
   * the live graph first so it wins ties. Schedules an export when anything
   * changed and emits `store:reloaded` with the stats.
   */
  async reloadSources(): Promise<ReloadStats> {
    this.assertWritable('reloadSources');
    if (!this.initialized) await this.open();
    await this.awaitHydration();
    const live = this.graph.export() as SerializedGraph;
    const before = new Set(this.graph.nodes());
    const merged = await this.persistence.readMerged(live);
    const report = this.persistence.lastReport!;
    this.exporter.noteRead(report.read);
    let added = 0;
    for (const n of merged?.nodes ?? []) if (!before.has(n.key)) added++;
    const removed = before.size + added - (merged?.nodes.length ?? 0);
    const stats: ReloadStats = { ...report.stats, added, removed };
    this.exporter.setDangling(report.dangling);
    const changed = added > 0 || removed > 0 || report.stats.replaced > 0 ||
      (merged?.edges.length ?? 0) !== this.graph.size;
    if (merged !== null && changed) {
      // Synchronous from here to the end: no reader can observe the graph
      // half-rebuilt.
      this.graph.clear();
      this.tolerantImport(merged);
      this.setTombstones(pruneTombstones(tombstonesOf(merged), this.tombstoneTtlMs));
    }
    if (this.dolt && merged !== null) await this.afterSync(await this.dolt.syncGraph(this.graph.export() as SerializedGraph));
    // Even when the graph did not change, a source file may be BEHIND it
    // (the live copy of an entity was newer); the export brings it level.
    // Unchanged files are not rewritten, so this is cheap.
    if (merged !== null) this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
    this.emit('store:reloaded', stats);
    return stats;
  }

  private tombstones(): Tombstones {
    return tombstonesOf({ attributes: this.graph.getAttributes() } as SerializedGraph);
  }

  private setTombstones(t: Tombstones): void {
    this.graph.setAttribute(TOMBSTONES_ATTR, t as never);
  }

  private tombstoneMeta(id: string): Record<string, unknown> {
    const m = (this.graph.hasNode(id) ? (this.graph.getNodeAttributes(id) as Entity).metadata : undefined) ?? {};
    const out: Record<string, unknown> = {};
    for (const k of TOMBSTONE_META_KEYS) if (m[k] !== undefined) out[k] = m[k];
    return out;
  }

  /** Remember a deletion so an older copy elsewhere cannot undo it. */
  private markDeleted(kind: 'entities' | 'relations', key: string, metaOf: string): void {
    const t = this.tombstones();
    t[kind][key] = { at: new Date().toISOString(), meta: this.tombstoneMeta(metaOf) };
    this.setTombstones(t);
    this.touchTombstone(kind, key);
  }

  /**
   * Tolerant Graphology import — nodes first, then edges with missing-
   * endpoint skipping. Mirrors OKM's `restore` semantics so a stale
   * .data/exports/*.json that references a since-deleted node does
   * not crash the consumer at open-time.
   */
  private tolerantImport(data: SerializedGraph): void {
    // Phase 1: nodes
    for (const node of data.nodes) {
      try {
        this.graph.addNode(node.key, node.attributes);
      } catch {
        // duplicate — skip
      }
    }
    // Phase 2: edges, skipping those with missing endpoints
    for (const edge of data.edges) {
      if (
        !this.graph.hasNode(edge.source) ||
        !this.graph.hasNode(edge.target)
      ) {
        continue;
      }
      try {
        this.graph.addDirectedEdgeWithKey(
          edge.key,
          edge.source,
          edge.target,
          edge.attributes,
        );
      } catch {
        // duplicate edge — skip
      }
    }
  }

  /**
   * Bulk-import a fully-formed SerializedGraph (e.g. a fixture or a
   * cross-machine migration payload) WITHOUT running per-entity
   * validation or stamping defaults. Preserves all node keys and edge
   * keys verbatim — round-trip parity tests rely on this.
   *
   * No events fire and no debounced export schedules. Caller can
   * follow with `await store.exportJson()` to flush a serialization.
   *
   * Rule 2 (auto-add missing critical functionality): the round-trip
   * parity test imports frozen fixtures whose node/edge keys are NOT
   * v7 UUIDs (C uses the layer-colon-uuid prefix scheme; B uses
   * legacy nanoid-style strings). Per-call `putEntity` strict
   * validation would reject them; per-call mutation would also stamp
   * `createdAt` / `updatedAt` defaults, breaking byte-equal canonical
   * round-trip. `restore` bypasses both — the input IS the
   * authoritative shape.
   */
  async restore(serialized: SerializedGraph): Promise<void> {
    this.assertWritable('restore');
    if (!this.initialized) {
      await this.open();
    }
    await this.awaitHydration();
    this.tolerantImport(serialized);
    // The payload's deletions come along (newer wins, same TTL as open), so a
    // bulk import cannot drop what keeps an older copy from resurrecting them.
    const incoming = tombstonesOf(serialized);
    if (Object.keys(incoming.entities).length + Object.keys(incoming.relations).length > 0) {
      const t = this.tombstones();
      unionTombstones(t, incoming);
      this.setTombstones(pruneTombstones(t, this.tombstoneTtlMs));
    }
    if (this.dolt) await this.afterSync(await this.dolt.syncGraph(this.graph.export() as SerializedGraph));
  }

  /**
   * Store an entity. Stamps a fresh UUIDv7 if no `id` is supplied
   * (D-10); validates caller-supplied `id` via `parseEntityId`; runs
   * ontology validation on `entityType` (D-19) unless
   * `skipOntologyCheck: true` is passed.
   *
   * The `skipOntologyCheck: true` flag is also the "bulk-import /
   * trusted-caller" escape hatch — it bypasses BOTH ontology
   * validation AND `parseEntityId`, because trusted callers (fixture
   * replay, Phase 39 backfill of legacy layer-prefixed keys) need
   * to pass non-v7 ids verbatim. The plain (non-bulk) path remains
   * strict per CORE-03.
   *
   * Phase 39 writer-side stamping (D-30/D-31/D-32) lives on the strict
   * (`!trusted`) path:
   *   - D-30: `opts.provenance` is REQUIRED — the store throws if it is
   *     missing. The store never invents a `ProvenanceStamp`.
   *   - D-31: `validFrom` is stamped from `new Date().toISOString()`
   *     when the caller omits it; caller-supplied `validFrom` is kept.
   *   - D-32: create-vs-confirm is decided by `graph.hasNode(id)`. On
   *     first write the store sets `createdBy = lastConfirmedBy =
   *     opts.provenance` and `confirmationCount = 1`. On subsequent
   *     writes for the same id, `createdBy` is preserved,
   *     `lastConfirmedBy` is overwritten with `opts.provenance`, and
   *     `confirmationCount` is incremented.
   *
   * The trusted path (`skipOntologyCheck: true`) bypasses the D-30
   * provenance requirement (BC-2 widening preserved). Backfill callers
   * pre-stamp `entity.metadata.provenance` themselves and pass through
   * verbatim — the strict-path stamping intentionally does NOT run.
   *
   * Emits `entity:put` and schedules a debounced export.
   *
   * WR-01 footgun (Phase 39 REVIEW): the `supersedes` field is the AUTHOR's
   * declaration of intent, NOT a store-maintained invariant. After the D-33
   * supersession closure fires, the new entity is stored with `supersedes`
   * still set on its node attributes — `getEntity()` will return it. This
   * is REQUIRED for `getSupersessionChain` to walk backward from the new
   * entity to its predecessors (D-35 uses `entity.supersedes` as the
   * authoritative backward-traversal pointer; the SUPERSEDED_BY edge is
   * only the forward index).
   *
   * Downstream callers (Phase 40/42/43) that perform read-modify-write
   * patterns on entities MUST be aware: a subsequent strict-path `putEntity`
   * on an existing id with `supersedes` still set is a SILENT NO-OP on the
   * supersession branch (the OQ#4 `!existing` guard saves them — closure +
   * reverse-edge fire ONLY on the create branch; the confirm-write still
   * bumps `lastConfirmedBy` / `confirmationCount`). To explicitly re-attempt
   * supersession on an existing id, delete and recreate the entity.
   * See WR-01 in `.planning/phases/39-entity-data-model/39-REVIEW.md`.
   */
  async putEntity(
    e: Partial<Entity> & { name: string; entityType: string },
    opts?: PutEntityOpts,
  ): Promise<EntityId> {
    this.assertWritable('putEntity');
    return this.writeScope(() => this.putEntityInScope(e, opts));
  }

  private async putEntityInScope(
    e: Partial<Entity> & { name: string; entityType: string },
    opts?: PutEntityOpts,
  ): Promise<EntityId> {
    const trusted = opts?.skipOntologyCheck === true;

    // IS-A invariant: `ontologyClass` must be `entityType` itself or one of
    // its ancestors. A row saying "I am a Detail" while being an Observation
    // lies to everything that reasons over class.
    //
    // This runs on the TRUSTED PATH TOO, deliberately. `skipOntologyCheck` is
    // the bulk-import escape hatch, and it was the hatch every one of the 325
    // Observation→Detail violations came through: ObservationWriter passes it
    // on every write. A guard that exempts the trusted path would have caught
    // none of the damage it exists to prevent.
    //
    // It is narrow on purpose, so it cannot break round-trip fixtures:
    // it fires only when a registry is loaded AND both fields are present AND
    // both name classes the registry knows. Unknown or absent classes are
    // someone else's problem (the D-19 validator's) — ignorance fails open,
    // a provable contradiction fails closed.
    if (this.registry && e.entityType && e.ontologyClass) {
      const et = e.entityType;
      const oc = e.ontologyClass as string;
      if (
        et !== oc &&
        this.registry.getClass(et) !== undefined &&
        this.registry.getClass(oc) !== undefined &&
        !this.registry.parentChainOf(et).some((c) => c.name === oc)
      ) {
        throw new Error(
          `putEntity: ontologyClass '${oc}' is not entityType '${et}' nor one of its ancestors ` +
            `(entity '${e.name}'). Set ontologyClass to the class the row IS; put what it is ` +
            `ABOUT in metadata (e.g. metadata.subsystem).`,
        );
      }
    }

    // D-19 validation — skipped on the trusted path.
    if (!trusted) {
      this.validator.validate(e.entityType);
      // D-30: caller MUST supply provenance on the strict path. The
      // store never invents a ProvenanceStamp; the caller is the source
      // of truth for { provider, model, runId, timestamp }.
      if (!opts?.provenance) {
        throw new Error(
          'putEntity requires opts.provenance (D-30): caller MUST supply ProvenanceStamp source',
        );
      }
    }

    // D-10 stamp-or-keep. On the trusted path we use the caller's id
    // verbatim WITHOUT parseEntityId — round-trip fixtures carry
    // non-v7 ids (C uses layer-prefixed; B uses legacy nanoid keys).
    let id: EntityId;
    if (e.id !== undefined && e.id !== null && e.id !== ('' as EntityId)) {
      if (trusted) {
        id = e.id as EntityId;
      } else {
        id = parseEntityId(e.id as unknown as string);
      }
    } else {
      id = mintEntityId();
    }

    // Build the stored entity. On the trusted path, preserve all input
    // fields verbatim (no default-stamping) — fixture round-trip needs
    // byte-equal canonical output. On the strict path, fill defaults
    // AND apply Phase 39 writer-side stamping (D-31 + D-32).
    let entity: Entity;
    if (trusted) {
      entity = { ...e, id } as Entity;
    } else {
      const now = new Date().toISOString();
      entity = {
        ...e,
        id,
        createdAt: e.createdAt ?? now,
        updatedAt: now,
        layer: (e.layer as Layer) ?? 'evidence',
        description: e.description ?? '',
        metadata: e.metadata ?? {},
      } as Entity;

      // D-31: writer stamps validFrom when caller omits it. Caller-supplied
      // validFrom (e.g. test fixtures, replay) is preserved verbatim.
      entity.validFrom = entity.validFrom ?? now;

      // D-32: create-vs-confirm by graph.hasNode(id).
      //   - First write (id absent from graph): createdBy = lastConfirmedBy
      //     = opts.provenance; confirmationCount = 1.
      //   - Subsequent write (id present): createdBy preserved from prior
      //     EntityProvenance (falls back to opts.provenance if prior write
      //     had no structured provenance — e.g. Phase 37 entities loaded
      //     from a pre-Phase-39 snapshot); lastConfirmedBy = opts.provenance;
      //     confirmationCount incremented from prior (or 0 if absent).
      const existing = this.graph.hasNode(id)
        ? (this.graph.getNodeAttributes(id) as Entity)
        : undefined;
      const existingProv = existing?.metadata?.provenance as
        | EntityProvenance
        | undefined;
      // opts.provenance is non-null on the strict path (D-30 throw above).
      const stamp = opts!.provenance!;
      const newProv: EntityProvenance = existing
        ? {
            createdBy: existingProv?.createdBy ?? stamp,
            lastConfirmedBy: stamp,
            confirmationCount: (existingProv?.confirmationCount ?? 0) + 1,
          }
        : {
            createdBy: stamp,
            lastConfirmedBy: stamp,
            confirmationCount: 1,
          };
      entity.metadata = {
        ...(entity.metadata ?? {}),
        provenance: newProv,
      };

      // D-33 supersession closure: if a NEW entity supersedes an old one,
      // atomically (a) close the old entity's validUntil, (b) write the new
      // entity, (c) materialize a SUPERSEDED_BY edge for D-35 reverse walk.
      //
      // Guarded by `!existing` per OQ#4 resolution (39-RESEARCH.md): a
      // confirm-write that re-asserts `supersedes` against an EXISTING id is
      // a silent no-op on this branch — predecessor closure + SUPERSEDED_BY
      // edge fire ONLY on the create branch. The confirm-write itself
      // (lastConfirmedBy / confirmationCount update above) still happens.
      if (entity.supersedes !== undefined && !existing) {
        const oldId = entity.supersedes as EntityId;
        const oldEntity = this.graph.hasNode(oldId)
          ? (this.graph.getNodeAttributes(oldId) as Entity)
          : undefined;
        if (!oldEntity) {
          throw new Error(
            `Supersession target ${String(oldId)} not in graph`,
          );
        }
        // WR-02 write-time enforcement: a single predecessor entity may
        // have AT MOST ONE successor. Two rapid concurrent (or buggy)
        // putEntity calls with `supersedes: sameOldId` could otherwise
        // each write a SUPERSEDED_BY edge from `oldId`, violating the
        // single-successor contract and making `getSupersessionChain`
        // forward walk non-deterministic. Surface the violation here
        // before it becomes a silent data-integrity issue. See WR-02 in
        // `.planning/phases/39-entity-data-model/39-REVIEW.md`.
        let existingSuccessors = 0;
        this.graph.forEachOutEdge(oldId, (_key, attrs) => {
          if ((attrs as Relation).type === 'SUPERSEDED_BY') {
            existingSuccessors += 1;
          }
        });
        if (existingSuccessors > 0) {
          throw new Error(
            `Entity ${String(oldId)} already has a successor — cannot supersede twice (WR-02 single-successor invariant)`,
          );
        }
        if (oldEntity.validUntil !== undefined) {
          process.stderr.write(
            `[km-core/store] overwriting validUntil for ${String(oldId)} (was ${oldEntity.validUntil})\n`,
          );
        }
        const closedOld: Entity = {
          ...oldEntity,
          validUntil: entity.validFrom!,
          updatedAt: entity.validFrom!,
        };
        // Atomic two-write — batch() guarantees all-or-nothing (D-17). batch's
        // internal putEntity call passes { skipOntologyCheck: true } per Plan
        // 01, so neither write re-enters this branch (trusted path skips the
        // entire `!trusted` block including this supersession-closure).
        //
        // Phase 39 CR-01 fix: both ops carry per-op `skipOntologyCheck: true`
        // so batch() Phase 1 bypasses `parseEntityId` for both `closedOld`
        // (which may have a non-v7 legacy id — nanoid, layer-prefixed, or any
        // id stored via the trusted path) AND `entity` (whose id is v7, but
        // setting the flag uniformly keeps the supersession-closure write
        // self-consistent). Without this, cross-epoch supersession (v7
        // successor → legacy-id predecessor) silently throws in Phase 1
        // and D-33 atomicity breaks. See REVIEW.md CR-01.
        await this.batch([
          { type: 'putEntity', entity: closedOld, skipOntologyCheck: true },
          { type: 'putEntity', entity, skipOntologyCheck: true },
        ]);
        // Materialize SUPERSEDED_BY edge for D-35 reverse-walk index
        // (Pattern 2A.1 — single source of truth in Graphology, no
        // separate Map). batch() already fired emit + scheduleExport
        // for both writes; addRelation fires its own relation:added.
        await this.addRelation({ type: 'SUPERSEDED_BY', from: oldId, to: id });
        return id;
      }
    }

    // Graphology merge (C analog graph-store.ts:71 — but plain UUID
    // nodeId per Delta 3, NOT layer-prefixed).
    this.graph.mergeNode(id, entity);
    this.touchEntity(id);

    // emit + schedule export (D-16 + D-22).
    this.emit('entity:put', { entity });
    this.exporter.scheduleExport(this.graph.export() as SerializedGraph);

    return id;
  }

  /**
   * Retrieve an entity by id. Returns `undefined` if the node is
   * absent — matches the test contract
   * (`expect(await ctx.store.getEntity(id)).toBeUndefined()`).
   *
   * WR-01 footgun reminder (Phase 39 REVIEW): the returned entity may
   * carry `supersedes` as a stored attribute when it superseded a
   * predecessor at create time. This field is the AUTHOR's declaration
   * (the authoritative backward-traversal pointer for
   * `getSupersessionChain`), NOT a store-maintained invariant. Callers
   * doing read-modify-write should NOT pass the field back through
   * `putEntity` unless they explicitly want to re-attempt supersession —
   * and even then the OQ#4 `!existing` guard makes it a no-op on the
   * supersession branch (closure fires only on the create branch). See
   * `putEntity` JSDoc for the full footgun discussion.
   */
  async getEntity(id: EntityId): Promise<Entity | undefined> {
    await this.readable(this.graph.hasNode(id));
    if (!this.graph.hasNode(id)) return undefined;
    return this.graph.getNodeAttributes(id) as Entity;
  }

  /**
   * Delete an entity. Returns `true` if a node was removed, `false`
   * if no such node existed. Emits `entity:delete` with `{ id, entity }`
   * (the entity as it was before removal).
   */
  async deleteEntity(id: EntityId): Promise<boolean> {
    this.assertWritable('deleteEntity');
    return this.writeScope(async () => {
      if (!this.graph.hasNode(id)) return false;
      // D-08: the incident relations go with it, before the entity.
      this.graph.forEachEdge(id, (_k, attrs, src, tgt) => {
        this.touchRelation(src, String((attrs as Relation).type), tgt);
      });
      const entity = { ...(this.graph.getNodeAttributes(id) as Entity) };
      this.markDeleted('entities', id, id);
      this.touchEntity(id);
      this.graph.dropNode(id);
      this.emit('entity:delete', { id, entity } satisfies EntityDeleteEvent);
      this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
      return true;
    });
  }

  /**
   * D-34: active-only filter helper. Entities without `validUntil` are
   * ALWAYS treated as active — this short-circuit (`validUntil ===
   * undefined || validUntil === null`) is what preserves Phase 37/38
   * backward compatibility: none of the existing 33 tests set
   * `validUntil`, so the new active-only default does not regress them.
   *
   * The `null` branch is the JSON-roundtrip BC fix (Phase 44 debug):
   * Phase 42/44 migrations (`migrate-sqlite-to-kmcore.mjs`,
   * `augment-team-field-42.2.mjs`) emit `validUntil: null` for every
   * entity. Without this branch, every node in the persisted
   * `general.json` is filtered out by default (`new Date(null)
   * .getTime() === 0`, which is `<= nowMs`). Treating `null` and
   * `undefined` identically is the "no expiry" semantic that matches
   * caller intent AND OKM legacy behavior. See
   * `.planning/phases/44-rest-api-git-snapshots/44-DEBUG-SUMMARY-typed-views.md`.
   *
   * Entities WITH a real `validUntil` string are active iff
   * `new Date(validUntil).getTime() > nowMs`.
   */
  private isActive(entity: Entity, nowMs: number): boolean {
    if (entity.validUntil === undefined || entity.validUntil === null) return true;
    return new Date(entity.validUntil).getTime() > nowMs;
  }

  /**
   * Find every entity whose `entityType` OR `ontologyClass` matches.
   * Both fields are checked because 37-PATTERNS notes OKM keeps both
   * in transit (entityType is authoritative; ontologyClass is the
   * legacy alias retained for BC during Phase 38).
   *
   * Phase 39 D-34: filters out superseded entities (`validUntil` set
   * AND `<= now`) by default. Pass `{ includeSuperseded: true }` to
   * receive the full history including superseded entries. Entities
   * with `validUntil === undefined` ALWAYS pass the filter (BC short-
   * circuit — preserves Phase 37/38 behavior).
   */
  async findByOntologyClass(
    cls: string,
    opts?: { includeSuperseded?: boolean; since?: string },
  ): Promise<Entity[]> {
    await this.readable(!this.isDeferredClass(cls) || this.insideHotWindow(opts?.since));
    const includeSuperseded = opts?.includeSuperseded === true;
    const since = opts?.since;
    const nowMs = Date.now();
    const matches: Entity[] = [];
    for (const nodeId of this.graph.nodes()) {
      const entity = this.graph.getNodeAttributes(nodeId) as Entity;
      if (entity.entityType !== cls && entity.ontologyClass !== cls) continue;
      if (since !== undefined && !(typeof entity.createdAt === 'string' && entity.createdAt >= since)) continue;
      if (!includeSuperseded && !this.isActive(entity, nowMs)) continue;
      matches.push(entity);
    }
    return matches;
  }

  /**
   * Every entity, active only by default (same D-34 rule as
   * `findByOntologyClass`). KM roadmap P5: the trust recompute walks all.
   */
  async allEntities(opts?: { includeSuperseded?: boolean }): Promise<Entity[]> {
    await this.readable(false);
    const includeSuperseded = opts?.includeSuperseded === true;
    const nowMs = Date.now();
    const out: Entity[] = [];
    for (const nodeId of this.graph.nodes()) {
      const entity = this.graph.getNodeAttributes(nodeId) as Entity;
      if (!includeSuperseded && !this.isActive(entity, nowMs)) continue;
      out.push(entity);
    }
    return out;
  }

  /**
   * Phase 44 Plan 14 (T-44-14-01) — efficient COUNT helper for dashboard
   * top-line counters at :3032. Iterates the ontology-class filter (same
   * OR-gate as `findByOntologyClass`: entityType === cls || ontologyClass
   * === cls) and counts matches WITHOUT materialising the entity array.
   *
   * Cost model:
   *   - Without `opts.predicate`: O(N) over all nodes, no array allocation.
   *     (Note: a true O(1) is not achievable without an index over the
   *     ontology-class attribute; graphology v0.26 has no attribute index.
   *     N is bounded by total node count which is currently ~4k on this
   *     machine — the O(N) scan completes in <5ms.)
   *   - With `opts.predicate`: O(N_class) — predicate runs on each match.
   *
   * Applies D-34 active-only filtering by default (matching
   * `findByOntologyClass`). Empty-class case returns 0 (does NOT throw).
   *
   * Used by `GET /api/consolidation/status` (Plan 44-14 Task 2(g)) to
   * compute `totalObs` / `totalDigests` / `totalInsights` without
   * dragging the entity array into the response handler's hot path.
   */
  async countByOntologyClass(
    cls: string,
    opts?: {
      includeSuperseded?: boolean;
      predicate?: (entity: Entity) => boolean;
    },
  ): Promise<number> {
    await this.readable(!this.isDeferredClass(cls));
    const includeSuperseded = opts?.includeSuperseded === true;
    const predicate = opts?.predicate;
    const nowMs = Date.now();
    let count = 0;
    for (const nodeId of this.graph.nodes()) {
      const entity = this.graph.getNodeAttributes(nodeId) as Entity;
      if (entity.entityType !== cls && entity.ontologyClass !== cls) continue;
      if (!includeSuperseded && !this.isActive(entity, nowMs)) continue;
      if (predicate !== undefined && !predicate(entity)) continue;
      count += 1;
    }
    return count;
  }

  /**
   * Phase 44 Plan 14 (T-44-14-06) — staleness clock helper for the
   * dashboard real-time-staleness badge ([📚] in the health-coordinator
   * statusline). Returns the ISO-8601 string of the maximum `createdAt`
   * across all entities matching `cls`, or `null` when the class is
   * empty.
   *
   * ISO-8601 strings compare lexicographically (sort identical to date
   * order), so the implementation is a simple max-scan without Date
   * construction. D-34 active-only filtering applies by default.
   *
   * Cost: O(N) over all nodes (no attribute index — see
   * `countByOntologyClass` cost-model note). Caller (obs-api) wraps this
   * with a 5s TTL cache (T-44-14-06 mitigation) and invalidates on
   * writer publish so a fresh ETM observation flows through within ~5s.
   */
  async lastModifiedByClass(
    cls: string,
    opts?: { includeSuperseded?: boolean },
  ): Promise<string | null> {
    await this.readable(!this.isDeferredClass(cls));
    const includeSuperseded = opts?.includeSuperseded === true;
    const nowMs = Date.now();
    let max: string | null = null;
    for (const nodeId of this.graph.nodes()) {
      const entity = this.graph.getNodeAttributes(nodeId) as Entity;
      if (entity.entityType !== cls && entity.ontologyClass !== cls) continue;
      if (!includeSuperseded && !this.isActive(entity, nowMs)) continue;
      const ts = entity.createdAt;
      if (typeof ts !== 'string' || ts.length === 0) continue;
      if (max === null || ts > max) {
        max = ts;
      }
    }
    return max;
  }

  /**
   * Phase 44 Plan 14 — resolve an entity by its legacy-system row id.
   * Required by `POST /api/insights/:id/resynthesize` (Task 2(g)) and any
   * other obs-api endpoint that needs to reach the km-core entity whose
   * `legacyId.system === system` AND `legacyId.id === id` (the SQLite
   * primary key encoded by `legacy-ingest.ts`).
   *
   * O(N) scan over all nodes — there is no index over `legacyId`.
   * Returns the first match (legacyId is expected to be unique per
   * (system, id) pair; if duplicates exist that is a data-integrity bug
   * not handled here). Returns `undefined` when no match exists.
   *
   * D-34 active-only filter applies by default. Pass `includeSuperseded:
   * true` to also consider entities whose `validUntil` has elapsed
   * (useful for post-hoc resolution / history walks).
   */
  async findByLegacyId(
    selector: { system: string; id: string },
    opts?: { includeSuperseded?: boolean },
  ): Promise<Entity | undefined> {
    await this.readable(false);
    const includeSuperseded = opts?.includeSuperseded === true;
    const nowMs = Date.now();
    for (const nodeId of this.graph.nodes()) {
      const entity = this.graph.getNodeAttributes(nodeId) as Entity;
      const lid = entity.legacyId;
      if (!lid || lid.system !== selector.system || lid.id !== selector.id) continue;
      if (!includeSuperseded && !this.isActive(entity, nowMs)) continue;
      return entity;
    }
    return undefined;
  }

  /**
   * Phase 44 Plan 13 — content-hash dedup lookup for ObservationWriter and
   * future km-core consumers that need the (agent, content_hash) → Entity
   * resolution path.
   *
   * Surfaces the inverse of legacy-ingest.ts:262-274, which stores
   * `metadata.agent = row.agent` and `metadata.content_hash = row.content_hash`
   * (snake_case — the SQLite column names are preserved verbatim under
   * metadata so the writer + migration script + obs-api typed views share
   * one field map). Both fields are checked for equality with the caller-
   * supplied (agent, contentHash) pair; the per-class scan is bounded by
   * `opts.ontologyClass` (default `'Observation'`) so the candidate pool
   * stays at ~3.9k entries in current production (sub-millisecond at this
   * scale).
   *
   * Cost model:
   *   - O(N_class) — scans every entity whose `entityType === cls ||
   *     ontologyClass === cls` and predicates on `metadata.agent` +
   *     `metadata.content_hash`. No secondary index over (agent,
   *     contentHash) exists; threat T-44-13-01 mitigation is the
   *     per-class bound plus a perf assertion in Plan 44-13's integration
   *     test (avg <2ms over 100 calls at 1k pre-seeded observations).
   *
   * Returns the matched entities array (caller picks `[0]` or null). D-34
   * active-only filter applies by default. Empty match returns `[]`, NOT
   * undefined — caller can `.length === 0` check without truthiness traps.
   *
   * Used by:
   *   - `src/live-logging/ObservationWriter.js::_findExistingByContentHash`
   *     (Plan 44-13 Task 2) — replaces the previous SQLite
   *     `SELECT id, summary, metadata FROM observations WHERE agent=? AND
   *     content_hash=? LIMIT 1` lookup.
   */
  async findByContentHash(
    agent: string,
    contentHash: string,
    opts?: { ontologyClass?: string; includeSuperseded?: boolean },
  ): Promise<Entity[]> {
    await this.readable(false);
    const cls = opts?.ontologyClass ?? 'Observation';
    const includeSuperseded = opts?.includeSuperseded === true;
    const nowMs = Date.now();
    const matches: Entity[] = [];
    for (const nodeId of this.graph.nodes()) {
      const entity = this.graph.getNodeAttributes(nodeId) as Entity;
      if (entity.entityType !== cls && entity.ontologyClass !== cls) continue;
      const meta = entity.metadata as
        | { agent?: string | null; content_hash?: string | null }
        | undefined;
      if (!meta) continue;
      if (meta.agent !== agent) continue;
      if (meta.content_hash !== contentHash) continue;
      if (!includeSuperseded && !this.isActive(entity, nowMs)) continue;
      matches.push(entity);
    }
    return matches;
  }

  /**
   * Phase 44 Plan 13 — recent-by-agent time-windowed lookup for
   * ObservationWriter semantic dedup and future km-core consumers that
   * need the (agent, sinceISO, limit) → Entity[] resolution path.
   *
   * Returns up to `limit` entities of class `opts.ontologyClass` (default
   * `'Observation'`) whose `metadata.agent === agent` AND
   * `metadata.createdAt > sinceISO`, sorted by `metadata.createdAt` DESC.
   *
   * The timestamp source is `metadata.createdAt` (stamped by
   * legacy-ingest.ts:273 from `row.created_at`) rather than top-level
   * `entity.createdAt` because the legacy-ingest adapter promotes both
   * fields to the same value — keeping the comparison on the metadata
   * path avoids ambiguity when callers replay via `putEntity` and the
   * top-level `entity.createdAt` gets overwritten by Phase 39 D-31
   * stamping (validFrom default).
   *
   * ISO-8601 strings compare lexicographically (sort identical to date
   * order), so the implementation is a string-comparison scan + array
   * sort without Date construction.
   *
   * Cost model:
   *   - O(N_class) iteration + O(K log K) sort where K is the unbounded
   *     count of matches before truncation. In production at ~3.9k
   *     observations with the default 4-hour window, K << N_class and
   *     the overall cost stays sub-millisecond.
   *
   * D-34 active-only filter applies by default. Empty match returns `[]`.
   *
   * Used by:
   *   - `src/live-logging/ObservationWriter.js::_isSemanticallyDuplicate`
   *     (Plan 44-13 Task 2) — replaces the previous SQLite
   *     `SELECT summary FROM observations WHERE agent=? AND
   *     created_at>datetime('now','-4 hours') ORDER BY created_at DESC
   *     LIMIT 50` lookup.
   */
  async findRecentByAgent(
    agent: string,
    sinceISO: string,
    limit: number,
    opts?: { ontologyClass?: string; includeSuperseded?: boolean },
  ): Promise<Entity[]> {
    await this.readable(!this.isDeferredClass(opts?.ontologyClass ?? 'Observation') || this.insideHotWindow(sinceISO));
    const cls = opts?.ontologyClass ?? 'Observation';
    const includeSuperseded = opts?.includeSuperseded === true;
    const nowMs = Date.now();
    const matches: Entity[] = [];
    for (const nodeId of this.graph.nodes()) {
      const entity = this.graph.getNodeAttributes(nodeId) as Entity;
      if (entity.entityType !== cls && entity.ontologyClass !== cls) continue;
      const meta = entity.metadata as
        | { agent?: string | null; createdAt?: string | null }
        | undefined;
      if (!meta) continue;
      if (meta.agent !== agent) continue;
      const ts = meta.createdAt;
      if (typeof ts !== 'string' || ts.length === 0) continue;
      if (ts <= sinceISO) continue;
      if (!includeSuperseded && !this.isActive(entity, nowMs)) continue;
      matches.push(entity);
    }
    // Sort by metadata.createdAt DESC (ISO-8601 lexicographic compare).
    matches.sort((a, b) => {
      const ta = (a.metadata as { createdAt?: string }).createdAt ?? '';
      const tb = (b.metadata as { createdAt?: string }).createdAt ?? '';
      if (ta < tb) return 1;
      if (ta > tb) return -1;
      return 0;
    });
    if (limit > 0 && matches.length > limit) {
      matches.length = limit;
    }
    return matches;
  }

  /**
   * Add a relation between two entities. Both endpoints must already
   * exist in the graph (caller is responsible for the put-before-add
   * ordering — Phase 38's bulk loader will refine this).
   *
   * Idempotent on the (from, to, type) triple: a repeat write merges its
   * metadata into the existing edge instead of adding a parallel one. Pass
   * `allowDuplicate` only to represent data that already contains duplicates.
   *
   * If `r.key` (extended Relation field) is supplied, it is used as
   * the edge key verbatim — round-trip parity from fixture imports
   * relies on this. Otherwise Graphology generates a key.
   *
   * Emits `relation:added` with `{ relation }`.
   */
  async addRelation(
    r: Relation & { key?: string },
    opts: { allowSelfReference?: boolean; allowDuplicate?: boolean } = {},
  ): Promise<void> {
    this.assertWritable('addRelation');
    return this.writeScope(() => this.addRelationInScope(r, opts));
  }

  private async addRelationInScope(
    r: Relation & { key?: string },
    opts: { allowSelfReference?: boolean; allowDuplicate?: boolean },
  ): Promise<void> {
    if (!this.graph.hasNode(r.from)) {
      throw new Error(`Source node not found: ${String(r.from)}`);
    }
    if (!this.graph.hasNode(r.to)) {
      throw new Error(`Target node not found: ${String(r.to)}`);
    }
    // No entity contains, or relates to, itself. A self-edge is a provable
    // contradiction rather than an ambiguous one, so it fails closed here —
    // the same call the IS-A guard makes at `putEntity`.
    //
    // This is not hypothetical: the live store carried 49 of them (28
    // `contains`, 21 `related_to`) from the 2026-06-10 legacy edge backfill,
    // which faithfully copied 51 self-loops that were already in the
    // 2026-05-24 export. Nothing rejected them on the way in, nothing
    // asserted against them afterwards, and they were found only because a
    // parent-description readback could not tell a self-parent from a bug.
    //
    // Safe for the one caller that can legitimately produce from === to:
    // `mergeEntities` rewires a duplicate's edges onto the survivor and
    // ALREADY drops a self-loop before emitting the op (mergeEntities.ts,
    // "Self-loop after rewire — drop the original without a replacement"),
    // so it never reaches this throw.
    //
    // `allowSelfReference` exists for ONE purpose: faithfully representing
    // data that already contains self-loops — restoring a snapshot, or a test
    // seeding the historical shape whose cleanup it asserts. It is off by
    // default and must never be passed to write a NEW edge. It does not
    // weaken the guard for any producer, and the graph_integrity assertion
    // counts self-edges however they arrived.
    if (r.from === r.to && !opts.allowSelfReference) {
      throw new Error(
        `Self-referential relation refused: '${String(r.type)}' from ${String(r.from)} to itself`,
      );
    }
    // Re-adding a relation this graph (or a teammate's copy) deleted: forget
    // the tombstone, and stamp the relation newer than it — `createdAt` may be
    // the caller's original, older value, which the merge would let the
    // deletion beat on the next hydrate.
    {
      const t = this.tombstones();
      const rk = relationKey(String(r.from), r.type, String(r.to));
      if (t.relations[rk]) {
        delete t.relations[rk];
        this.setTombstones(t);
        this.touchTombstone('relations', rk);
        r = { ...r, metadata: { ...(r.metadata ?? {}), updatedAt: new Date().toISOString() } };
      }
    }
    // UPSERT ON (from, to, type). The graph is a MultiDirectedGraph, so
    // `addEdge` happily stores a second identical edge, and for a long time
    // that is exactly what happened — while three separate call sites
    // documented the opposite. wave-controller's relationship sweep writes
    // every edge unconditionally on the strength of "Layer (c) — km-core's
    // addRelation is upsert-by-(from,to,type)", and both its anchor pass and
    // km-core-adapter fall through on a failed probe because "duplicates are
    // tolerated by km-core's upsert semantics". None of that was true.
    //
    // Measured 2026-09-21, after the capturedBy anchor fix collapsed 12,456 of
    // its own: 1,101 duplicates remained, and every one traces to a producer
    // that believed this contract.
    //
    //     contains       577 surplus    wave-controller relationship sweep
    //     mentions       439 surplus    classifier pass
    //     parent-child    84 surplus    wave1 + legacy backfill
    //     related_to       1 surplus
    //
    // The fix is here rather than a fourth probe at a fourth call site. The
    // audit's own finding is that this system has too many places doing the
    // same job slightly differently ("three resolvers where there should be
    // one"); adding another probe would be that pattern again. Making the
    // documented contract real fixes every producer at once, including ones
    // not written yet.
    //
    // This UPDATES rather than throwing, unlike the self-edge guard above.
    // A self-edge is a provable contradiction; a repeat write is a caller
    // re-asserting something already true, which is a normal thing to do on a
    // re-run. Throwing would turn every second UKB run into a wall of
    // `storeRelationship failed` and, worse, would leave the sweep's
    // `anchoredByStoredEdge` unpopulated — sending the anchor pass off to
    // re-mint edges that already exist.
    //
    // Metadata merges with the NEW write winning, except `createdAt`, which
    // keeps the ORIGINAL. That matches repair-duplicate-provenance-edges.mjs,
    // which keeps the oldest edge per triple so first-seen provenance
    // survives while `runId` still tracks the most recent confirmation — the
    // same create-vs-confirm split `putEntity` makes for entities.
    //
    // `allowDuplicate` mirrors `allowSelfReference`: it exists to represent
    // data that ALREADY contains duplicates (a test seeding the historical
    // shape whose cleanup it asserts). Snapshot restore does not need it —
    // `tolerantImport` calls `graph.import` and never reaches this method.
    if (!opts.allowDuplicate) {
      const existingKey = this.graph
        .edges(r.from, r.to)
        .find((k) => (this.graph.getEdgeAttributes(k) as Relation).type === r.type);
      if (existingKey !== undefined) {
        const prev = this.graph.getEdgeAttributes(existingKey) as Relation;
        const prevMeta = (prev.metadata ?? {}) as Record<string, unknown>;
        const nextMeta = (r.metadata ?? {}) as Record<string, unknown>;
        const merged: Record<string, unknown> = { ...prevMeta, ...nextMeta };
        if (prevMeta.createdAt !== undefined) {
          merged.createdAt = prevMeta.createdAt;
        }
        this.graph.mergeEdgeAttributes(existingKey, {
          ...prev,
          metadata: merged,
        } as Relation);
        this.touchRelation(String(r.from), r.type, String(r.to));
        // Emitted even though no edge was created: before this guard a
        // duplicate write DID emit it, and the edge is present either way.
        // Keeping the event keeps the exporter (its only consumer) scheduling
        // a write for the metadata that just changed.
        this.emit('relation:added', { relation: r });
        this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
        return;
      }
    }

    if (r.key !== undefined && r.key !== null) {
      try {
        this.graph.addDirectedEdgeWithKey(r.key, r.from, r.to, r);
      } catch {
        // duplicate key — skip silently (matches OKM tolerant import)
      }
    } else {
      this.graph.addEdge(r.from, r.to, r);
    }
    this.touchRelation(String(r.from), r.type, String(r.to));
    this.emit('relation:added', { relation: r });
    this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
  }

  /**
   * Remove one relation by its Graphology edge key.
   *
   * Returns false when the key is unknown, so a caller can answer 404 without
   * reaching into the graph to check first.
   *
   * THIS EXISTS BECAUSE THE DELETE ROUTE WAS NOT DURABLE. It reached through
   * a cast to call `graph.dropEdge` directly and never scheduled an export, so
   * every deletion lived in memory only and came back on the next restart —
   * silently, because the read-back immediately after the delete is served
   * from the same in-memory graph and looks correct. That is how a repair pass
   * deleted 49 self-referential edges, verified 0 remaining, and found all 49
   * present again after an obs-api restart.
   *
   * `batch()` was never affected: it schedules an export after applying its
   * ops, so `mergeEntities` rewires persist.
   *
   * Emits `relation:removed` and schedules the export, matching `addRelation`.
   */
  async removeRelationByKey(key: string): Promise<boolean> {
    this.assertWritable('removeRelationByKey');
    return this.writeScope(async () => {
      if (!this.graph.hasEdge(key)) return false;
      const r = this.graph.getEdgeAttributes(key) as Relation;
      const src = this.graph.source(key);
      const tgt = this.graph.target(key);
      this.markDeleted('relations', relationKey(src, r.type, tgt), src);
      this.touchRelation(src, r.type, tgt);
      this.graph.dropEdge(key);
      this.emit('relation:removed', { relation: r });
      this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
      return true;
    });
  }

  /**
   * Find relations matching a partial filter. Linear scan over edges
   * (Graphology has no edge index in v0.26); CORE-02 v0.1 acceptable.
   *
   * `opts.withKey` attaches the graphology edge key to each result.
   *
   * OFF BY DEFAULT, and that is not timidity — the key changes what callers
   * DO with the result. `addRelation` branches on `r.key`: given one it calls
   * `addDirectedEdgeWithKey` and silently swallows a duplicate-key error. So a
   * caller that reads edges and writes them back — `mergeEntities` re-points
   * a duplicate's edges at the survivor — would re-add each rewritten edge
   * under the ORIGINAL edge's key, hit the duplicate, and drop the edge on the
   * floor. Only callers that need to ADDRESS an edge should ask for its key.
   *
   * The attached key is on a COPY. `getEdgeAttributes` hands back the live
   * attribute object, so writing to it would persist a `key` field into every
   * edge in the exported graph.
   */
  async findRelations(
    filter: Partial<Relation>,
    opts: { withKey?: boolean } = {},
  ): Promise<Array<Relation & { key?: string }>> {
    await this.readable(false);
    const matches: Array<Relation & { key?: string }> = [];
    for (const edgeId of this.graph.edges()) {
      const r = this.graph.getEdgeAttributes(edgeId) as Relation;
      if (filter.type !== undefined && r.type !== filter.type) continue;
      if (filter.from !== undefined && r.from !== filter.from) continue;
      if (filter.to !== undefined && r.to !== filter.to) continue;
      matches.push(opts.withKey ? { ...r, key: edgeId } : r);
    }
    return matches;
  }

  /**
   * Phase 41 Plan 03 — total degree (in + out) for `id`.
   *
   * Thin wrapper around graphology@^0.26's `MultiDirectedGraph.degree(node)`,
   * which returns the SUM of inDegree + outDegree. Distinct from the
   * separate `inDegree` / `outDegree` accessors graphology also exposes —
   * we intentionally surface only the total because the sole Phase 41
   * caller (`resolveEntities`, Plan 06) compares totals to break ties
   * between merge-candidate pairs (OKM survivor-selection heuristic ported
   * from `_work/.../okm/src/ingestion/deduplicator.ts:711-719` — "prefer the
   * higher-degree node when merging duplicates"). YAGNI applies to
   * `inDegree`/`outDegree` separately; they can be added later if needed.
   *
   * Pinned semantics (asserted by tests A and B in
   * `tests/unit/graph-store.test.ts`):
   *   - SINGLE directed edge A→B: degree(A) === 1 (one outgoing counted
   *     once for A) AND degree(B) === 1 (one incoming counted once for B).
   *   - 3 outgoing edges from A (A→B, A→C, A→D): degree(A) === 3
   *     (inDegree=0, outDegree=3, total=3). These literal values are the
   *     contract Plan 06 Test I (degree-based survivor selection) relies on.
   *
   * Missing-node contract (test C): returns `0` and does NOT throw. This
   * is the caller-friendly shape Plan 06's `resolveEntities` expects when
   * one or both of a pair has been concurrently deleted by an earlier
   * merge in the same wave — `0` makes the comparison fall through to
   * the other candidate without special-casing.
   *
   * Async signature (`Promise<number>`) matches the rest of the public
   * surface (Phase 38 `registry.ts` Pattern S4 — async return on sync
   * underlying op for API consistency).
   */
  async getDegree(id: EntityId): Promise<number> {
    await this.readable(false);
    if (!this.graph.hasNode(id)) return 0;
    return this.graph.degree(id);
  }

  /**
   * D-35: returns the supersession chain through `id`, ordered by
   * `validFrom` ascending. Walks BACKWARD via `entity.supersedes`
   * (collects predecessors) and FORWARD via `SUPERSEDED_BY` out-edges
   * (collects successors). The input `id` is included in the result.
   *
   * Cycle-guarded via a visited Set (Pitfall 6 mitigation): on revisit
   * the chain is truncated and a stderr-warn fires. If `id` is not in
   * the graph, returns an empty array.
   */
  async getSupersessionChain(id: EntityId): Promise<Entity[]> {
    await this.readable(false);
    if (!this.graph.hasNode(id)) return [];
    const visited = new Set<EntityId>();
    // Phase 1: walk backward via the `supersedes` attribute, building
    // `before` in chronological order (prepend each predecessor).
    const before: Entity[] = [];
    let cursor: EntityId | undefined = id;
    while (cursor !== undefined && !visited.has(cursor)) {
      visited.add(cursor);
      if (!this.graph.hasNode(cursor)) break;
      const e = this.graph.getNodeAttributes(cursor) as Entity;
      before.unshift(e);
      cursor = e.supersedes;
    }
    if (cursor !== undefined && visited.has(cursor)) {
      process.stderr.write(
        `[km-core/store] supersession cycle detected at ${String(cursor)}; truncating chain\n`,
      );
    }
    // Phase 2: walk forward via SUPERSEDED_BY out-edges from the input
    // id. `before[]` already includes the input id; `after[]` collects
    // its successors only.
    //
    // WR-02 fix: pick the FIRST unvisited SUPERSEDED_BY successor and
    // warn on any additional matches. Previously the walk used the LAST
    // match (later assignments overwrote earlier candidates), making the
    // traversal non-deterministic when a node had multiple successor
    // edges (a data-integrity violation that the new write-time check
    // above now prevents for fresh writes, but pre-existing forked data
    // could still reach this code path). Defense-in-depth: surface the
    // anomaly via stderr-warn rather than silently picking inconsistent
    // edges. See WR-02 in `.planning/phases/39-entity-data-model/39-REVIEW.md`.
    const after: Entity[] = [];
    cursor = id;
    while (cursor !== undefined) {
      let next: EntityId | undefined;
      const cursorForWarn: EntityId = cursor;
      this.graph.forEachOutEdge(cursor, (_key, attrs, _src, tgt) => {
        const r = attrs as Relation;
        if (r.type === 'SUPERSEDED_BY' && !visited.has(tgt as EntityId)) {
          if (next === undefined) {
            next = tgt as EntityId;
          } else {
            process.stderr.write(
              `[km-core/store] multiple SUPERSEDED_BY successors at ${String(cursorForWarn)}; picking first (${String(next)}), ignoring ${String(tgt)}\n`,
            );
          }
        }
      });
      if (next === undefined) break;
      visited.add(next);
      const e = this.graph.getNodeAttributes(next) as Entity;
      after.push(e);
      cursor = next;
    }
    return [...before, ...after];
  }

  /**
   * Atomic, all-or-nothing batch (D-17). Validates EVERY op first;
   * only then mutates the graph and emits events. If any op fails
   * validation, the in-memory state is unchanged AND zero events
   * have fired (the `batch is all-or-nothing on validation failure`
   * test asserts this exact contract).
   */
  async batch(ops: BatchOp[]): Promise<void> {
    this.assertWritable('batch');
    return this.writeScope(() => this.batchInScope(ops));
  }

  private async batchInScope(ops: BatchOp[]): Promise<void> {
    // Phase 1: validate ALL ops. Any throw bubbles BEFORE any mutation.
    for (const op of ops) {
      if (op.type === 'putEntity') {
        // Per-op `skipOntologyCheck` (Phase 39 CR-01 fix): mirrors the BC-2
        // widening that `PutEntityOpts.skipOntologyCheck` provides for the
        // single-call `putEntity`. When `true`, bypasses BOTH ontology
        // validation AND `parseEntityId` for this op. Required by the D-33
        // supersession closure when the predecessor was stored on the
        // trusted path with a non-v7 id (legacy nanoid, layer-prefixed,
        // backfilled). Strict-by-default is preserved — callers MUST opt in.
        const opTrusted = op.skipOntologyCheck === true;
        if (!opTrusted) {
          this.validator.validate(op.entity.entityType);
          if (op.entity.id !== undefined && op.entity.id !== null) {
            parseEntityId(op.entity.id as unknown as string);
          }
        }
      } else if (op.type === 'deleteEntity') {
        if (op.trusted !== true) parseEntityId(op.id as unknown as string);
      } else if (op.type === 'addRelation' || op.type === 'removeRelation') {
        if (op.trusted !== true) {
          parseEntityId(op.relation.from as unknown as string);
          parseEntityId(op.relation.to as unknown as string);
        }
      }
    }

    // Phase 1b: every node an op relies on must exist now or be put by an
    // earlier op of this batch (and not deleted in between). Checked up
    // front so a dangling relation fails the WHOLE batch before anything is
    // applied, instead of throwing half-way through phase 2.
    const present = (id: string, added: Set<string>, dropped: Set<string>) =>
      !dropped.has(id) && (added.has(id) || this.graph.hasNode(id));
    {
      const added = new Set<string>();
      const dropped = new Set<string>();
      for (const op of ops) {
        if (op.type === 'putEntity') {
          if (op.entity.id) { added.add(String(op.entity.id)); dropped.delete(String(op.entity.id)); }
        } else if (op.type === 'deleteEntity') {
          dropped.add(String(op.id)); added.delete(String(op.id));
        } else if (op.type === 'addRelation') {
          for (const end of [op.relation.from, op.relation.to]) {
            if (!present(String(end), added, dropped)) {
              throw new Error(`batch: relation ${String(op.relation.from)} -${op.relation.type}-> ${String(op.relation.to)} names a node that does not exist: ${String(end)}`);
            }
          }
        } else if (op.type === 'mergeAttributes') {
          if (!present(String(op.id), added, dropped)) {
            throw new Error(`batch: mergeAttributes on a node that does not exist: ${String(op.id)}`);
          }
        }
      }
    }

    // Phase 2: apply in-memory + emit events. Validation passed — no
    // throws beyond unforeseen Graphology errors (e.g. duplicate keys).
    for (const op of ops) {
      if (op.type === 'putEntity') {
        // Phase 39: batch is a trusted sub-path — strict validation runs
        // in Phase 1 above (validator.validate + parseEntityId), so the
        // individual putEntity bypasses re-validation AND the D-30
        // provenance requirement. Phase 42 may widen BatchOp to carry
        // { provenance } when callers need per-op stamping.
        // A strict op carrying provenance takes the strict path so the D-32
        // stamp (createdBy / lastConfirmedBy / confirmationCount) is kept;
        // validation already ran above, re-running it is cheap.
        if (op.provenance && op.skipOntologyCheck !== true) {
          await this.putEntity(op.entity, { provenance: op.provenance });
        } else {
          await this.putEntity(op.entity, { skipOntologyCheck: true });
        }
      } else if (op.type === 'deleteEntity') {
        await this.deleteEntity(op.id);
      } else if (op.type === 'mergeAttributes') {
        await this.mergeAttributes(op.id, op.attributes);
      } else if (op.type === 'addRelation') {
        await this.addRelation(op.relation);
      } else if (op.type === 'removeRelation') {
        // Remove by (from, type, to). Looked up among the edges between the
        // two endpoints, not by scanning the whole graph: a batch that removes
        // tens of thousands of relations was quadratic in the edge count.
        const from = String(op.relation.from);
        const to = String(op.relation.to);
        if (!this.graph.hasNode(from) || !this.graph.hasNode(to)) continue;
        const edgeId = this.graph.edges(from, to)
          .find((e) => (this.graph.getEdgeAttributes(e) as Relation).type === op.relation.type);
        if (edgeId === undefined) continue;
        const r = this.graph.getEdgeAttributes(edgeId) as Relation;
        this.markDeleted('relations', relationKey(from, r.type, to), from);
        this.touchRelation(from, r.type, to);
        this.graph.dropEdge(edgeId);
        this.emit('relation:removed', { relation: r });
      }
    }
    this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
  }

  /**
   * Lazy async iterator (D-18) over entities matching the filter
   * object. Yields one entity at a time — consumer controls pull.
   * No filter ⇒ yields every entity.
   *
   * Phase 39 D-34: filters out superseded entities (`validUntil` set
   * AND `<= now`) by default. Pass `{ includeSuperseded: true }` to
   * receive the full history. Entities with `validUntil === undefined`
   * ALWAYS pass the filter (BC short-circuit — preserves Phase 37/38
   * behavior; the existing `iterate yields entities lazily and respects
   * filter` test stays green because none of its fixtures set
   * `validUntil`).
   */
  async *iterate(
    filter?: FilterObject,
    opts?: { includeSuperseded?: boolean },
  ): AsyncIterable<Entity> {
    await this.readable(false);
    const includeSuperseded = opts?.includeSuperseded === true;
    const nowMs = Date.now();
    for (const nodeId of this.graph.nodes()) {
      const entity = this.graph.getNodeAttributes(nodeId) as Entity;
      if (!this.matches(entity, filter)) continue;
      if (!includeSuperseded && !this.isActive(entity, nowMs)) continue;
      yield entity;
    }
  }

  private matches(entity: Entity, filter?: FilterObject): boolean {
    if (!filter) return true;
    if (
      filter.entityType !== undefined &&
      entity.entityType !== filter.entityType
    ) {
      return false;
    }
    if (
      filter.ontologyClass !== undefined &&
      entity.ontologyClass !== filter.ontologyClass
    ) {
      return false;
    }
    if (filter.layer !== undefined && entity.layer !== filter.layer) {
      return false;
    }
    return true;
  }

  /**
   * Force a synchronous flush of the per-domain JSON export. Used by
   * the round-trip parity test (with `debounceMs: 0`) to bypass the
   * debounce window and assert byte-equal output immediately.
   */
  async exportJson(): Promise<void> {
    await this.readable(false);
    this.exporter.cancelPending();
    await this.exporter.exportJson(this.graph.export() as SerializedGraph);
  }

  /**
   * B's `mergeAttributes` hot path (37-PATTERNS preserves this
   * verbatim from graph-database-adapter.ts:343-347). Used by
   * operator-enriched updates where ontology classification doesn't
   * change but other fields do. Does NOT re-run ontology validation
   * (T-37-04-06 — accepted disposition).
   */
  async mergeAttributes(
    nodeId: EntityId,
    attributes: Partial<Entity>,
  ): Promise<void> {
    this.assertWritable('mergeAttributes');
    return this.writeScope(async () => {
      if (!this.graph.hasNode(nodeId)) {
        throw new Error(`Node ${String(nodeId)} not found in graph`);
      }
      this.graph.mergeNodeAttributes(nodeId, attributes);
      this.touchEntity(nodeId);
      this.emit('entity:put', {
        entity: this.graph.getNodeAttributes(nodeId) as Entity,
      });
      this.exporter.scheduleExport(this.graph.export() as SerializedGraph);
    });
  }

  /**
   * Graceful shutdown per Plan 03 §"Behavior surprises". The order is:
   *   1. `await exporter.flush()` — drains any pending debounced write
   *      (NOT fire-and-forget; we need the final mutation on disk).
   *   2. `await persistence.persistGraph(snapshot)` — durable LevelDB
   *      write of the final snapshot (the runtime cache).
   *   3. `await persistence.close()` — close the LevelDB handle.
   *
   * Step 2 is skipped when the store was constructed with
   * `persistOnClose: false` (a read-only open — see the option's docs).
   * Step 1 is kept unconditionally: `flush()` only writes when a
   * mutation actually scheduled an export, so it is already a no-op on a
   * pure read, and skipping it would silently drop a pending write if a
   * caller ever passed the flag on a store it did mutate.
   */
  async close(): Promise<void> {
    // A background hydration stops at its next page; nothing it loaded is
    // written anywhere, so stopping it loses nothing.
    this.closing = true;
    if (this.hydrating) await this.hydrating.catch(() => undefined);
    if (this.dolt) {
      await this.settle();
      this.cancelCommitTimer();
    }
    await this.exporter.flush();
    if (this.dolt && this.initialized && !this.dolt.readOnly) {
      try {
        await this.commitPending();
      } catch (err) {
        process.stderr.write(`[km-core/store] final commit on close failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    if (this.initialized && this.persistOnClose) {
      try {
        await this.persistence.persistGraph(
          this.graph.export() as SerializedGraph,
        );
      } catch {
        // LevelDB closed early — tolerate
      }
    }
    try {
      await this.persistence.close();
    } catch {
      // already closed — tolerate
    }
    this.initialized = false;
    this.closing = false;
  }
}

/** Same node keys, same edge keys and every node's attributes the same object
 *  (merge hands back the base's own objects for what it did not replace). */
function sameGraph(a: SerializedGraph, b: SerializedGraph): boolean {
  if (a.nodes.length !== b.nodes.length || a.edges.length !== b.edges.length) return false;
  const nodes = new Map(a.nodes.map((n) => [n.key, n.attributes]));
  for (const n of b.nodes) if (nodes.get(n.key) !== n.attributes) return false;
  const edges = new Set(a.edges.map((e) => e.key));
  for (const e of b.edges) if (!edges.has(e.key)) return false;
  return true;
}
