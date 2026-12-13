// Undo for applied changesets (KM roadmap P4: the evaluation gate holds a
// whole wave-analysis run or bulk accept AFTER it was applied, by reverting
// it to `held`).
//
// Before the gate applies a changeset it records the state every op is about
// to change: each touched entity as it was (or that it did not exist), each
// touched relation (and every edge of an entity the changeset deletes, since
// dropping a node drops its edges). After applying, it fingerprints the
// touched entities. A revert restores the recorded state, but only while the
// entities still carry those fingerprints: a later write to the same entity
// would otherwise be silently thrown away.

import { createHash } from 'node:crypto';
import { uuidv7 } from 'uuidv7';
import type { GraphKMStore } from '../store/GraphKMStore.js';
import type { BatchOp } from '../store/types.js';
import type { Entity, Relation } from '../types/entity.js';
import type { EntityId } from '../ids/branded.js';
import type { OntologyUndoEntry } from './ontology-edit.js';

export interface ChangeSetUndo {
  /** Entities as they were before the apply (`null` = did not exist). */
  entities: Record<string, Entity | null>;
  /** Relations by `from|type|to`, as they were (`null` = did not exist). */
  relations: Record<string, Relation | null>;
  /** Fingerprints of the touched entities right after the apply (`null` = absent). */
  after: Record<string, string | null>;
  /** Ontology classes the apply changed (kind `ontology`). */
  ontology?: OntologyUndoEntry[];
}

const relKey = (r: { from: unknown; type: string; to: unknown }) => `${String(r.from)}|${r.type}|${String(r.to)}`;

/** Bookkeeping a write or a restore stamps by itself; not part of what changed. */
const VOLATILE = new Set(['updatedAt', 'lastConfirmedBy', 'confirmationCount', 'lastConfirmedAt']);
// `trust` and `decayBreakdown` are derived (recomputed nightly, written past
// the gate): a recompute must not make an applied changeset unrevertable.
const VOLATILE_META = new Set(['changeset', 'provenance', 'trust', 'decayBreakdown']);

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** What an entity says, without the stamps every write changes. */
export function fingerprint(e: Entity | undefined | null): string | null {
  if (!e) return null;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) if (!VOLATILE.has(k)) rest[k] = v;
  const meta = (e.metadata ?? {}) as Record<string, unknown>;
  rest.metadata = Object.fromEntries(Object.entries(meta).filter(([k]) => !VOLATILE_META.has(k)));
  return createHash('sha256').update(stable(rest)).digest('hex').slice(0, 32);
}

/** Give every id-less put an id now, so the changeset (and its undo) can name it. */
export function withIds(ops: BatchOp[]): BatchOp[] {
  return ops.map((op) => (op.type === 'putEntity' && !op.entity.id
    ? { ...op, entity: { ...op.entity, id: uuidv7() as unknown as EntityId } }
    : op));
}

const touchedEntityIds = (ops: BatchOp[]): string[] => {
  const ids = new Set<string>();
  for (const op of ops) {
    if (op.type === 'putEntity' && op.entity.id) ids.add(String(op.entity.id));
    else if (op.type === 'deleteEntity' || op.type === 'mergeAttributes') ids.add(String(op.id));
  }
  return [...ids];
};

/** The state `ops` are about to change. Call right before applying them. */
export async function captureBefore(store: GraphKMStore, ops: BatchOp[]): Promise<Omit<ChangeSetUndo, 'after'>> {
  const entities: Record<string, Entity | null> = {};
  for (const id of touchedEntityIds(ops)) {
    const e = await store.getEntity(id as EntityId);
    entities[id] = e ? structuredClone(e) : null;
  }
  const relations: Record<string, Relation | null> = {};
  const note = (r: Relation | null, key: string) => { if (!(key in relations)) relations[key] = r ? structuredClone(r) : null; };
  for (const op of ops) {
    if (op.type === 'addRelation' || op.type === 'removeRelation') {
      const [hit] = await store.findRelations({ from: op.relation.from, to: op.relation.to, type: op.relation.type });
      note(hit ?? null, relKey(op.relation));
    } else if (op.type === 'deleteEntity' && entities[String(op.id)]) {
      for (const r of [...await store.findRelations({ from: op.id }), ...await store.findRelations({ to: op.id })]) note(r, relKey(r));
    }
  }
  return { entities, relations };
}

/** Fingerprints of the touched entities now. Call right after applying. */
export async function captureAfter(store: GraphKMStore, entityIds: string[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const id of entityIds) out[id] = fingerprint(await store.getEntity(id as EntityId));
  return out;
}

/** Entities changed since the apply (a later write the revert would discard). */
export async function conflicts(store: GraphKMStore, undo: ChangeSetUndo): Promise<string[]> {
  const out: string[] = [];
  for (const [id, fp] of Object.entries(undo.after)) {
    if (fingerprint(await store.getEntity(id as EntityId)) !== fp) out.push(id);
  }
  return out;
}

/**
 * Ops that put the recorded state back: drop relations and entities the
 * changeset created, restore the entities it changed or deleted, then the
 * relations it removed (including the edges a delete took with it).
 */
export function undoOps(undo: ChangeSetUndo): BatchOp[] {
  const ops: BatchOp[] = [];
  for (const [key, before] of Object.entries(undo.relations)) {
    if (before) continue;
    const [from, type, to] = key.split('|');
    ops.push({ type: 'removeRelation', relation: { from, type, to } as unknown as Relation, trusted: true });
  }
  for (const [id, before] of Object.entries(undo.entities)) {
    if (!before) ops.push({ type: 'deleteEntity', id: id as EntityId, trusted: true });
  }
  for (const before of Object.values(undo.entities)) {
    if (before) ops.push({ type: 'putEntity', entity: before, skipOntologyCheck: true });
  }
  for (const before of Object.values(undo.relations)) {
    if (before) ops.push({ type: 'addRelation', relation: before, trusted: true });
  }
  return ops;
}
