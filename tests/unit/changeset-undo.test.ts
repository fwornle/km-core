// Undo of applied changesets (KM roadmap P4): the evaluation gate reverts a
// whole run or bulk accept to `held`; nothing a later write changed is lost.

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import express, { Router } from 'express';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  GraphKMStore,
  CurationGate,
  validatePolicy,
  mintEntityId,
  type ChangeSetInput,
  type EntityId,
} from '../../src/index.js';
import { createKmCoreRouter } from '../../src/api/index.js';

const PROV = { provider: 'test', model: 'm', runId: 'r1', timestamp: '2026-12-13T00:00:00.000Z' };
const POLICY = validatePolicy({
  kb: 'coding',
  rules: [
    { source: ['wave-analysis', 'migration'], action: 'apply' },
    { source: 'agent', action: 'hold' },
  ],
});

const cs = (ops: ChangeSetInput['ops'], over: Partial<ChangeSetInput> = {}): ChangeSetInput =>
  ({ source: 'wave-analysis', kind: 'update', ops, provenance: PROV, rationale: 'r', evidence: [], ...over }) as ChangeSetInput;

describe('changeset undo', () => {
  let tmpdir: string;
  let store: GraphKMStore;
  let gate: CurationGate;
  const a = mintEntityId();
  const b = mintEntityId();

  beforeEach(async () => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-core-undo-'));
    store = new GraphKMStore({ dbPath: path.join(tmpdir, 'leveldb'), exportDir: path.join(tmpdir, 'exports'), debounceMs: 0 });
    await store.open();
    gate = new CurationGate(store, { policy: POLICY });
    await gate.submit(cs([
      { type: 'putEntity', entity: { id: a, name: 'A', entityType: 'Insight', description: 'original A' } },
      { type: 'putEntity', entity: { id: b, name: 'B', entityType: 'Insight', description: 'original B' } },
      { type: 'addRelation', relation: { from: a, to: b, type: 'RELATED_TO' } as never },
    ], { source: 'migration', kind: 'add' }));
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  test('revert restores changed entities, drops created ones and their edges, back to held', async () => {
    const c = await gate.submit(cs([
      { type: 'putEntity', entity: { id: a, name: 'A', entityType: 'Insight', description: 'rewritten A' } },
      { type: 'putEntity', entity: { name: 'C', entityType: 'Insight', description: 'new C' } },
    ]));
    expect(c.status).toBe('applied');
    const cId = (c.ops[1] as { entity: { id: string } }).entity.id;
    expect(cId).toBeTruthy(); // minted up front so the undo can name it
    expect((await store.getEntity(a))?.description).toBe('rewritten A');

    const r = await gate.revert(c.id, 'eval-gate', '2 scenarios flipped', { hold: true });
    expect(r.status).toBe('held');
    expect(r.reverts?.[0]).toMatchObject({ by: 'eval-gate', hold: true, note: '2 scenarios flipped' });
    expect((await store.getEntity(a))?.description).toBe('original A');
    expect(await store.getEntity(cId as EntityId)).toBeUndefined();

    // re-accepting applies it again, with a fresh undo record
    const again = await gate.accept(c.id, 'me');
    expect(again.status).toBe('accepted');
    expect((await store.getEntity(a))?.description).toBe('rewritten A');
    expect(again.undo).toBeTruthy();
  });

  test('a deleted entity comes back with its edges', async () => {
    const d = await gate.submit(cs([{ type: 'deleteEntity', id: b }], { source: 'migration', kind: 'delete' }));
    expect(d.status).toBe('applied');
    expect(await store.getEntity(b)).toBeUndefined();
    await gate.revert(d.id, 'me');
    expect((await store.getEntity(b))?.description).toBe('original B');
    expect(await store.findRelations({ from: a, to: b, type: 'RELATED_TO' })).toHaveLength(1);
    expect((await gate.get(d.id))?.status).toBe('reverted');
  });

  test('refuses when an entity changed since, unless forced', async () => {
    const c = await gate.submit(cs([{ type: 'putEntity', entity: { id: a, name: 'A', entityType: 'Insight', description: 'run 1' } }]));
    await gate.submit(cs([{ type: 'putEntity', entity: { id: a, name: 'A', entityType: 'Insight', description: 'someone later' } }], { source: 'migration' }));
    await expect(gate.revert(c.id, 'me')).rejects.toThrow(/changed since/);
    await gate.revert(c.id, 'me', undefined, { force: true });
    expect((await store.getEntity(a))?.description).toBe('original A');
  });

  test('a group reverts newest first, so stacked edits unwind cleanly', async () => {
    const g = { groupId: 'wave-analysis-job1' };
    await gate.submit(cs([{ type: 'putEntity', entity: { id: a, name: 'A', entityType: 'Insight', description: 'step 1' } }], g));
    await gate.submit(cs([{ type: 'putEntity', entity: { id: a, name: 'A', entityType: 'Insight', description: 'step 2' } }], g));
    const r = await gate.revertGroup('wave-analysis-job1', 'eval-gate', 'regression', { hold: true });
    expect(r.failed).toBeUndefined();
    expect(r.reverted).toHaveLength(2);
    expect((await store.getEntity(a))?.description).toBe('original A');
    expect((await gate.list({ groupId: 'wave-analysis-job1', status: 'held' }))).toHaveLength(2);
  });

  test('routes: accept-bulk stamps a batch; revert-group by batch and :id/revert', async () => {
    const app = express();
    app.use(express.json());
    const r = Router();
    createKmCoreRouter(store, r, { curation: gate });
    app.use('/api/v1', r);

    const held = [];
    for (const n of ['X', 'Y']) held.push(await gate.submit(cs([{ type: 'putEntity', entity: { id: mintEntityId(), name: n, entityType: 'Insight' } }], { source: 'agent', kind: 'add' })));
    const bulk = await request(app).post('/api/v1/changesets/accept-bulk').send({ ids: held.map((h) => h.id), by: 'me' });
    expect(bulk.body.batch).toMatch(/^bulk-/);
    expect((await gate.get(held[0].id))?.review?.batch).toBe(bulk.body.batch);

    const rv = await request(app).post('/api/v1/changesets/revert-group').send({ batch: bulk.body.batch, hold: true, note: 'gate', by: 'eval-gate' });
    expect(rv.status).toBe(200);
    expect(rv.body.data.reverted).toHaveLength(2);
    expect((await gate.get(held[1].id))?.status).toBe('held');

    const one = await request(app).post(`/api/v1/changesets/${held[0].id}/revert`).send({});
    expect(one.status).toBe(409); // held, not applied
  });

  test('routes: accept-bulk sent in parts with one client batch id stays one batch', async () => {
    const app = express();
    app.use(express.json());
    const r = Router();
    createKmCoreRouter(store, r, { curation: gate });
    app.use('/api/v1', r);

    const held = [];
    for (const n of ['P', 'Q', 'R']) held.push(await gate.submit(cs([{ type: 'putEntity', entity: { id: mintEntityId(), name: n, entityType: 'Insight' } }], { source: 'agent', kind: 'add' })));
    const batch = 'bulk-2026-12-17T10-00-00-000Z-abc123';
    const part1 = await request(app).post('/api/v1/changesets/accept-bulk').send({ ids: [held[0].id, held[1].id], by: 'me', batch });
    // A part of one still gets the batch: it belongs to the larger accept.
    const part2 = await request(app).post('/api/v1/changesets/accept-bulk').send({ ids: [held[2].id], by: 'me', batch });
    expect(part1.body.batch).toBe(batch);
    expect(part2.body.batch).toBe(batch);
    for (const h of held) expect((await gate.get(h.id))?.review?.batch).toBe(batch);

    const bad = await request(app).post('/api/v1/changesets/accept-bulk').send({ ids: [mintEntityId()], by: 'me', batch: 'not a batch; drop table' });
    expect(bad.status).toBe(400);
  });
});
