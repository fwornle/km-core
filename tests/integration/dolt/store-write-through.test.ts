// GraphKMStore on Dolt: every mutation writes through, one outermost call =
// one transaction (plan Step 3).

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type mysql from 'mysql2/promise';
import { GraphKMStore, StoreReadOnlyError, mintEntityId, type EntityId, type ProvenanceStamp } from '../../../src/index.js';
import type { DoltPersistence } from '../../../src/store/dolt-persistence.js';
import type { SerializedGraph, Entity } from '../../../src/types/entity.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const PROV: ProvenanceStamp = { provider: 'test', model: 'm', runId: 'r', timestamp: '2026-12-01T00:00:00.000Z' };

function seedGraph(n: number): SerializedGraph {
  const nodes = Array.from({ length: n }, (_, i) => {
    const id = mintEntityId();
    return {
      key: id,
      attributes: {
        id, name: `seed-${i}`, entityType: 'Component', layer: 'evidence', description: '',
        createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', metadata: { i },
      } as Entity,
    };
  });
  const edges = nodes.slice(1, 50).map((nd, i) => ({
    key: `e${i}`, source: nodes[0].key, target: nd.key,
    attributes: { from: nodes[0].key, to: nd.key, type: 'contains' } as never,
  }));
  return { attributes: {}, options: { type: 'directed', multi: true, allowSelfLoops: true }, nodes, edges };
}

describe.skipIf(!HAS_DOLT)('GraphKMStore write-through on Dolt', () => {
  let server: DoltTestServer;
  let tmp: string;
  const open: Array<{ store: GraphKMStore; conn?: mysql.Connection }> = [];

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-wt-'));
  }, 30000);
  afterEach(async () => {
    for (const o of open.splice(0)) {
      await o.store.close().catch(() => undefined);
      await o.conn?.end().catch(() => undefined);
    }
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function make(opts: { readOnly?: boolean; database?: string } = {}) {
    const database = opts.database ?? `t_${randomBytes(6).toString('hex')}`;
    const dolt = server.opts(database, { createDatabase: true, readOnly: opts.readOnly });
    const store = new GraphKMStore({ dolt, exportDir: fs.mkdtempSync(path.join(tmp, 'x-')), debounceMs: 0 });
    await store.open();
    const conn = await server.connect(database);
    open.push({ store, conn });
    const backend = (store as unknown as { dolt: DoltPersistence }).dolt;
    const scalar = async (sql: string) => {
      const [rows] = await conn.query(sql);
      return Number(Object.values((rows as Array<Record<string, unknown>>)[0])[0]);
    };
    return { store, conn, backend, database, scalar };
  }

  it('exposes the backend and refuses ambiguous construction', () => {
    expect(() => new GraphKMStore({ exportDir: tmp })).toThrow(/pass exactly one of dbPath \(LevelDB\) or dolt \(Dolt\)/);
    expect(() => new GraphKMStore({ exportDir: tmp, dbPath: path.join(tmp, 'l'), dolt: server.opts('x') })).toThrow(/exactly one/);
    const s = new GraphKMStore({ exportDir: tmp, dolt: server.opts('x', { readOnly: true }) });
    expect(s.backend).toBe('dolt');
    expect(s.readOnly).toBe(true);
  });

  it('one putEntity on a 500-entity store changes exactly one entity row', async () => {
    const { store, conn, scalar } = await make();
    await store.restore(seedGraph(500));
    await conn.query(`CALL DOLT_COMMIT('-a', '-m', 'seed')`);
    expect(await scalar(`SELECT COUNT(*) FROM entities`)).toBe(500);
    await store.putEntity({ name: 'one', entityType: 'Component' }, { provenance: PROV });
    expect(await scalar(`SELECT COUNT(*) FROM DOLT_DIFF('HEAD', 'WORKING', 'entities')`)).toBe(1);
    expect(await scalar(`SELECT COUNT(*) FROM DOLT_DIFF('HEAD', 'WORKING', 'relations')`)).toBe(0);
  });

  it('a batch (3 puts, 2 relations, 1 removal) is one applyChanges', async () => {
    const { store, backend, scalar } = await make();
    const [a, b, c] = [mintEntityId(), mintEntityId(), mintEntityId()];
    const spy = vi.spyOn(backend, 'applyChanges');
    await store.batch([
      { type: 'putEntity', entity: { id: a, name: 'a', entityType: 'Component' } },
      { type: 'putEntity', entity: { id: b, name: 'b', entityType: 'Component' } },
      { type: 'putEntity', entity: { id: c, name: 'c', entityType: 'Component' } },
      { type: 'addRelation', relation: { from: a, to: b, type: 'uses' } },
      { type: 'addRelation', relation: { from: a, to: c, type: 'uses' } },
      { type: 'removeRelation', relation: { from: a, to: c, type: 'uses' } },
    ]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await scalar('SELECT COUNT(*) FROM entities')).toBe(3);
    expect(await scalar('SELECT COUNT(*) FROM relations')).toBe(1);
    expect(await scalar(`SELECT COUNT(*) FROM tombstones WHERE kind = 'relation'`)).toBe(1);
  });

  it('a supersession put is one applyChanges', async () => {
    const { store, backend, scalar } = await make();
    const old = await store.putEntity({ name: 'old', entityType: 'Component' }, { provenance: PROV });
    const spy = vi.spyOn(backend, 'applyChanges');
    const fresh = await store.putEntity({ name: 'new', entityType: 'Component', supersedes: old }, { provenance: PROV });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await scalar(`SELECT COUNT(*) FROM relations WHERE type = 'SUPERSEDED_BY'`)).toBe(1);
    expect(await scalar(`SELECT COUNT(*) FROM entities WHERE id = '${old}' AND valid_until IS NOT NULL`)).toBe(1);
    expect(await scalar(`SELECT COUNT(*) FROM entities WHERE id = '${fresh}'`)).toBe(1);
  });

  it('deleting an entity with 3 relations raises no FK error and leaves a tombstone', async () => {
    const { store, scalar } = await make();
    const hub = await store.putEntity({ name: 'hub', entityType: 'Component' }, { provenance: PROV });
    const xs: EntityId[] = [];
    for (let i = 0; i < 3; i++) xs.push(await store.putEntity({ name: `x${i}`, entityType: 'Component' }, { provenance: PROV }));
    await store.addRelation({ from: hub, to: xs[0], type: 'uses' });
    await store.addRelation({ from: xs[1], to: hub, type: 'uses' });
    await store.addRelation({ from: hub, to: xs[2], type: 'contains' });
    expect(await scalar('SELECT COUNT(*) FROM relations')).toBe(3);
    expect(await store.deleteEntity(hub)).toBe(true);
    expect(await scalar('SELECT COUNT(*) FROM relations')).toBe(0);
    expect(await scalar(`SELECT COUNT(*) FROM entities WHERE id = '${hub}'`)).toBe(0);
    expect(await scalar(`SELECT COUNT(*) FROM tombstones WHERE kind = 'entity' AND \`key\` = '${hub}'`)).toBe(1);
  });

  it('a failed applyChanges rejects the write, reloads memory from Dolt, and the next write succeeds', async () => {
    const { store, backend, scalar } = await make();
    const keep = await store.putEntity({ name: 'keep', entityType: 'Component' }, { provenance: PROV });
    vi.spyOn(backend, 'applyChanges').mockRejectedValueOnce(new Error('injected'));
    const lost = mintEntityId();
    await expect(store.putEntity({ id: lost, name: 'lost', entityType: 'Component' }, { provenance: PROV })).rejects.toThrow('injected');
    expect(await store.getEntity(lost)).toBeUndefined();
    expect(await store.getEntity(keep)).toBeDefined();
    const next = await store.putEntity({ name: 'next', entityType: 'Component' }, { provenance: PROV });
    expect(await scalar(`SELECT COUNT(*) FROM entities WHERE id = '${next}'`)).toBe(1);
    expect(await scalar(`SELECT COUNT(*) FROM entities WHERE id = '${lost}'`)).toBe(0);
  });

  it('a read-only store rejects every mutation with StoreReadOnlyError', async () => {
    const w = await make();
    const id = await w.store.putEntity({ name: 'a', entityType: 'Component' }, { provenance: PROV });
    const { store } = await make({ readOnly: true, database: w.database });
    expect(await store.getEntity(id)).toBeDefined();
    const g = seedGraph(1);
    const attempts: Array<() => Promise<unknown>> = [
      () => store.putEntity({ name: 'b', entityType: 'Component' }, { provenance: PROV }),
      () => store.deleteEntity(id),
      () => store.addRelation({ from: id, to: id, type: 'x' }),
      () => store.removeRelationByKey('nope'),
      () => store.batch([]),
      () => store.mergeAttributes(id, { description: 'x' }),
      () => store.restore(g),
      () => store.reloadSources(),
    ];
    for (const a of attempts) await expect(a()).rejects.toBeInstanceOf(StoreReadOnlyError);
    expect(await w.scalar('SELECT COUNT(*) FROM entities')).toBe(1);
  });

  it('restore is idempotent: the second restore writes 0 rows', async () => {
    const { store, backend } = await make();
    const g = seedGraph(20);
    const spy = vi.spyOn(backend, 'syncGraph');
    await store.restore(g);
    await store.restore(g);
    const [first, second] = await Promise.all(spy.mock.results.map((r) => r.value));
    expect(first.entitiesWritten).toBe(20);
    expect(first.relationsWritten).toBe(19);
    expect(second).toMatchObject({
      entitiesWritten: 0, entitiesDeleted: 0, relationsWritten: 0, relationsDeleted: 0, tombstonesWritten: 0, tombstonesDeleted: 0,
    });
  });

  it('restore carries the payload tombstones into Dolt (expired ones pruned)', async () => {
    const { store, scalar } = await make();
    const g = seedGraph(3);
    const recent = new Date(Date.now() - 86_400_000).toISOString();
    g.attributes = {
      kmTombstones: {
        entities: { gone: { at: recent, meta: { project: 'coding' } }, ancient: { at: '2020-01-01T00:00:00.000Z', meta: {} } },
        relations: { 'a\u0000uses\u0000b': { at: recent, meta: {} } },
      },
    };
    await store.restore(g);
    expect(await scalar(`SELECT COUNT(*) FROM tombstones WHERE kind = 'entity' AND \`key\` = 'gone'`)).toBe(1);
    expect(await scalar(`SELECT COUNT(*) FROM tombstones WHERE kind = 'relation'`)).toBe(1);
    expect(await scalar(`SELECT COUNT(*) FROM tombstones WHERE \`key\` = 'ancient'`)).toBe(0);
    const t = (await store.toSerialized()).attributes?.kmTombstones as { entities: Record<string, unknown> };
    expect(Object.keys(t.entities)).toEqual(['gone']);
  });

  it('two concurrent puts are two separate transactions', async () => {
    const { store, backend, scalar } = await make();
    const spy = vi.spyOn(backend, 'applyChanges');
    await Promise.all([
      store.putEntity({ name: 'p', entityType: 'Component' }, { provenance: PROV }),
      store.putEntity({ name: 'q', entityType: 'Component' }, { provenance: PROV }),
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
    for (const call of spy.mock.calls) expect(call[0].upsertEntities).toHaveLength(1);
    expect(await scalar('SELECT COUNT(*) FROM entities')).toBe(2);
  });

  it('a reopened store sees exactly what was written', async () => {
    const { store, database } = await make();
    const a = await store.putEntity({ name: 'a', entityType: 'Component', metadata: { score: 0.91 } }, { provenance: PROV });
    const b = await store.putEntity({ name: 'b', entityType: 'Component' }, { provenance: PROV });
    await store.addRelation({ from: a, to: b, type: 'uses', metadata: { w: 1 } });
    const before = (await store.getEntity(a))!;
    await store.close();
    const again = new GraphKMStore({ dolt: server.opts(database), exportDir: fs.mkdtempSync(path.join(tmp, 'y-')), debounceMs: 0 });
    await again.open();
    open.push({ store: again });
    expect(await again.getEntity(a)).toEqual(before);
    expect((await again.getEntity(a))!.metadata.score).toBe(0.91);
    expect(await again.findRelations({ from: a })).toEqual([{ from: a, to: b, type: 'uses', metadata: { w: 1 } }]);
  });
});
