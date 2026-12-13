// CurationGate: the one door writes go through.
//
// submit(input) → decide by policy →
//   apply   : store.batch(ops), status `applied`
//   hold    : stored as `held` until accept() / reject()
//   discard : stored as `discarded`
// A changeset is stored before anything is applied, so a crash between
// decision and apply leaves a `proposed` record, never a silent write.

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { uuidv7 } from 'uuidv7';
import type { GraphKMStore } from '../store/GraphKMStore.js';
import type { BatchOp } from '../store/types.js';
import type { EntityId } from '../ids/branded.js';
import { recomputeTrust, type TrustSignals } from '../trust/index.js';
import { evaluatePolicy, type PolicyContext } from './policy.js';
import type { ChangeSetUndo } from './undo.js';
import { captureAfter, captureBefore, conflicts, undoOps, withIds } from './undo.js';
import { applyOntologyOps, checkOntologyOp, ontologyConflicts, revertOntologyOps } from './ontology-edit.js';
import {
  CHANGESET_KINDS,
  CHANGESET_SOURCES,
  type ChangeSet,
  type ChangeSetInput,
  type ChangeSetStatus,
  type CurationPolicy,
} from './types.js';

const PREFIX = 'changeset';

/**
 * Statuses a person has to see or decided on. These are written to the
 * journal; `applied` is not (the entity carries `metadata.changeset`, which
 * travels in the JSON exports, so the audit trail survives without it).
 */
const JOURNALED: ReadonlySet<ChangeSetStatus> = new Set(['held', 'accepted', 'rejected', 'discarded', 'failed', 'reverted']);

export interface RevertResult {
  reverted: string[];
  /** The changeset it stopped at, and why. */
  failed?: { id: string; error: string };
  /** Members applied before undo existed: not revertible. */
  skipped: string[];
}

export interface RevertOptions {
  /** Back into the review queue (`held`) instead of `reverted` for good. */
  hold?: boolean;
  /** Revert even when a touched entity changed since (that later change is lost). */
  force?: boolean;
}

export interface CurationGateOptions {
  policy: CurationPolicy;
  /**
   * Directory for the durable copy of review-relevant changesets, one JSON
   * file each. The store's LevelDB is a projection that can be rebuilt from
   * the graph exports; without a journal a rebuild loses the review queue.
   * Read back (and merged into the store) on first use.
   */
  journalDir?: string;
  /** Near-duplicate score for rules with `nearDuplicateAbove`. */
  similarity?: PolicyContext['similarity'];
  /** Clock, for tests. */
  now?: () => Date;
  /**
   * Trust on write (P5): after an apply, recompute `metadata.trust` of the
   * entities it put or changed. `false` turns it off; `signalsFor` supplies
   * feedback the gate cannot see (kb_feedback).
   */
  trust?: false | { signalsFor?: (id: string) => TrustSignals | undefined };
  /**
   * Where `ontology` changesets apply (P6): the KB's ontology directory, and
   * how to make the live registry see the edit. Without it, applying one fails.
   */
  ontology?: { dir: string; reload?: () => Promise<void> | void };
}

export interface ListFilter {
  status?: ChangeSetStatus | ChangeSetStatus[];
  source?: string;
  groupId?: string;
  limit?: number;
}

export class CurationGate extends EventEmitter {
  private policy: CurationPolicy;
  private readonly similarity?: PolicyContext['similarity'];
  private readonly now: () => Date;
  private readonly journalDir?: string;
  private readonly trust: CurationGateOptions['trust'];
  private readonly ontology: CurationGateOptions['ontology'];
  private restored: Promise<void> | null = null;

  constructor(
    private readonly store: GraphKMStore,
    opts: CurationGateOptions,
  ) {
    super();
    this.policy = opts.policy;
    this.similarity = opts.similarity;
    this.now = opts.now ?? (() => new Date());
    this.journalDir = opts.journalDir;
    this.trust = opts.trust;
    this.ontology = opts.ontology;
  }

  /**
   * Merge the journal into the store once: a changeset the store lacks, or
   * holds in an older state, is taken from its file. Called before every
   * read and write, so a rebuilt LevelDB gets its review queue back.
   */
  private restore(): Promise<void> {
    if (!this.journalDir) return Promise.resolve();
    if (!this.restored) {
      this.restored = (async () => {
        const dir = this.journalDir!;
        if (!fs.existsSync(dir)) return;
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.json')) continue;
          let cs: ChangeSet;
          try {
            cs = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as ChangeSet;
          } catch (err) {
            process.stderr.write(`[km-core/changesets] journal file ${f} unreadable, skipped: ${err instanceof Error ? err.message : String(err)}\n`);
            continue;
          }
          if (!cs || typeof cs.id !== 'string') continue;
          const have = await this.store.records.getRecord<ChangeSet>(PREFIX, cs.id);
          if (!have || rank(cs) > rank(have)) await this.store.records.putRecord(PREFIX, cs.id, cs);
        }
      })();
    }
    return this.restored;
  }

  get currentPolicy(): CurationPolicy {
    return this.policy;
  }

  /** Swap the policy (e.g. after the YAML file changed). */
  setPolicy(policy: CurationPolicy): void {
    this.policy = policy;
  }

  /** Submit a changeset; returns it with its decision and final status. */
  async submit(input: ChangeSetInput): Promise<ChangeSet> {
    checkInput(input);
    await this.restore();
    const cs: ChangeSet = {
      ...input,
      id: input.id ?? uuidv7(),
      evidence: input.evidence ?? [],
      createdAt: this.now().toISOString(),
      status: 'proposed',
    };
    if (await this.store.records.getRecord<ChangeSet>(PREFIX, cs.id)) {
      throw new Error(`changeset ${cs.id} already exists`);
    }
    await this.save(cs);

    const result = await evaluatePolicy(this.policy, cs, { similarity: this.similarity });
    cs.decision = { ...result, at: this.now().toISOString() };

    if (result.action === 'apply') return this.apply(cs, 'applied');
    cs.status = result.action === 'hold' ? 'held' : 'discarded';
    await this.save(cs);
    this.emit(`changeset:${cs.status}`, cs);
    return cs;
  }

  /** Accept a held changeset: its ops are applied now. */
  async accept(id: string, by: string, note?: string, batch?: string): Promise<ChangeSet> {
    const cs = await this.requireHeld(id);
    cs.review = { by, at: this.now().toISOString(), ...(note ? { note } : {}), ...(batch ? { batch } : {}) };
    return this.apply(cs, 'accepted');
  }

  /** Reject a held changeset: nothing is written to the graph. */
  async reject(id: string, by: string, note?: string): Promise<ChangeSet> {
    const cs = await this.requireHeld(id);
    cs.review = { by, at: this.now().toISOString(), ...(note ? { note } : {}) };
    cs.status = 'rejected';
    await this.save(cs);
    this.emit('changeset:rejected', cs);
    return cs;
  }

  /**
   * Undo an applied or accepted changeset: put back what its ops changed.
   * Refuses when an entity it touched has changed since (unless `force`),
   * and for changesets applied before undo was recorded.
   */
  async revert(id: string, by: string, note?: string, opts: RevertOptions = {}): Promise<ChangeSet> {
    const cs = await this.get(id);
    if (!cs) throw new Error(`changeset ${id} not found`);
    if (cs.status !== 'applied' && cs.status !== 'accepted') throw new Error(`changeset ${id} is ${cs.status}, not applied`);
    if (!cs.undo) throw new Error(`changeset ${id} has no undo record (applied before undo existed)`);
    if (cs.undo.ontology?.length && !this.ontology) throw new Error(`changeset ${id} edited the ontology, but this gate has no ontology directory`);
    if (!opts.force) {
      const changed = [
        ...await conflicts(this.store, cs.undo),
        ...(cs.undo.ontology?.length ? ontologyConflicts(this.ontology!.dir, cs.undo.ontology) : []),
      ];
      if (changed.length) throw new Error(`changeset ${id}: ${changed.length} ${changed.length === 1 ? 'item has' : 'items have'} changed since it was applied (${changed.slice(0, 5).join(', ')}); revert the later change first, or force`);
    }
    const back = undoOps(cs.undo);
    if (back.length) await this.store.batch(back);
    if (cs.undo.ontology?.length) {
      revertOntologyOps(this.ontology!.dir, cs.undo.ontology);
      await this.ontology!.reload?.();
    }
    const hold = opts.hold === true;
    cs.reverts = [...(cs.reverts ?? []), { by, at: this.now().toISOString(), hold, ...(note ? { note } : {}) }];
    cs.status = hold ? 'held' : 'reverted';
    delete cs.undo;
    delete cs.appliedAt;
    await this.save(cs);
    this.emit(`changeset:${cs.status}`, cs);
    return cs;
  }

  /**
   * Revert every applied/accepted changeset of a group, newest first (so each
   * finds the state its own apply left). Stops at the first refusal; what was
   * reverted up to then stays reverted and is reported.
   */
  async revertGroup(groupId: string, by: string, note?: string, opts: RevertOptions = {}): Promise<RevertResult> {
    return this.revertAll(await this.list({ groupId, status: ['applied', 'accepted'] }), by, note, opts);
  }

  /** Revert one bulk accept (the `review.batch` accept-bulk stamped). */
  async revertBatch(batch: string, by: string, note?: string, opts: RevertOptions = {}): Promise<RevertResult> {
    const members = (await this.list({ status: 'accepted' })).filter((cs) => cs.review?.batch === batch);
    return this.revertAll(members, by, note, opts);
  }

  private async revertAll(all: ChangeSet[], by: string, note: string | undefined, opts: RevertOptions): Promise<RevertResult> {
    const members = all
      .sort((a, b) => String(b.appliedAt ?? b.createdAt).localeCompare(String(a.appliedAt ?? a.createdAt)) || b.id.localeCompare(a.id));
    const reverted: string[] = [];
    const skipped = members.filter((cs) => !cs.undo).map((cs) => cs.id);
    for (const cs of members.filter((m) => m.undo)) {
      try {
        await this.revert(cs.id, by, note, opts);
        reverted.push(cs.id);
      } catch (err) {
        return { reverted, failed: { id: cs.id, error: err instanceof Error ? err.message : String(err) }, skipped };
      }
    }
    return { reverted, skipped };
  }

  async get(id: string): Promise<ChangeSet | undefined> {
    await this.restore();
    return this.store.records.getRecord<ChangeSet>(PREFIX, id);
  }

  /** Newest first. */
  async list(filter: ListFilter = {}): Promise<ChangeSet[]> {
    await this.restore();
    const statuses =
      filter.status === undefined ? undefined : Array.isArray(filter.status) ? filter.status : [filter.status];
    const all = await this.store.records.listRecords<ChangeSet>(PREFIX);
    const hits = all.filter(
      (cs) =>
        (!statuses || statuses.includes(cs.status)) &&
        (!filter.source || cs.source === filter.source) &&
        (!filter.groupId || cs.groupId === filter.groupId),
    );
    // UUIDv7 ids sort by creation time; LevelDB returns them ascending.
    hits.reverse();
    return filter.limit ? hits.slice(0, filter.limit) : hits;
  }

  /** Count per status (cheap enough for a health check at our volumes). */
  async counts(): Promise<Record<ChangeSetStatus, number> & { heldOldestAt: string | null }> {
    await this.restore();
    const out = {
      proposed: 0, applied: 0, held: 0, accepted: 0, rejected: 0, discarded: 0, failed: 0, reverted: 0,
      heldOldestAt: null as string | null,
    };
    for (const cs of await this.store.records.listRecords<ChangeSet>(PREFIX)) {
      out[cs.status]++;
      if (cs.status === 'held' && (out.heldOldestAt === null || cs.createdAt < out.heldOldestAt)) {
        out.heldOldestAt = cs.createdAt;
      }
    }
    return out;
  }

  /**
   * Drop applied/accepted/rejected/discarded changesets older than the
   * cutoff (held ones are never compacted). Returns how many were removed.
   */
  async compact(olderThanDays = 90): Promise<number> {
    await this.restore();
    const cutoff = new Date(this.now().getTime() - olderThanDays * 86_400_000).toISOString();
    let removed = 0;
    for (const cs of await this.store.records.listRecords<ChangeSet>(PREFIX)) {
      if (cs.status === 'held' || cs.status === 'proposed') continue;
      if (cs.createdAt < cutoff) {
        await this.store.records.deleteRecord(PREFIX, cs.id);
        if (this.journalDir) fs.rmSync(path.join(this.journalDir, `${cs.id}.json`), { force: true });
        removed++;
      }
    }
    return removed;
  }

  // ------------------------------------------------------------------

  private async apply(cs: ChangeSet, status: 'applied' | 'accepted'): Promise<ChangeSet> {
    try {
      // Ids first, so the undo record (and a re-accept after a revert) names
      // the same entities the store creates.
      cs.ops = withIds(cs.ops);
      const before = await captureBefore(this.store, cs.ops);
      let ontology: ChangeSetUndo['ontology'];
      if (cs.ontologyOps?.length) {
        if (!this.ontology) throw new Error('this gate has no ontology directory; ontology changesets cannot be applied here');
        ontology = applyOntologyOps(this.ontology.dir, cs.ontologyOps);
        await this.ontology.reload?.();
      }
      if (cs.ops.length) await this.store.batch(stampOps(cs));
      if (this.trust !== false) {
        const ids = Object.keys(before.entities);
        const live = (await Promise.all(ids.map((id) => this.store.getEntity(id as EntityId)))).filter(Boolean);
        if (live.length) {
          await recomputeTrust(this.store, {
            ids: live.map((e) => String(e!.id)),
            now: this.now(),
            signalsFor: this.trust?.signalsFor,
          });
        }
      }
      cs.undo = { ...before, after: await captureAfter(this.store, Object.keys(before.entities)), ...(ontology ? { ontology } : {}) };
    } catch (err) {
      cs.status = 'failed';
      cs.error = err instanceof Error ? err.message : String(err);
      await this.save(cs);
      this.emit('changeset:failed', cs);
      return cs;
    }
    cs.status = status;
    cs.appliedAt = this.now().toISOString();
    await this.save(cs);
    this.emit(`changeset:${status}`, cs);
    return cs;
  }

  private async requireHeld(id: string): Promise<ChangeSet> {
    const cs = await this.get(id);
    if (!cs) throw new Error(`changeset ${id} not found`);
    if (cs.status !== 'held') throw new Error(`changeset ${id} is ${cs.status}, not held`);
    return cs;
  }

  private async save(cs: ChangeSet): Promise<void> {
    await this.store.records.putRecord(PREFIX, cs.id, cs);
    if (this.journalDir && JOURNALED.has(cs.status)) {
      fs.mkdirSync(this.journalDir, { recursive: true });
      const file = path.join(this.journalDir, `${cs.id}.json`);
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(cs, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
    }
  }
}

/** How far along a changeset is; a journal copy only replaces an earlier state. */
function rank(cs: ChangeSet): number {
  // Each revert starts a new round (held again, maybe accepted again).
  const round = (cs.reverts?.length ?? 0) * 10;
  if (cs.status === 'proposed') return round;
  if (cs.status === 'held') return round + 1;
  return round + 2 + (cs.review ? 1 : 0);
}

/** Each written entity records the changeset it came from. */
function stampOps(cs: ChangeSet): BatchOp[] {
  return cs.ops.map((op) => {
    if (op.type !== 'putEntity') return op;
    const metadata = { ...(op.entity.metadata ?? {}), changeset: { id: cs.id, source: cs.source } };
    return { ...op, entity: { ...op.entity, metadata } };
  });
}

function checkInput(input: ChangeSetInput): void {
  if (!CHANGESET_SOURCES.includes(input.source)) throw new Error(`unknown changeset source: ${String(input.source)}`);
  if (!CHANGESET_KINDS.includes(input.kind)) throw new Error(`unknown changeset kind: ${String(input.kind)}`);
  if (!Array.isArray(input.ops)) throw new Error('changeset has no ops');
  const onto = input.ontologyOps ?? [];
  if (!Array.isArray(onto)) throw new Error('ontologyOps must be a list');
  if (onto.length && input.kind !== 'ontology') throw new Error('ontologyOps belong to kind ontology');
  onto.forEach(checkOntologyOp);
  if (input.ops.length === 0 && onto.length === 0) throw new Error('changeset has no ops');
  const p = input.provenance;
  if (!p || !p.provider || !p.model || !p.runId || !p.timestamp) {
    throw new Error('changeset needs provenance { provider, model, runId, timestamp }');
  }
  if (typeof input.rationale !== 'string' || input.rationale.trim() === '') {
    throw new Error('changeset needs a rationale');
  }
}
