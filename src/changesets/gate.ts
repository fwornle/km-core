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
  type ChangeSetJoin,
  type ChangeSetStatus,
  type CurationPolicy,
  type SourceEditOutcome,
  SOURCE_EDIT_OUTCOME_STATUSES,
} from './types.js';

const PREFIX = 'changeset';
const SETTINGS_PREFIX = 'changeset-settings';

/**
 * A producer's settings, kept with the KB so its viewer can change them
 * (e.g. what accepting a source-alignment finding does). km-core stores the
 * document as given; the producer validates it.
 */
export interface ProducerSettings {
  source: string;
  settings: Record<string, unknown>;
  by: string;
  at: string;
}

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
  /** Evidence count for rules with `evidenceBelow`. */
  evidence?: PolicyContext['evidence'];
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

/** Options for `CurationGate.compact`. */
export interface CompactOptions {
  /** Only drop changesets in these statuses (held/proposed are never dropped). */
  statuses?: ChangeSetStatus[];
  /** Count what would be dropped, change nothing. */
  dryRun?: boolean;
}

export class CurationGate extends EventEmitter {
  private policy: CurationPolicy;
  private readonly similarity?: PolicyContext['similarity'];
  private readonly evidence?: PolicyContext['evidence'];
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
    this.evidence = opts.evidence;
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

  /**
   * Submit a changeset; returns it with its decision and final status.
   *
   * A held entity is invisible until someone accepts it, so writers that
   * follow up on it would go wrong. Two cases are folded into the held
   * changeset instead, and that changeset (status `held`) is returned:
   *   - the submission names an entity only a held changeset adds (a relation
   *     to it, an attribute merge): applied now it would fail and never be
   *     retried, leaving the entity edgeless once accepted;
   *   - the submission is held and proposes an entity a held changeset of the
   *     same source already proposes (same type and name): an upsert cannot
   *     see the held copy, so without this every run stacks another one.
   */
  async submit(input: ChangeSetInput): Promise<ChangeSet> {
    checkInput(input);
    await this.restore();
    const id = input.id ?? uuidv7();
    if (await this.store.records.getRecord<ChangeSet>(PREFIX, id)) {
      throw new Error(`changeset ${id} already exists`);
    }
    const parent = await this.heldAdding(input.ops);
    if (parent) return this.join(parent, { ...input, id }, 'names-held-entity', {});

    const cs: ChangeSet = {
      ...input,
      id,
      evidence: input.evidence ?? [],
      createdAt: this.now().toISOString(),
      status: 'proposed',
    };
    await this.save(cs);

    const result = await evaluatePolicy(this.policy, cs, { similarity: this.similarity, evidence: this.evidence });
    cs.decision = { ...result, at: this.now().toISOString() };

    if (result.action === 'apply') return this.apply(cs, 'applied');
    if (result.action === 'hold') {
      const twin = await this.heldProposingSame(cs);
      if (twin) {
        await this.store.records.deleteRecord(PREFIX, cs.id);
        return this.join(twin.cs, cs, 'same-entity-proposed-again', twin.ids);
      }
    }
    cs.status = result.action === 'hold' ? 'held' : 'discarded';
    await this.save(cs);
    this.emit(`changeset:${cs.status}`, cs);
    return cs;
  }

  /**
   * The held changeset that adds every entity `ops` name but neither put
   * themselves nor find in the store — or null when nothing is missing, or no
   * single held changeset supplies all of it (then the write goes ahead and
   * fails as it would have).
   */
  private async heldAdding(ops: BatchOp[]): Promise<ChangeSet | null> {
    const own = new Set(putIds(ops));
    const missing: string[] = [];
    for (const ref of new Set(referencedIds(ops))) {
      if (own.has(ref)) continue;
      let present = true;
      try {
        present = Boolean(await this.store.getEntity(ref as EntityId));
      } catch {
        // An id the store cannot even parse is not a held entity's.
      }
      if (!present) missing.push(ref);
    }
    if (!missing.length) return null;
    for (const held of await this.list({ status: 'held' })) {
      const supplies = new Set([...putIds(held.ops), ...Object.keys(held.aliases ?? {})]);
      if (missing.every((m) => supplies.has(m))) return held;
    }
    return null;
  }

  /**
   * A held changeset of the same source that already proposes one of the
   * entities `cs` puts (same type, same name), with `cs`'s ids → its ids.
   */
  private async heldProposingSame(cs: ChangeSet): Promise<{ cs: ChangeSet; ids: Record<string, string> } | null> {
    const mine = cs.ops.filter(isPut);
    if (!mine.length || cs.ontologyOps?.length) return null;
    for (const held of await this.list({ status: 'held', source: cs.source })) {
      if (held.id === cs.id || held.ontologyOps?.length) continue;
      const theirs = new Map(held.ops.filter(isPut).map((op) => [entityKey(op), String(op.entity.id)]));
      const ids: Record<string, string> = {};
      for (const op of mine) {
        const kept = theirs.get(entityKey(op));
        if (kept && op.entity.id) ids[String(op.entity.id)] = kept;
      }
      if (Object.keys(ids).length) return { cs: held, ids };
    }
    return null;
  }

  /**
   * Fold `incoming` into the held changeset `target`: its ids renamed to the
   * ids `target` keeps (`ids` plus the aliases `target` already has), a put
   * of an entity `target` already puts replaces that entity's content (newest
   * proposal wins, id kept), every other op appended once.
   */
  private async join(
    target: ChangeSet,
    incoming: ChangeSetInput & { id: string },
    why: ChangeSetJoin['why'],
    ids: Record<string, string>,
  ): Promise<ChangeSet> {
    const aliases = { ...(target.aliases ?? {}), ...ids };
    const ops = withIds(incoming.ops).map((op) => renameIds(op, aliases));
    const merged = [...target.ops];
    const seen = new Set(merged.map(opKey));
    for (const op of ops) {
      if (isPut(op)) {
        const at = merged.findIndex((o) => isPut(o) && String(o.entity.id) === String(op.entity.id));
        if (at !== -1) {
          const prev = merged[at] as Extract<BatchOp, { type: 'putEntity' }>;
          merged[at] = { ...prev, ...op, entity: { ...prev.entity, ...op.entity, id: prev.entity.id } };
          continue;
        }
      }
      const key = opKey(op);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(op);
    }
    const evidence = [...target.evidence];
    for (const e of incoming.evidence ?? []) {
      if (!evidence.some((x) => x.kind === e.kind && x.ref === e.ref)) evidence.push(e);
    }
    target.ops = merged;
    target.evidence = evidence;
    if (Object.keys(aliases).length) target.aliases = aliases;
    target.joined = [
      ...(target.joined ?? []),
      { id: incoming.id, at: this.now().toISOString(), why, rationale: incoming.rationale },
    ];
    await this.save(target);
    this.emit('changeset:joined', target, incoming.id);
    return target;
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
   * Withdraw a held changeset: its producer no longer proposes it (e.g. a
   * source-alignment finding a later run reports as resolved). It becomes
   * `discarded` with who withdrew it and why. Not a review decision, so it
   * does not count as a rejection.
   */
  async withdraw(id: string, by: string, note?: string): Promise<ChangeSet> {
    const cs = await this.requireHeld(id);
    cs.review = { by, at: this.now().toISOString(), ...(note ? { note } : {}) };
    cs.status = 'discarded';
    await this.save(cs);
    this.emit('changeset:withdrawn', cs);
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
    // A versioned store first tries DOLT_REVERT of the changeset's own
    // commit. revertCommit refuses a commit that carries rows outside the
    // changeset (the working set is shared by every writer), and then the
    // recorded undo ops put the state back instead.
    let method: 'dolt-revert' | 'undo-ops' = 'undo-ops';
    let commit: string | undefined;
    if (cs.commit && this.store.versioned) {
      const scope = {
        entities: Object.keys(cs.undo.entities),
        relations: Object.keys(cs.undo.relations).map((k) => {
          const [from, type, to] = k.split('|');
          return { from, type, to };
        }),
      };
      const r = await this.store.revertCommit(cs.commit, scope, cs.source);
      if (r.status === 'reverted') {
        method = 'dolt-revert';
        commit = r.commit;
      } else {
        process.stderr.write(`[km-core/changesets] ${cs.id}: DOLT_REVERT of ${cs.commit} not used (${r.status}${r.reason ? `: ${r.reason}` : ''}); undoing with the recorded ops\n`);
      }
    }
    if (method === 'undo-ops') {
      const back = undoOps(cs.undo);
      if (back.length) await this.store.batch(back);
      if (cs.commit && this.store.versioned) {
        const r = await this.store.commitVersion(`revert: ${changesetCommitMessage(cs)}`, cs.source);
        if (r.committed) commit = r.commit;
      }
    }
    if (cs.undo.ontology?.length) {
      revertOntologyOps(this.ontology!.dir, cs.undo.ontology);
      await this.ontology!.reload?.();
    }
    const hold = opts.hold === true;
    cs.reverts = [...(cs.reverts ?? []), {
      by, at: this.now().toISOString(), hold, ...(note ? { note } : {}),
      ...(this.store.versioned ? { method, ...(commit ? { commit } : {}) } : {}),
    }];
    cs.status = hold ? 'held' : 'reverted';
    delete cs.commit;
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
   * Drop finished changesets created before the cutoff, with their journal
   * files. Held and proposed ones are never compacted, whatever `statuses`
   * says: they are open work. Returns how many were removed (or, with
   * `dryRun`, would be).
   *
   * `statuses` narrows what is dropped — e.g. keep accepted/rejected ones,
   * whose reviews feed trust, and drop only applied/failed/reverted. A
   * dropped changeset can no longer be reverted: its undo record goes too.
   */
  async compact(olderThanDays = 90, opts: CompactOptions = {}): Promise<number> {
    await this.restore();
    const cutoff = new Date(this.now().getTime() - olderThanDays * 86_400_000).toISOString();
    const only = opts.statuses ? new Set<ChangeSetStatus>(opts.statuses) : null;
    let removed = 0;
    for (const cs of await this.store.records.listRecords<ChangeSet>(PREFIX)) {
      if (cs.status === 'held' || cs.status === 'proposed') continue;
      if (only && !only.has(cs.status)) continue;
      if (cs.createdAt < cutoff) {
        if (!opts.dryRun) {
          await this.store.records.deleteRecord(PREFIX, cs.id);
          if (this.journalDir) fs.rmSync(path.join(this.journalDir, `${cs.id}.json`), { force: true });
        }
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
      // A versioned store: commit whatever is pending first, so the
      // changeset's commit holds exactly its own writes.
      const versioned = this.store.versioned && !this.store.readOnly;
      if (versioned) await this.store.commitVersion(`km-core: pending writes before ${cs.id}`, 'km-core');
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
      // One changeset = one commit, authored by its producer (D-11). The
      // changeset record is saved below, AFTER this commit, so it lands in a
      // later one: a DOLT_REVERT of this commit cannot revert its own record.
      if (versioned) {
        const r = await this.store.commitVersion(changesetCommitMessage(cs), cs.source);
        if (r.committed && r.commit) cs.commit = r.commit;
      }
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

  /**
   * Record what carrying out an accepted source-edit changeset did. The
   * applier lives outside the KB; this only keeps its result next to the
   * decision, so the review shows whether the PR / comment / issue exists.
   */
  async recordOutcome(id: string, outcome: Omit<SourceEditOutcome, 'at'> & { at?: string }): Promise<ChangeSet> {
    const cs = await this.get(id);
    if (!cs) throw new Error(`changeset ${id} not found`);
    if (cs.kind !== 'source-edit') throw new Error(`changeset ${id} is kind ${cs.kind}: outcomes belong to source-edit`);
    if (cs.status !== 'accepted') throw new Error(`changeset ${id} is ${cs.status}, not accepted`);
    const n = cs.sourceEdits?.length ?? 0;
    if (!Number.isInteger(outcome.edit) || outcome.edit < -1 || outcome.edit >= n) {
      throw new Error(`outcome edit must be -1 or an index below ${n}`);
    }
    if (!SOURCE_EDIT_OUTCOME_STATUSES.includes(outcome.status)) {
      throw new Error(`outcome status must be one of ${SOURCE_EDIT_OUTCOME_STATUSES.join(', ')}`);
    }
    if (typeof outcome.action !== 'string' || !outcome.action) throw new Error('outcome needs an action');
    const entry: SourceEditOutcome = {
      edit: outcome.edit,
      action: outcome.action,
      status: outcome.status,
      ...(outcome.ref ? { ref: String(outcome.ref) } : {}),
      ...(outcome.error ? { error: String(outcome.error) } : {}),
      by: outcome.by || 'unknown',
      at: outcome.at ?? this.now().toISOString(),
    };
    cs.outcomes = [...(cs.outcomes ?? []), entry];
    await this.save(cs);
    this.emit('changeset:outcome', cs, entry);
    return cs;
  }

  /** A producer's settings document, or undefined when none was saved. */
  async getSettings(source: string): Promise<ProducerSettings | undefined> {
    const have = await this.store.records.getRecord<ProducerSettings>(SETTINGS_PREFIX, source);
    if (have) return have;
    const file = this.settingsFile(source);
    if (!file || !fs.existsSync(file)) return undefined;
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as ProducerSettings;
      await this.store.records.putRecord(SETTINGS_PREFIX, source, doc);
      return doc;
    } catch (err) {
      process.stderr.write(`[km-core/changesets] settings file for ${source} unreadable, ignored: ${err instanceof Error ? err.message : String(err)}\n`);
      return undefined;
    }
  }

  /** Replace a producer's settings document (journaled like a decision). */
  async setSettings(source: string, settings: Record<string, unknown>, by: string): Promise<ProducerSettings> {
    if (!CHANGESET_SOURCES.includes(source as (typeof CHANGESET_SOURCES)[number])) throw new Error(`unknown changeset source: ${source}`);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings must be an object');
    const doc: ProducerSettings = { source, settings, by: by || 'unknown', at: this.now().toISOString() };
    await this.store.records.putRecord(SETTINGS_PREFIX, source, doc);
    const file = this.settingsFile(source);
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
    }
    this.emit('changeset:settings', doc);
    return doc;
  }

  private settingsFile(source: string): string | null {
    return this.journalDir ? path.join(this.journalDir, 'settings', `${source}.json`) : null;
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
  // Each recorded outcome is a later state of the same decision.
  return round + 2 + (cs.review ? 1 : 0) + (cs.outcomes?.length ?? 0) / 1000;
}

type PutOp = Extract<BatchOp, { type: 'putEntity' }>;

const isPut = (op: BatchOp): op is PutOp => op.type === 'putEntity';

/** Entity ids the ops create. */
function putIds(ops: BatchOp[]): string[] {
  return ops.filter(isPut).map((op) => String(op.entity.id ?? '')).filter(Boolean);
}

/** Entity ids the ops need to exist already. */
function referencedIds(ops: BatchOp[]): string[] {
  const out: string[] = [];
  for (const op of ops) {
    if (op.type === 'addRelation' || op.type === 'removeRelation') out.push(String(op.relation.from), String(op.relation.to));
    else if (op.type === 'mergeAttributes' || op.type === 'deleteEntity') out.push(String(op.id));
  }
  return out;
}

/** "The same entity", across proposals: type plus name, case and spacing aside. */
function entityKey(op: PutOp): string {
  return `${op.entity.entityType}\u0000${op.entity.name.trim().replace(/\s+/g, ' ').toLowerCase()}`;
}

function renameIds(op: BatchOp, map: Record<string, string>): BatchOp {
  const r = (id: unknown) => (map[String(id)] ?? id) as EntityId;
  switch (op.type) {
    case 'putEntity': return op.entity.id ? { ...op, entity: { ...op.entity, id: r(op.entity.id) } } : op;
    case 'addRelation':
    case 'removeRelation': return { ...op, relation: { ...op.relation, from: r(op.relation.from), to: r(op.relation.to) } };
    case 'mergeAttributes':
    case 'deleteEntity': return { ...op, id: r(op.id) };
    default: return op;
  }
}

/** Identity of an op for "already in the changeset". */
function opKey(op: BatchOp): string {
  switch (op.type) {
    case 'addRelation':
    case 'removeRelation': return `${op.type}:${op.relation.from}:${op.relation.type}:${op.relation.to}`;
    case 'deleteEntity': return `deleteEntity:${op.id}`;
    default: return `${op.type}:${JSON.stringify(op)}`;
  }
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
  const edits = input.sourceEdits ?? [];
  if (!Array.isArray(edits)) throw new Error('sourceEdits must be a list');
  if (edits.length && input.kind !== 'source-edit') throw new Error('sourceEdits belong to kind source-edit');
  if (input.kind === 'source-edit') {
    if (input.ops.length || onto.length) throw new Error('a source-edit changeset changes no graph: ops and ontologyOps must be empty');
    if (!input.finding && edits.length === 0) throw new Error('a source-edit changeset needs sourceEdits or a finding');
    for (const e of edits) {
      if (!e?.target?.kind || !e.target.source || !e.target.itemId) throw new Error('sourceEdit needs target { kind, source, itemId }');
      if (typeof e.current !== 'string' || typeof e.proposed !== 'string' || typeof e.action !== 'string') {
        throw new Error('sourceEdit needs current, proposed and action strings');
      }
    }
  } else if (input.ops.length === 0 && onto.length === 0) throw new Error('changeset has no ops');
  const p = input.provenance;
  if (!p || !p.provider || !p.model || !p.runId || !p.timestamp) {
    throw new Error('changeset needs provenance { provider, model, runId, timestamp }');
  }
  if (typeof input.rationale !== 'string' || input.rationale.trim() === '') {
    throw new Error('changeset needs a rationale');
  }
}

/**
 * The Dolt commit message of a changeset: `<kind>: <first line of the
 * rationale, ≤72 chars> [<id>]`. ChangeSet has no title, so it is derived.
 */
export function changesetCommitMessage(cs: Pick<ChangeSet, 'kind' | 'rationale' | 'id'>): string {
  const first = String(cs.rationale ?? '').split('\n')[0].trim();
  const title = first.length > 72 ? `${first.slice(0, 71).trimEnd()}…` : first;
  return `${cs.kind}: ${title || '(no rationale)'} [${cs.id}]`;
}
