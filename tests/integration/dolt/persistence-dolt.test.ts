// DoltPersistence against a real dolt sql-server (plan Step 1).

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DoltPersistence } from '../../../src/store/dolt-persistence.js';
import { canonicalJson } from '../../../src/store/dolt-schema.js';
import { relationKey } from '../../../src/store/merge.js';
import type { Entity, SerializedGraph } from '../../../src/types/entity.js';
import { HAS_DOLT, createTestDatabase, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const A = '019e0000-0000-7000-8000-00000000000a';
const B = '019e0000-0000-7000-8000-00000000000b';
const C = '019e0000-0000-7000-8000-00000000000c';

function entity(id: string, extra: Record<string, unknown> = {}): Entity {
  return {
    id,
    name: `E-${id.slice(-1)}`,
    entityType: 'Concept',
    layer: 'pattern',
    description: 'd',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    metadata: {},
    ...extra,
  } as Entity;
}

function graph(nodes: Entity[], edges: Array<{ from: string; type: string; to: string; extra?: Record<string, unknown> }> = []): SerializedGraph {
  return {
    attributes: {},
    options: { type: 'directed', multi: true, allowSelfLoops: true },
    nodes: nodes.map((n) => ({ key: n.id, attributes: n })),
    edges: edges.map((e, i) => ({
      key: `geid_${i}`,
      source: e.from,
      target: e.to,
      attributes: { from: e.from, to: e.to, type: e.type, ...(e.extra ?? {}) } as never,
    })),
  };
}

describe.skipIf(!HAS_DOLT)('DoltPersistence (real dolt sql-server)', () => {
  let server: DoltTestServer;
  let tmp: string;
  const quiet = () => {
    const w = process.stderr.write.bind(process.stderr);
    const lines: string[] = [];
    process.stderr.write = ((s: string) => { lines.push(String(s)); return true; }) as typeof process.stderr.write;
    return { lines, restore: () => { process.stderr.write = w; } };
  };

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-dolt-exports-'));
  }, 30000);
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function fresh(opts: { readOnly?: boolean; exportDir?: string } = {}) {
    const db = await createTestDatabase(server, false);
    const exportDir = opts.exportDir ?? fs.mkdtempSync(path.join(tmp, 'x-'));
    const p = new DoltPersistence(server.opts(db.name, { createDatabase: true }), exportDir);
    return { db, p, exportDir };
  }

  it('two hydrates on an empty database leave exactly one schema commit', async () => {
    const { db, p, exportDir } = await fresh();
    const q = quiet();
    try {
      expect(await p.hydrate()).toBeNull();
      await p.close();
      const p2 = new DoltPersistence(server.opts(db.name), exportDir);
      await p2.hydrate();
      await p2.close();
    } finally {
      q.restore();
    }
    expect(q.lines.filter((l) => l.startsWith('[km-core/dolt] hydrate:'))).toHaveLength(2);
    const c = await server.connect(db.name);
    const [rows] = await c.query(`SELECT COUNT(*) AS n FROM dolt_log WHERE message = 'km-core: schema'`);
    await c.end();
    expect(Number((rows as Array<{ n: number }>)[0].n)).toBe(1);
    await db.drop();
  });

  it('a relation to a missing entity rejects and rolls the whole transaction back', async () => {
    const { db, p } = await fresh();
    await p.connect();
    await expect(
      p.applyChanges({
        upsertEntities: [{ key: A, attributes: entity(A) }],
        upsertRelations: [{ from: A, type: 'uses', to: C, attributes: { from: A, to: C, type: 'uses' } as never }],
      }),
    ).rejects.toThrow(/foreign key/i);
    const g = await p.readGraph();
    expect(g.nodes).toHaveLength(0);
    expect(g.edges).toHaveLength(0);
    // and a following write still works
    await p.applyChanges({ upsertEntities: [{ key: A, attributes: entity(A) }] });
    expect((await p.readGraph()).nodes).toHaveLength(1);
    await p.close();
    await db.drop();
  });

  it('round-trips entity and relation attributes losslessly', async () => {
    const { db, p } = await fresh();
    await p.connect();
    const a = entity(A, {
      createdBy: { provider: 'anthropic', model: 'm', runId: 'r1', timestamp: '2026-12-01T00:00:00.000Z' },
      legacyId: { system: 'B', id: 'old-1' },
      embedding: [],
      validUntil: null,
      someUnknownAttr: { nested: [1, 2, { x: true }] },
      metadata: { score: 0.91, big: 12345678901, flag: false, s: '0.5' },
    });
    const b = entity(B, { embedding: [0.25, -1.5, 3], role: 'hub', enrichedContext: 'ctx' });
    await p.replaceAll(
      graph([a, b], [{ from: A, type: 'uses', to: B, extra: { validUntil: '2026-12-31T00:00:00.000Z', weirdAttr: 7, metadata: { w: 0.33 } } }]),
    );
    const back = await p.readGraph();
    const ea = back.nodes.find((n) => n.key === A)!.attributes as unknown as Record<string, unknown>;
    expect(canonicalJson(ea)).toBe(canonicalJson(a));
    expect(typeof (ea.metadata as Record<string, unknown>).score).toBe('number');
    expect((ea.metadata as Record<string, unknown>).score).toBe(0.91);
    expect(ea.embedding).toEqual([]);
    expect('validUntil' in ea && ea.validUntil === null).toBe(true);
    expect(Object.values(ea).includes(undefined)).toBe(false);
    const eb = back.nodes.find((n) => n.key === B)!.attributes;
    expect(canonicalJson(eb)).toBe(canonicalJson(b));
    expect(back.edges).toHaveLength(1);
    const r = back.edges[0];
    expect(r.key).toBe(relationKey(A, 'uses', B));
    expect(canonicalJson(r.attributes)).toBe(
      canonicalJson({ from: A, to: B, type: 'uses', validUntil: '2026-12-31T00:00:00.000Z', weirdAttr: 7, metadata: { w: 0.33 } }),
    );
    expect(typeof (r.attributes.metadata as Record<string, unknown>).w).toBe('number');
    await p.close();
    await db.drop();
  });

  it('records round-trip, and the graph prefix is reserved', async () => {
    const { db, p } = await fresh();
    await p.putRecord('changeset', 'b', { id: 'b', n: 2 });
    await p.putRecord('changeset', 'a', { id: 'a', n: 1.5 });
    await p.putRecord('other', 'x', 'just a string');
    expect(await p.getRecord('changeset', 'a')).toEqual({ id: 'a', n: 1.5 });
    expect(await p.getRecord('changeset', 'missing')).toBeUndefined();
    expect(await p.listRecords('changeset')).toEqual([{ id: 'a', n: 1.5 }, { id: 'b', n: 2 }]);
    expect(await p.getRecord('other', 'x')).toBe('just a string');
    await p.deleteRecord('changeset', 'a');
    expect(await p.listRecords('changeset')).toEqual([{ id: 'b', n: 2 }]);
    await expect(p.putRecord('graph', 'x', 1)).rejects.toThrow("record prefix 'graph' is reserved");
    await expect(p.getRecord('graph', 'x')).rejects.toThrow("record prefix 'graph' is reserved");
    await p.close();
    await db.drop();
  });

  it('tombstones survive a round trip in the merge.ts shape', async () => {
    const { db, p } = await fresh();
    const g = graph([entity(A)]);
    g.attributes.kmTombstones = {
      entities: { [B]: { at: '2026-12-02T00:00:00.000Z', meta: { project: 'coding' } } },
      relations: { [relationKey(A, 'uses', C)]: { at: '2026-12-03T00:00:00.000Z' } },
    };
    await p.replaceAll(g);
    const back = await p.readGraph();
    expect(back.attributes.kmTombstones).toEqual(g.attributes.kmTombstones);
    await p.close();
    await db.drop();
  });

  it('imports the JSON exports once; a second hydrate imports 0 rows', async () => {
    const { db, p, exportDir } = await fresh();
    const g = graph([entity(A, { metadata: { score: 0.5 } }), entity(B)], [{ from: A, type: 'uses', to: B }]);
    fs.writeFileSync(path.join(exportDir, 'general.json'), JSON.stringify(g));
    const q = quiet();
    let second: DoltPersistence | null = null;
    try {
      const merged = await p.hydrate();
      expect(merged?.nodes).toHaveLength(2);
      expect(p.lastSync).toMatchObject({ entitiesWritten: 2, relationsWritten: 1 });
      await p.close();
      second = new DoltPersistence(server.opts(db.name), exportDir);
      await second.hydrate();
    } finally {
      q.restore();
    }
    expect(second!.lastSync).toMatchObject({
      entitiesWritten: 0, entitiesDeleted: 0, relationsWritten: 0, relationsDeleted: 0, tombstonesWritten: 0, tombstonesDeleted: 0,
    });
    const c = await server.connect(db.name);
    const [rows] = await c.query(`SELECT message FROM dolt_log WHERE message LIKE 'km-core: import%'`);
    const [status] = await c.query('SELECT * FROM dolt_status');
    await c.end();
    expect((rows as Array<{ message: string }>).map((r) => r.message)).toEqual([
      'km-core: import JSON exports (2 entities, 1 relations)',
    ]);
    expect(status).toEqual([]);
    await second!.close();
    await db.drop();
  });

  it('replaceAll leaves records untouched', async () => {
    const { db, p } = await fresh();
    await p.putRecord('changeset', 'k', { keep: true });
    await p.replaceAll(graph([entity(A), entity(B)], [{ from: A, type: 'uses', to: B }]));
    await p.replaceAll(graph([entity(C)]));
    expect(await p.getRecord('changeset', 'k')).toEqual({ keep: true });
    const g = await p.readGraph();
    expect(g.nodes.map((n) => n.key)).toEqual([C]);
    expect(g.edges).toEqual([]);
    await p.close();
    await db.drop();
  });

  it('a read-only store rejects writes and imports nothing', async () => {
    const { db, p, exportDir } = await fresh();
    await p.connect(); // creates database + schema
    await p.close();
    fs.writeFileSync(path.join(exportDir, 'general.json'), JSON.stringify(graph([entity(A)])));
    const ro = new DoltPersistence(server.opts(db.name, { readOnly: true }), exportDir);
    const q = quiet();
    try {
      const merged = await ro.hydrate();
      expect(merged?.nodes).toHaveLength(1); // merged in memory ...
    } finally {
      q.restore();
    }
    expect((await ro.readGraph()).nodes).toHaveLength(0); // ... never written
    await expect(ro.putRecord('x', 'y', 1)).rejects.toThrow(/read-only/);
    await expect(ro.deleteRecord('x', 'y')).rejects.toThrow(/read-only/);
    await expect(ro.applyChanges({ upsertEntities: [{ key: A, attributes: entity(A) }] })).rejects.toThrow(/read-only/);
    await expect(ro.replaceAll(graph([]))).rejects.toThrow(/read-only/);
    await ro.close();

    const other = await createTestDatabase(server, true);
    const roEmpty = new DoltPersistence(server.opts(other.name, { readOnly: true }), exportDir);
    await expect(roEmpty.connect()).rejects.toThrow(/no km-core schema/);
    await roEmpty.close();
    await other.drop();
    await db.drop();
  });

  it('fails at once, without retrying, on a database the server does not have', async () => {
    const p = new DoltPersistence(
      server.opts('km_missing_db', { readOnly: true, connectTimeoutMs: 20000 }),
      tmp,
    );
    const t0 = Date.now();
    const err = await p.connect().then(() => null, (e: Error) => e);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(err?.message).toMatch(/km_missing_db/);
    expect(err?.message).toMatch(/database not found|Unknown database/i);
    await p.close();
  });

  it('names host:port/database and the supervisord program when the server is unreachable', async () => {
    const p = new DoltPersistence(
      { host: '127.0.0.1', port: 1, user: 'root', password: 'sekrit', database: 'nope', connectTimeoutMs: 300 },
      tmp,
    );
    const err = await p.connect().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/127\.0\.0\.1:1\/nope/);
    expect(err?.message).toMatch(/supervisord program 'dolt'/);
    expect(err?.message).not.toMatch(/sekrit/);
    await p.close();
  });
});
