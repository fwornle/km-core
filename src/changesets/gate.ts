// CurationGate: the one door writes go through.
//
// submit(input) → decide by policy →
//   apply   : store.batch(ops), status `applied`
//   hold    : stored as `held` until accept() / reject()
//   discard : stored as `discarded`
// A changeset is stored before anything is applied, so a crash between
// decision and apply leaves a `proposed` record, never a silent write.

import { EventEmitter } from 'node:events';
import { uuidv7 } from 'uuidv7';
import type { GraphKMStore } from '../store/GraphKMStore.js';
import type { BatchOp } from '../store/types.js';
import { evaluatePolicy, type PolicyContext } from './policy.js';
import {
  CHANGESET_KINDS,
  CHANGESET_SOURCES,
  type ChangeSet,
  type ChangeSetInput,
  type ChangeSetStatus,
  type CurationPolicy,
} from './types.js';

const PREFIX = 'changeset';

export interface CurationGateOptions {
  policy: CurationPolicy;
  /** Near-duplicate score for rules with `nearDuplicateAbove`. */
  similarity?: PolicyContext['similarity'];
  /** Clock, for tests. */
  now?: () => Date;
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

  constructor(
    private readonly store: GraphKMStore,
    opts: CurationGateOptions,
  ) {
    super();
    this.policy = opts.policy;
    this.similarity = opts.similarity;
    this.now = opts.now ?? (() => new Date());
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
  async accept(id: string, by: string, note?: string): Promise<ChangeSet> {
    const cs = await this.requireHeld(id);
    cs.review = { by, at: this.now().toISOString(), ...(note ? { note } : {}) };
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

  async get(id: string): Promise<ChangeSet | undefined> {
    return this.store.records.getRecord<ChangeSet>(PREFIX, id);
  }

  /** Newest first. */
  async list(filter: ListFilter = {}): Promise<ChangeSet[]> {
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
    const out = {
      proposed: 0, applied: 0, held: 0, accepted: 0, rejected: 0, discarded: 0, failed: 0,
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
    const cutoff = new Date(this.now().getTime() - olderThanDays * 86_400_000).toISOString();
    let removed = 0;
    for (const cs of await this.store.records.listRecords<ChangeSet>(PREFIX)) {
      if (cs.status === 'held' || cs.status === 'proposed') continue;
      if (cs.createdAt < cutoff) {
        await this.store.records.deleteRecord(PREFIX, cs.id);
        removed++;
      }
    }
    return removed;
  }

  // ------------------------------------------------------------------

  private async apply(cs: ChangeSet, status: 'applied' | 'accepted'): Promise<ChangeSet> {
    try {
      await this.store.batch(stampOps(cs));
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

  private save(cs: ChangeSet): Promise<void> {
    return this.store.records.putRecord(PREFIX, cs.id, cs);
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
  if (!Array.isArray(input.ops) || input.ops.length === 0) throw new Error('changeset has no ops');
  const p = input.provenance;
  if (!p || !p.provider || !p.model || !p.runId || !p.timestamp) {
    throw new Error('changeset needs provenance { provider, model, runId, timestamp }');
  }
  if (typeof input.rationale !== 'string' || input.rationale.trim() === '') {
    throw new Error('changeset needs a rationale');
  }
}
