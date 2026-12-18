// gatedStore: a GraphKMStore look-alike whose writes go through a gate.
//
// Existing writers call `store.putEntity(...)`, `addRelation`, `deleteEntity`
// and `mergeAttributes` all over the place. Handing them a gated store moves
// every one of those calls behind the curation policy without rewriting the
// writer: each call becomes a one-op changeset; reads pass straight through.
//
// Writes that only make sense together (an entity and the relations that
// hang off it) go into one changeset with `unit()`, so a held proposal is
// held as a whole and an applied one is applied as a whole.
//
// With `gate` null the wrapper is transparent: calls go to the store as
// before. That is how consumers keep the KM_CHANGESETS flag in one place.

import { mintEntityId } from '../ids/mint.js';
import type { GraphKMStore } from '../store/GraphKMStore.js';
import type { BatchOp, PutEntityOpts } from '../store/types.js';
import type { Entity, ProvenanceStamp, Relation } from '../types/entity.js';
import type { EntityId } from '../ids/branded.js';
import type { CurationGate } from './gate.js';
import type { ChangeSet, ChangeSetEvidence, ChangeSetKind, ChangeSetSource } from './types.js';

/** What a writer says about the changes it is about to make. */
export interface ChangeContext {
  source: ChangeSetSource;
  kind?: ChangeSetKind;
  rationale?: string;
  evidence?: ChangeSetEvidence[];
  groupId?: string;
  layer?: string;
  provenance?: Partial<ProvenanceStamp>;
}

type WriteMethods = 'putEntity' | 'addRelation' | 'deleteEntity' | 'mergeAttributes' | 'batch';
/** Versioning calls that would step around the gate. A gated writer cannot
 *  reach them; a migration uses `.raw`. */
const VERSION_METHODS = ['commitVersion', 'restoreToTag', 'revertCommit'] as const;
type VersionMethods = (typeof VERSION_METHODS)[number];

export interface GatedStore extends Omit<GraphKMStore, WriteMethods | VersionMethods> {
  putEntity(entity: Partial<Entity> & { name: string; entityType: string }, opts?: PutEntityOpts): Promise<EntityId>;
  addRelation(relation: Relation, opts?: { allowSelfReference?: boolean; allowDuplicate?: boolean }): Promise<void>;
  deleteEntity(id: EntityId): Promise<boolean>;
  mergeAttributes(id: EntityId, attributes: Partial<Entity>): Promise<void>;
  batch(ops: BatchOp[]): Promise<void>;
  /**
   * Collect the writes `fn` makes into ONE changeset and submit it when `fn`
   * returns. Reads inside `fn` see the store as it was before the unit.
   */
  unit<T>(ctx: Partial<ChangeContext>, fn: (tx: GatedStore) => Promise<T>): Promise<{ result: T; changeset: ChangeSet | null }>;
  /** The last changeset this wrapper submitted (null when ungated). */
  readonly lastChangeset: ChangeSet | null;
  /** The store underneath, for code that must bypass the gate (migrations). */
  readonly raw: GraphKMStore;
  /**
   * The gate writes go through (null when ungated), for a writer that must see
   * what it already proposed — e.g. a consolidator that would otherwise
   * re-synthesize the sources of an insight still held for review.
   */
  readonly gate: CurationGate | null;
}

const KIND_OF: Record<BatchOp['type'], ChangeSetKind> = {
  putEntity: 'add',
  mergeAttributes: 'update',
  addRelation: 'add',
  removeRelation: 'update',
  deleteEntity: 'delete',
};

function kindFor(ops: BatchOp[], ctx: ChangeContext): ChangeSetKind {
  if (ctx.kind) return ctx.kind;
  if (ops.some((o) => o.type === 'deleteEntity')) return 'delete';
  if (ops.some((o) => o.type === 'mergeAttributes' || o.type === 'removeRelation')) return 'update';
  return KIND_OF[ops[0].type];
}

function describe(ops: BatchOp[]): string {
  const counts = new Map<string, number>();
  for (const o of ops) counts.set(o.type, (counts.get(o.type) ?? 0) + 1);
  const names = ops
    .filter((o): o is Extract<BatchOp, { type: 'putEntity' }> => o.type === 'putEntity')
    .map((o) => `"${o.entity.name}"`)
    .slice(0, 3);
  return [...counts].map(([t, n]) => `${n}× ${t}`).join(', ') + (names.length ? `: ${names.join(', ')}` : '');
}

export function gatedStore(
  store: GraphKMStore,
  gate: CurationGate | null,
  context: ChangeContext,
): GatedStore {
  let lastChangeset: ChangeSet | null = null;
  let collecting: BatchOp[] | null = null;

  const provenance = (ctx: ChangeContext): ProvenanceStamp => ({
    provider: ctx.provenance?.provider ?? ctx.source,
    model: ctx.provenance?.model ?? 'none',
    runId: ctx.provenance?.runId ?? 'unknown',
    timestamp: ctx.provenance?.timestamp ?? new Date().toISOString(),
  });

  const submit = async (ops: BatchOp[], ctx: ChangeContext): Promise<ChangeSet> => {
    const cs = await gate!.submit({
      source: ctx.source,
      kind: kindFor(ops, ctx),
      ops,
      provenance: provenance(ctx),
      rationale: ctx.rationale ?? `${ctx.source}: ${describe(ops)}`,
      evidence: ctx.evidence ?? [],
      ...(ctx.groupId ? { groupId: ctx.groupId } : {}),
      ...(ctx.layer ? { layer: ctx.layer } : {}),
    });
    lastChangeset = cs;
    if (cs.status === 'failed') throw new Error(`changeset ${cs.id} failed: ${cs.error}`);
    return cs;
  };

  /** One write: collected inside unit(), else submitted on its own. */
  const write = async (op: BatchOp): Promise<void> => {
    if (collecting) {
      collecting.push(op);
      return;
    }
    await submit([op], context);
  };

  const trusted = (id: unknown): boolean => {
    // The single-call methods accept legacy ids; keep that for every op.
    return typeof id === 'string';
  };

  const overrides = {
    async putEntity(entity: Partial<Entity> & { name: string; entityType: string }, opts?: PutEntityOpts): Promise<EntityId> {
      if (!gate) return store.putEntity(entity, opts);
      // Same contract as the single call: the strict path needs provenance.
      if (opts?.skipOntologyCheck !== true && !opts?.provenance) {
        throw new Error('putEntity requires opts.provenance (D-30): caller MUST supply ProvenanceStamp source');
      }
      const id = (entity.id ?? mintEntityId()) as EntityId;
      await write({
        type: 'putEntity',
        entity: { ...entity, id },
        ...(opts?.skipOntologyCheck === true ? { skipOntologyCheck: true } : { provenance: opts!.provenance }),
      });
      return id;
    },
    async addRelation(relation: Relation, opts?: { allowSelfReference?: boolean; allowDuplicate?: boolean }): Promise<void> {
      if (!gate || opts?.allowSelfReference || opts?.allowDuplicate) {
        // Options the batch op cannot carry: only restore paths use them.
        return store.addRelation(relation, opts);
      }
      await write({ type: 'addRelation', relation, trusted: trusted(relation.from) && trusted(relation.to) });
    },
    async deleteEntity(id: EntityId): Promise<boolean> {
      if (!gate) return store.deleteEntity(id);
      if (!collecting && !(await store.getEntity(id))) return false;
      await write({ type: 'deleteEntity', id, trusted: true });
      return lastChangeset?.status === 'applied' || lastChangeset?.status === 'accepted' || collecting !== null;
    },
    async mergeAttributes(id: EntityId, attributes: Partial<Entity>): Promise<void> {
      if (!gate) return store.mergeAttributes(id, attributes);
      await write({ type: 'mergeAttributes', id, attributes });
    },
    async batch(ops: BatchOp[]): Promise<void> {
      if (!gate) return store.batch(ops);
      if (collecting) {
        collecting.push(...ops);
        return;
      }
      await submit(ops, context);
    },
    async unit<T>(ctx: Partial<ChangeContext>, fn: (tx: GatedStore) => Promise<T>) {
      if (!gate) return { result: await fn(proxy), changeset: null };
      if (collecting) throw new Error('gatedStore.unit() cannot be nested');
      collecting = [];
      let result: T;
      let ops: BatchOp[];
      try {
        result = await fn(proxy);
      } finally {
        ops = collecting;
        collecting = null;
      }
      const changeset = ops.length ? await submit(ops, { ...context, ...ctx } as ChangeContext) : null;
      return { result, changeset };
    },
  };

  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'raw') return store;
      if (prop === 'gate') return gate;
      if (typeof prop === 'string' && (VERSION_METHODS as readonly string[]).includes(prop)) {
        return () => Promise.reject(new Error(`gatedStore: ${prop} is not available behind the curation gate; use .raw (migrations only)`));
      }
      if (prop === 'lastChangeset') return lastChangeset;
      if (typeof prop === 'string' && prop in overrides) return overrides[prop as keyof typeof overrides];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as GatedStore;

  return proxy;
}
