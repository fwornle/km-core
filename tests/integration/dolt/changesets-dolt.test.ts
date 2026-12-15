// Changesets as Dolt commits (plan Step 5): one changeset = one commit,
// authored by its producer; revert by DOLT_REVERT when the commit holds only
// the changeset's rows, else by the recorded undo ops.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type mysql from 'mysql2/promise';
import { GraphKMStore, mintEntityId, type ProvenanceStamp } from '../../../src/index.js';
import { CurationGate, changesetCommitMessage, gatedStore, validatePolicy, type ChangeSetInput } from '../../../src/changesets/index.js';
import type { DoltStoreOptions } from '../../../src/store/dolt-persistence.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const PROV: ProvenanceStamp = { provider: 'test', model: 'm', runId: 'r', timestamp: '2026-12-01T00:00:00.000Z' };
const POLICY = validatePolicy({
  kb: 'coding',
  rules: [
    { source: 'observation', kind: 'add', action: 'apply' },
    { source: 'wave-analysis', layer: ['L0', 'L1', 'L2'], action: 'hold' },
    { source: ['migration', 'human'], action: 'apply' },
  ],
});

describe.skipIf(!HAS_DOLT)('changesets on Dolt', () => {
  let server: DoltTestServer;
  let tmp: string;
  const cleanup: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-cs-'));
  }, 30000);
  afterEach(async () => {
    for (const c of cleanup.splice(0).reverse()) await c().catch(() => undefined);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function openStore(database: string, extra: Partial<DoltStoreOptions> = {}) {
    const store = new GraphKMStore({
      dolt: server.opts(database, { createDatabase: true, ...extra }),
      exportDir: fs.mkdtempSync(path.join(tmp, 'x-')),
      debounceMs: 0,
    });
    await store.open();
    cleanup.push(() => store.close());
    return store;
  }

  async function setup(extra: Partial<DoltStoreOptions> = {}) {
    const database = `t_${randomBytes(6).toString('hex')}`;
    const store = await openStore(database, extra);
    const gate = new CurationGate(store, { policy: POLICY, trust: false });
    const conn: mysql.Connection = await server.connect(database);
    cleanup.push(() => conn.end());
    const q = async (sql: string, p: unknown[] = []) => (await conn.query(sql, p))[0] as Array<Record<string, unknown>>;
    return { database, store, gate, q };
  }

  function twoAndOne(rationale = 'Two related components found in the session\nsecond line is not part of the title'): { input: ChangeSetInput; a: string; b: string } {
    const a = mintEntityId();
    const b = mintEntityId();
    return {
      a, b,
      input: {
        source: 'wave-analysis', kind: 'add', layer: 'L1', provenance: PROV, rationale, evidence: [],
        ops: [
          { type: 'putEntity', entity: { id: a, name: 'A', entityType: 'Component' } },
          { type: 'putEntity', entity: { id: b, name: 'B', entityType: 'Component' } },
          { type: 'addRelation', relation: { from: a, to: b, type: 'uses' } },
        ],
      } as ChangeSetInput,
    };
  }

  it('an accepted changeset makes exactly one commit, with the derived message and the producer as author', async () => {
    const { store, gate, q } = await setup();
    const { input, a, b } = twoAndOne();
    const held = await gate.submit(input);
    expect(held.status).toBe('held');
    const cs = await gate.accept(held.id, 'reviewer');
    expect(cs.status).toBe('accepted');
    const msg = changesetCommitMessage(cs);
    expect(msg).toBe(`add: Two related components found in the session [${cs.id}]`);
    const mine = await q('SELECT commit_hash, committer, email FROM dolt_log WHERE message = ?', [msg]);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ committer: 'wave-analysis', email: 'wave-analysis@km-core', commit_hash: cs.commit });
    // the commit holds exactly the changeset's rows: 2 entities, 1 relation, no record
    const touched = await (store as unknown as { dolt: { commitTouches: (h: string) => Promise<{ entities: string[]; relations: unknown[]; records: number }> } }).dolt.commitTouches(cs.commit!);
    expect(touched.entities.sort()).toEqual([a, b].sort());
    expect(touched.relations).toHaveLength(1);
    expect(touched.records).toBe(0);
    // and cs.commit is persisted in the record
    expect((await gate.get(cs.id))!.commit).toBe(cs.commit);
    expect((await store.records.getRecord<{ commit?: string }>('changeset', cs.id))!.commit).toBe(cs.commit);
  });

  it('revert makes a Revert commit and removes the rows', async () => {
    const { store, gate, q } = await setup();
    const { input, a, b } = twoAndOne();
    const cs = await gate.accept((await gate.submit(input)).id, 'reviewer');
    const back = await gate.revert(cs.id, 'reviewer', 'wrong');
    expect(back.status).toBe('reverted');
    expect(back.reverts!.at(-1)).toMatchObject({ method: 'dolt-revert' });
    expect(back.commit).toBeUndefined();
    expect(await store.getEntity(a as never)).toBeUndefined();
    expect(await store.getEntity(b as never)).toBeUndefined();
    expect(await q('SELECT * FROM entities')).toEqual([]);
    expect(await q('SELECT * FROM relations')).toEqual([]);
    const head = await q('SELECT commit_hash, message, committer FROM dolt_log WHERE message LIKE ? ', ['Revert %']);
    expect(head).toHaveLength(1);
    expect(head[0].commit_hash).toBe(back.reverts!.at(-1)!.commit);
    expect(String(head[0].message)).toContain(cs.id);
  });

  it('the undo fingerprint holds after a reopen: no false conflict from key order', async () => {
    const { database, store, gate } = await setup();
    const { input, a } = twoAndOne();
    const cs = await gate.accept((await gate.submit(input)).id, 'reviewer');
    await store.close();
    const again = await openStore(database);
    const gate2 = new CurationGate(again, { policy: POLICY, trust: false });
    const back = await gate2.revert(cs.id, 'reviewer'); // no force
    expect(back.status).toBe('reverted');
    expect(await again.getEntity(a as never)).toBeUndefined();
  });

  it('a commit that carries another writer\'s row falls back to undo-ops and still commits', async () => {
    const { database, store, gate, q } = await setup();
    const other = await openStore(database, { commitDebounceMs: 60_000 });
    const intruder = mintEntityId();
    // Another process writes into the shared working set while the
    // changeset is being applied: its row ends up in the changeset commit.
    const realBatch = store.batch.bind(store);
    vi.spyOn(store, 'batch').mockImplementationOnce(async (ops) => {
      await realBatch(ops);
      await other.putEntity({ id: intruder, name: 'intruder', entityType: 'Component' }, { skipOntologyCheck: true });
    });
    const { input, a } = twoAndOne();
    const cs = await gate.accept((await gate.submit(input)).id, 'reviewer');
    expect(cs.commit).toBeDefined();
    const back = await gate.revert(cs.id, 'reviewer');
    expect(back.reverts!.at(-1)).toMatchObject({ method: 'undo-ops' });
    expect(back.reverts!.at(-1)!.commit).toMatch(/^[0-9a-v]{32}$/);
    expect(await store.getEntity(a as never)).toBeUndefined();
    expect((await q('SELECT id FROM entities')).map((r) => r.id)).toEqual([intruder]); // the other writer's row stays
    const log = await q('SELECT message, committer FROM dolt_log WHERE message LIKE ?', ['revert: %']);
    expect(log).toEqual([{ message: `revert: ${changesetCommitMessage(cs)}`, committer: 'wave-analysis' }]);
  });

  it('a changeset without a commit (older, or LevelDB) reverts via undo-ops', async () => {
    const { store, gate } = await setup();
    const { input, a } = twoAndOne();
    const cs = await gate.accept((await gate.submit(input)).id, 'reviewer');
    const rec = (await store.records.getRecord<Record<string, unknown>>('changeset', cs.id))!;
    delete rec.commit;
    await store.records.putRecord('changeset', cs.id, rec);
    const back = await gate.revert(cs.id, 'reviewer');
    expect(back.reverts!.at(-1)).toMatchObject({ method: 'undo-ops' });
    expect(back.reverts!.at(-1)!.commit).toBeUndefined();
    expect(await store.getEntity(a as never)).toBeUndefined();
  });

  it('a direct write just before an apply lands in its own pre-flush commit', async () => {
    const { store, gate, q } = await setup({ commitDebounceMs: 60_000 });
    const direct = await store.putEntity({ name: 'direct', entityType: 'Component' }, { provenance: PROV });
    const x = mintEntityId();
    const cs = await gate.submit({
      source: 'observation', kind: 'add', provenance: PROV, rationale: 'observed x', evidence: [],
      ops: [{ type: 'putEntity', entity: { id: x, name: 'x', entityType: 'Insight' } }],
    } as ChangeSetInput);
    expect(cs.status).toBe('applied');
    const dolt = (store as unknown as { dolt: { commitTouches: (h: string) => Promise<{ entities: string[] }> } }).dolt;
    const pre = await q('SELECT commit_hash FROM dolt_log WHERE message = ?', [`km-core: pending writes before ${cs.id}`]);
    expect(pre).toHaveLength(1);
    expect((await dolt.commitTouches(String(pre[0].commit_hash))).entities).toEqual([direct]);
    expect((await dolt.commitTouches(cs.commit!)).entities).toEqual([x]);
  });

  it('a gated store cannot reach the versioning calls; .raw can', async () => {
    const { store, gate } = await setup();
    const g = gatedStore(store, gate, { source: 'agent' });
    const anyG = g as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    await expect(anyG.commitVersion('x')).rejects.toThrow(/not available behind the curation gate/);
    await expect(anyG.restoreToTag('snapshot/x-2026-12-01T00-00-00.000Z')).rejects.toThrow(/not available/);
    await expect(anyG.revertCommit('a'.repeat(32), { entities: [], relations: [] })).rejects.toThrow(/not available/);
    expect(await g.raw.commitVersion('raw is fine')).toEqual(expect.objectContaining({ committed: expect.any(Boolean) }));
  });
});
