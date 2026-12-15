// Snapshots on Dolt tags and the entity-history endpoint (plan Step 6),
// driven over HTTP through createKmCoreRouter on a real dolt sql-server.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import express, { Router } from 'express';
import request from 'supertest';
import type mysql from 'mysql2/promise';
import { GraphKMStore, mintEntityId, type ProvenanceStamp } from '../../../src/index.js';
import { createKmCoreRouter } from '../../../src/api/index.js';
import { EntityHistoryResponseSchema } from '../../../src/api/contracts.js';
import { SnapshotManager, SNAPSHOT_ID_REGEX } from '../../../src/snapshots/SnapshotManager.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const PROV: ProvenanceStamp = { provider: 'test', model: 'm', runId: 'r', timestamp: '2026-12-01T00:00:00.000Z' };
const restorePath = (id: string) => `/api/v1/snapshots/${encodeURIComponent(id)}/restore`;

describe.skipIf(!HAS_DOLT)('snapshots on Dolt tags + entity history over HTTP', () => {
  let server: DoltTestServer;
  let tmp: string;
  const cleanup: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-snap-'));
  }, 30000);
  afterEach(async () => {
    for (const c of cleanup.splice(0).reverse()) await c().catch(() => undefined);
  });
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function make(routerOpts: { readOnly?: boolean } = {}) {
    const database = `t_${randomBytes(6).toString('hex')}`;
    const store = new GraphKMStore({
      dolt: server.opts(database, { createDatabase: true }),
      exportDir: fs.mkdtempSync(path.join(tmp, 'x-')),
      debounceMs: 0,
    });
    await store.open();
    const conn: mysql.Connection = await server.connect(database);
    cleanup.push(() => store.close(), () => conn.end());
    const app = express();
    app.use(express.json());
    app.use('/api/v1', createKmCoreRouter(store, Router(), routerOpts));
    const rows = async (sql: string, p: unknown[] = []) => (await conn.query(sql, p))[0] as Array<Record<string, unknown>>;
    return { store, app, rows };
  }

  const put = (store: GraphKMStore, name: string, id = mintEntityId()) =>
    store.putEntity({ id, name, entityType: 'Component' }, { provenance: PROV });

  it('create answers 201 with the Phase 44 shape, as a Dolt tag on a fresh commit', async () => {
    const { store, app, rows } = await make();
    await put(store, 'a');
    const res = await request(app).post('/api/v1/snapshots').send({ label: 'before' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const d = res.body.data;
    expect(Object.keys(d).sort()).toEqual(['commit_sha', 'domains_present', 'id', 'label', 'message', 'timestamp']);
    expect(d.id).toMatch(SNAPSHOT_ID_REGEX);
    expect(d.id).toBe(`snapshot/before-${d.timestamp}`);
    expect(d).toMatchObject({ label: 'before', message: 'snapshot: before', domains_present: [] });
    expect(d.commit_sha).toMatch(/^[0-9a-v]{32}$/);
    // The pending write was committed first, so the tag holds it.
    const head = (await rows(`SELECT HASHOF('HEAD') AS h`))[0].h;
    expect(d.commit_sha).toBe(head);
    expect(await rows('SELECT * FROM dolt_status')).toEqual([]);
    expect((await rows('SELECT tag_name FROM dolt_tags')).map((r) => r.tag_name)).toEqual([d.id]);
    // A bad label is refused with the git branch's message.
    const bad = await request(app).post('/api/v1/snapshots').send({ label: 'a b;rm' });
    expect(bad.status).toBe(500);
    expect(bad.body.error).toMatch(/^Invalid label: must match/);
  });

  it('restore needs confirmDestructive, then moves the SAME store back with no restart', async () => {
    const { store, app } = await make();
    const a = await put(store, 'a');
    const snap = (await request(app).post('/api/v1/snapshots').send({ label: 'base' })).body.data;

    const b = await put(store, 'b');
    await store.deleteEntity(a);
    expect(await store.getEntity(a)).toBeUndefined();

    const refused = await request(app).post(restorePath(snap.id)).send({});
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/confirmDestructive:true required/);
    expect(await store.getEntity(b)).toBeDefined(); // nothing happened

    const ok = await request(app).post(restorePath(snap.id)).send({ confirmDestructive: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ success: true, data: { restored: true, id: snap.id, commit_sha: snap.commit_sha } });
    expect(ok.body.data).not.toHaveProperty('restartRequired');
    expect(ok.body.data).not.toHaveProperty('restartCommand');
    // The store the router holds — no reopen — shows the snapshot's state.
    expect((await store.getEntity(a))?.name).toBe('a');
    expect(await store.getEntity(b)).toBeUndefined();
    const listed = await request(app).get('/api/v1/entities');
    expect(listed.body.data.map((e: { name: string }) => e.name)).toEqual(['a']);
  });

  it('list is newest first', async () => {
    const { store, app } = await make();
    await put(store, 'a');
    const one = (await request(app).post('/api/v1/snapshots').send({ label: 'one' })).body.data;
    await new Promise((r) => setTimeout(r, 20));
    await put(store, 'b');
    const two = (await request(app).post('/api/v1/snapshots').send({ label: 'two' })).body.data;
    const res = await request(app).get('/api/v1/snapshots');
    expect(res.status).toBe(200);
    expect(res.body.data.map((s: { id: string }) => s.id)).toEqual([two.id, one.id]);
    expect(res.body.data[0]).toEqual(two);
  });

  it('an invalid or unknown id is rejected with nothing executed', async () => {
    const { store, app, rows } = await make();
    const a = await put(store, 'a');
    await request(app).post('/api/v1/snapshots').send({ label: 'base' });
    await put(store, 'b');
    await store.commitVersion('b');
    const log0 = await rows('SELECT commit_hash FROM dolt_log');
    const tags0 = await rows('SELECT tag_name FROM dolt_tags');

    const bad = await request(app).post(restorePath('snapshot/../../x')).send({ confirmDestructive: true });
    expect(bad.status).toBe(500);
    expect(bad.body).toEqual({ success: false, error: expect.stringMatching(/^Invalid snapshot id format/) });

    const unknown = await request(app).post(restorePath('snapshot/nope-2026-01-01T00-00-00-000Z')).send({ confirmDestructive: true });
    expect(unknown.status).toBe(500);
    expect(unknown.body.error).toMatch(/^Snapshot not found/);

    expect(await rows('SELECT commit_hash FROM dolt_log')).toEqual(log0);
    expect(await rows('SELECT tag_name FROM dolt_tags')).toEqual(tags0);
    expect(await rows('SELECT * FROM dolt_status')).toEqual([]);
    expect(await store.getEntity(a)).toBeDefined();
    expect((await request(app).get('/api/v1/entities')).body.data).toHaveLength(2);
  });

  it('history returns every commit that changed the entity and passes the Zod contract', async () => {
    const { store, app } = await make();
    const id = await put(store, 'h');
    await store.commitVersion('create h', 'producer-a');
    for (let i = 1; i <= 2; i++) {
      await store.mergeAttributes(id, { description: `v${i}` });
      await store.commitVersion(`edit ${i}`, 'producer-b');
    }
    const res = await request(app).get(`/api/v1/entities/${id}/history`);
    expect(res.status).toBe(200);
    const parsed = EntityHistoryResponseSchema.parse(res.body);
    expect(parsed.data).toHaveLength(3);
    expect(parsed.data.map((e) => [e.change, e.author, e.message])).toEqual([
      ['added', 'producer-a', 'create h'],
      ['modified', 'producer-b', 'edit 1'],
      ['modified', 'producer-b', 'edit 2'],
    ]);
    // An unknown id has no history; read-only routers serve it too.
    expect((await request(app).get(`/api/v1/entities/${mintEntityId()}/history`)).body).toEqual({ success: true, data: [] });
    const ro = await make({ readOnly: true });
    const roId = await put(ro.store, 'r');
    await ro.store.commitVersion('create r');
    const roRes = await request(ro.app).get(`/api/v1/entities/${roId}/history`);
    expect(roRes.status).toBe(200);
    expect(roRes.body.data).toHaveLength(1);
    expect((await request(ro.app).post('/api/v1/snapshots').send({})).status).toBe(404);
  });

  it('a LevelDB store answers 501 on history and keeps the git snapshot response', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ldb-'));
    const store = new GraphKMStore({ dbPath: path.join(dir, 'leveldb'), exportDir: path.join(dir, 'exports'), debounceMs: 0 });
    await store.open();
    cleanup.push(() => store.close());
    const app = express();
    app.use(express.json());
    app.use('/api/v1', createKmCoreRouter(store, Router(), {}));
    const id = await put(store, 'l');
    const res = await request(app).get(`/api/v1/entities/${id}/history`);
    expect(res.status).toBe(501);
    expect(res.body).toEqual({ success: false, error: 'entity history requires a Dolt-backed store' });
    // No snapshotDir and not versioned: the GET stub only.
    expect((await request(app).get('/api/v1/snapshots')).body).toEqual({ success: true, data: [] });
    expect((await request(app).post('/api/v1/snapshots').send({})).status).toBe(404);
    expect(() => new SnapshotManager({ store })).toThrow(/versioned/);
    expect(new SnapshotManager({ exportDir: dir }).backend).toBe('git');
  });
});
