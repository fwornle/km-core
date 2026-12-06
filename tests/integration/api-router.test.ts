// Phase 44 Wave 0 RED stub: createKmCoreRouter integration test.
//
// CONTRACT WITH DOWNSTREAM PLANS:
//   This test imports from '../../src/api/index.js' which does NOT YET exist.
//   The module-not-found error against that path IS the expected RED state.
//   Plan 44-06 (router factory) creates src/api/index.ts; this test goes
//   GREEN once the canonical 15-endpoint surface is mounted.
//
// Why supertest + a real express app:
//   km-core ships as framework-agnostic (R-2: createKmCoreRouter(store, router, opts)
//   accepts a RouterLike object the consumer constructs). The TEST is itself a
//   consumer — it wires a real express Router instance and mounts at /api/v1.
//   This proves the factory works end-to-end the way A/B/C will use it.
//
// Lifecycle pattern mirrored from tests/integration/round-trip.test.ts:60-77:
//   tmpdir + GraphKMStore({ debounceMs: 0 }) + open()/close() + recursive rm.
//
// NOTE on the 15-endpoint smoke (Test 5): we drive each canonical path with the
// HTTP verb that should be registered per 44-RESEARCH.md §Example 2. A 404 from
// supertest means the route was never registered; ANY other status (200/201/400/500)
// means the handler is wired (success or controlled error — either proves routing).
// During RED phase the import fails before app is constructed, so all 6 tests die at
// import time — that is the contract.
//
// no-console-log: any diagnostics use process.stderr.write per CLAUDE.md / km-core
// CLAUDE.md no-console-log discipline.

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import express, { Router } from 'express';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { GraphKMStore } from '../../src/store/GraphKMStore.js';
// RED IMPORT — Plan 44-06 deliverable. Do NOT collapse this import to a try/catch
// or `await import` guard; the module-not-found error against this exact path is
// the artifact downstream plans verify against.
import { createKmCoreRouter } from '../../src/api/index.js';

// Canonical surface per 44-RESEARCH.md §Example 2 (Phase 44 C-1 = OKM CRUD/query/
// ontology core + clusters + snapshots). 15 endpoints total. Smoke = registered != 404.
const CANONICAL_ENDPOINTS: Array<{ method: 'get' | 'post' | 'put' | 'delete'; path: string }> = [
  { method: 'get', path: '/api/v1/entities' },
  { method: 'post', path: '/api/v1/entities' },
  { method: 'get', path: '/api/v1/entities/nonexistent-id' },
  { method: 'put', path: '/api/v1/entities/nonexistent-id' },
  { method: 'delete', path: '/api/v1/entities/nonexistent-id' },
  { method: 'get', path: '/api/v1/relations' },
  { method: 'post', path: '/api/v1/relations' },
  { method: 'post', path: '/api/v1/query' },
  { method: 'get', path: '/api/v1/export' },
  { method: 'get', path: '/api/v1/stats' },
  { method: 'get', path: '/api/v1/ontology/classes' },
  { method: 'get', path: '/api/v1/ontology/entity-types' },
  { method: 'get', path: '/api/v1/graph/connectivity' },
  { method: 'get', path: '/api/v1/graph/orphans' },
  { method: 'get', path: '/api/v1/snapshots' },
];

describe('createKmCoreRouter — canonical /api/v1 surface', () => {
  let tmpdir: string;
  let store: GraphKMStore;
  let app: express.Express;

  beforeEach(async () => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-core-api-router-'));
    store = new GraphKMStore({
      dbPath: path.join(tmpdir, 'leveldb'),
      exportDir: path.join(tmpdir, 'exports'),
      debounceMs: 0,
    });
    // CRITICAL: open() must be awaited before any putEntity / iterate call,
    // otherwise the underlying LevelDB throws on first write (km-core gotcha).
    await store.open();

    app = express();
    app.use(express.json());
    const kmRouter = Router();
    // Factory call — RED until Plan 44-06 lands src/api/index.ts.
    createKmCoreRouter(store, kmRouter, {
      snapshotDir: path.join(tmpdir, 'exports'),
    });
    app.use('/api/v1', kmRouter);
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  test('GET /api/v1/entities on empty store returns 200 + envelope { success:true, data:[] }', async () => {
    const res = await request(app).get('/api/v1/entities');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: [] });
  });

  test('POST /api/v1/entities + GET round-trip persists created entity (wire shape)', async () => {
    // 44-CONTEXT-amendment.md: responses are projected through entityToWire
    // — top-level legacyId / embedding / validFrom / validUntil / supersedes
    // are stripped; provenance lives inside metadata.provenance when present.
    const body = {
      name: 'TestComponent',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'Phase 44 wire-shape fixture',
      metadata: {},
    };
    const postRes = await request(app).post('/api/v1/entities').send(body);
    expect(postRes.status).toBe(201);
    expect(postRes.body.success).toBe(true);
    expect(postRes.body.data).toMatchObject({
      name: 'TestComponent',
      entityType: 'Component',
    });
    // Wire shape MUST NOT carry top-level provenance / Phase-39 lineage fields.
    expect(postRes.body.data.legacyId).toBeUndefined();
    expect(postRes.body.data.embedding).toBeUndefined();
    expect(postRes.body.data.validFrom).toBeUndefined();
    expect(postRes.body.data.validUntil).toBeUndefined();
    expect(postRes.body.data.supersedes).toBeUndefined();

    const getRes = await request(app).get('/api/v1/entities');
    expect(getRes.status).toBe(200);
    expect(Array.isArray(getRes.body.data)).toBe(true);
    expect(getRes.body.data.length).toBeGreaterThanOrEqual(1);
    // Same wire-shape guarantee on the list response.
    for (const e of getRes.body.data) {
      expect(e.legacyId).toBeUndefined();
      expect(e.embedding).toBeUndefined();
      expect(e.validFrom).toBeUndefined();
    }
  });

  test('GET /api/v1/entities?ontologyClass=Component filters via store.findByOntologyClass (Pitfall 3 two-field OR)', async () => {
    // Seed two entities: one Component, one Pattern.
    await request(app).post('/api/v1/entities').send({
      name: 'Comp1',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'a',
      metadata: {},
    });
    await request(app).post('/api/v1/entities').send({
      name: 'Pat1',
      entityType: 'Pattern',
      ontologyClass: 'Pattern',
      layer: 'pattern',
      description: 'b',
      metadata: {},
    });

    const res = await request(app).get('/api/v1/entities?ontologyClass=Component');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // Filter must return only Component-classed entities (Pitfall 3: backing
    // store checks BOTH entityType AND ontologyClass via OR).
    for (const e of res.body.data) {
      const matchesEither = e.entityType === 'Component' || e.ontologyClass === 'Component';
      expect(matchesEither).toBe(true);
    }
  });

  test('GET /api/v1/entities applies opts.entityFilter before the limit', async () => {
    const app2 = express();
    app2.use(express.json());
    const r2 = Router();
    createKmCoreRouter(store, r2, {
      entityFilter: (q) => (q.owner ? (e) => (e.metadata as { owner?: string })?.owner === q.owner : null),
    });
    app2.use('/api/v1', r2);
    for (const [name, owner] of [['A1', 'a'], ['B1', 'b'], ['A2', 'a']]) {
      await request(app2).post('/api/v1/entities').send({
        name, entityType: 'Component', ontologyClass: 'Component', layer: 'evidence', description: name, metadata: { owner },
      });
    }
    const all = await request(app2).get('/api/v1/entities');
    expect(all.body.data).toHaveLength(3);
    const a = await request(app2).get('/api/v1/entities?owner=a&limit=2');
    expect(a.body.data.map((e: { name: string }) => e.name).sort()).toEqual(['A1', 'A2']);
  });

  test('GET /api/v1/stats returns 200 + envelope with OKM wire shape (nodes/edges + 10-field StatsWire)', async () => {
    // 44-CONTEXT-amendment.md: /stats emits the OKM StatsWire shape
    // (nodes/edges, NOT entityCount/relationCount), with full 10-field
    // breakdown per OKM rest-contract.test.ts:216-229.
    const res = await request(app).get('/api/v1/stats');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(
      expect.objectContaining({
        nodes: expect.any(Number),
        edges: expect.any(Number),
        evidenceCount: expect.any(Number),
        patternCount: expect.any(Number),
        orphanCount: expect.any(Number),
        islandCount: expect.any(Number),
        componentCount: expect.any(Number),
        connectivity: expect.any(Number),
        lastUpdated: expect.any(String),
      }),
    );
    // activeSnapshot is z.unknown().nullable() — must be NULL (never undefined).
    expect(res.body.data.activeSnapshot).toBeNull();
  });

  test('GET /api/v1/stats reports the activeSnapshot the consumer supplies', async () => {
    // km-core has no notion of a restored snapshot; a consumer that restores
    // (OKM) says which one is active. Asked per request, so a restore or a
    // return to live shows up on the next read.
    let active: { hash: string; message: string; date: string } | null = {
      hash: 'abc1234', message: 'before cleanup', date: '2026-04-08T00:00:00.000Z',
    };
    const app2 = express();
    app2.use(express.json());
    const r = Router();
    createKmCoreRouter(store, r as never, { activeSnapshot: () => active });
    app2.use('/api/v1', r);

    const res = await request(app2).get('/api/v1/stats');
    expect(res.body.data.activeSnapshot).toEqual(active);
    active = null;
    const live = await request(app2).get('/api/v1/stats');
    expect(live.body.data.activeSnapshot).toBeNull();
  });

  test('All 15 canonical endpoints are registered (smoke: any status != 404)', async () => {
    // Probe each canonical path with its expected verb. 404 = route never registered
    // (failure); 200/201/400/500 = handler wired (registration success).
    const failures: string[] = [];
    for (const ep of CANONICAL_ENDPOINTS) {
      const res = await (request(app) as any)[ep.method](ep.path).send({});
      if (res.status === 404) {
        failures.push(`${ep.method.toUpperCase()} ${ep.path} returned 404 (not registered)`);
      }
    }
    if (failures.length > 0) {
      process.stderr.write(`[api-router.test] unregistered endpoints:\n${failures.join('\n')}\n`);
    }
    expect(failures).toEqual([]);
  });

  test('POST /api/v1/relations emits graphology edge envelope wire shape (44-amend)', async () => {
    // 44-CONTEXT-amendment.md: relations are projected via relationToWire,
    // emitting {key, source, target, attributes:{type, metadata, createdAt}}
    // per OKM rest-contract.test.ts:129-138.
    const e1 = await request(app).post('/api/v1/entities').send({
      name: 'EntityA',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'a',
      metadata: {},
    });
    const e2 = await request(app).post('/api/v1/entities').send({
      name: 'EntityB',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'b',
      metadata: {},
    });
    const relRes = await request(app).post('/api/v1/relations').send({
      from: e1.body.data.id,
      to: e2.body.data.id,
      relationType: 'derivedFrom',
      metadata: { confidence: 0.9 },
    });
    expect(relRes.status).toBe(201);
    expect(relRes.body.success).toBe(true);
    // Wire envelope keys.
    expect(typeof relRes.body.data.key).toBe('string');
    expect(relRes.body.data.source).toBe(e1.body.data.id);
    expect(relRes.body.data.target).toBe(e2.body.data.id);
    expect(relRes.body.data.attributes.type).toBe('derivedFrom');
    expect(relRes.body.data.attributes.metadata).toEqual({ confidence: 0.9 });
    expect(typeof relRes.body.data.attributes.createdAt).toBe('string');
    // Domain-style keys (from/to/relationType at top level) MUST NOT leak.
    expect(relRes.body.data.from).toBeUndefined();
    expect(relRes.body.data.to).toBeUndefined();
    expect(relRes.body.data.relationType).toBeUndefined();

    // GET /relations returns the same wire shape.
    const getRels = await request(app).get('/api/v1/relations');
    expect(getRels.status).toBe(200);
    expect(getRels.body.data.length).toBeGreaterThanOrEqual(1);
    for (const r of getRels.body.data) {
      expect(typeof r.key).toBe('string');
      expect(typeof r.source).toBe('string');
      expect(typeof r.target).toBe('string');
      expect(r.attributes).toBeDefined();
      expect(typeof r.attributes.type).toBe('string');
    }
  });

  test('GET /api/v1/export propagates edge source/target to wire (44-09 Drift #2)', async () => {
    // 44-09 Drift #2 regression lock: graphology's export() puts source/target
    // at the TOP LEVEL of each edge object (not inside e.attributes). The
    // export handler must propagate them via from/to so the wire shape carries
    // populated source/target — empty strings or missing keys are the bug.
    const e1 = await request(app).post('/api/v1/entities').send({
      name: 'ExportA',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'a',
      metadata: {},
    });
    const e2 = await request(app).post('/api/v1/entities').send({
      name: 'ExportB',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'b',
      metadata: {},
    });
    await request(app).post('/api/v1/relations').send({
      from: e1.body.data.id,
      to: e2.body.data.id,
      relationType: 'derivedFrom',
      metadata: {},
    });

    const exp = await request(app).get('/api/v1/export');
    expect(exp.status).toBe(200);
    expect(exp.body.success).toBe(true);
    expect(Array.isArray(exp.body.data.edges)).toBe(true);
    expect(exp.body.data.edges.length).toBeGreaterThanOrEqual(1);
    for (const edge of exp.body.data.edges) {
      // Drift #2 regression: source + target MUST be populated, non-empty strings.
      expect(typeof edge.source).toBe('string');
      expect(edge.source.length).toBeGreaterThan(0);
      expect(typeof edge.target).toBe('string');
      expect(edge.target.length).toBeGreaterThan(0);
      // Attributes envelope still present (relationToWire output).
      expect(edge.attributes).toBeDefined();
      expect(typeof edge.attributes.type).toBe('string');
    }
    // At least one edge should reference our seeded endpoints.
    const found = exp.body.data.edges.find(
      (e: { source: string; target: string }) =>
        e.source === e1.body.data.id && e.target === e2.body.data.id,
    );
    expect(found).toBeDefined();
  });

  test('GET /api/v1/graph/connectivity populates components array (44-09 Drift #3)', async () => {
    // 44-09 Drift #3 regression lock: per-component BFS must accumulate nodeIds
    // and build {index, isMainComponent, nodeIds, size} records. Empty
    // components[] is the bug we just fixed.
    //
    // Seed two connected entities + one orphan → expect 2 components.
    const e1 = await request(app).post('/api/v1/entities').send({
      name: 'ConnA',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'a',
      metadata: {},
    });
    const e2 = await request(app).post('/api/v1/entities').send({
      name: 'ConnB',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'b',
      metadata: {},
    });
    await request(app).post('/api/v1/entities').send({
      name: 'Orphan',
      entityType: 'Component',
      ontologyClass: 'Component',
      layer: 'evidence',
      description: 'lonely',
      metadata: {},
    });
    await request(app).post('/api/v1/relations').send({
      from: e1.body.data.id,
      to: e2.body.data.id,
      relationType: 'derivedFrom',
      metadata: {},
    });

    const res = await request(app).get('/api/v1/graph/connectivity');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = res.body.data;

    // componentCount + components.length agree.
    expect(typeof data.componentCount).toBe('number');
    expect(Array.isArray(data.components)).toBe(true);
    expect(data.components.length).toBe(data.componentCount);
    expect(data.components.length).toBeGreaterThanOrEqual(2);

    // Each component carries the full record shape.
    for (const c of data.components) {
      expect(typeof c.index).toBe('number');
      expect(typeof c.size).toBe('number');
      expect(typeof c.isMainComponent).toBe('boolean');
      expect(Array.isArray(c.nodeIds)).toBe(true);
      expect(c.nodeIds.length).toBe(c.size);
    }

    // Exactly one component is flagged main.
    const mains = data.components.filter(
      (c: { isMainComponent: boolean }) => c.isMainComponent,
    );
    expect(mains.length).toBe(1);
    // Main component is the largest.
    const maxSize = Math.max(
      ...data.components.map((c: { size: number }) => c.size),
    );
    expect(mains[0].size).toBe(maxSize);

    // Indices are 0..N-1 in encounter order.
    for (let i = 0; i < data.components.length; i++) {
      expect(data.components[i].index).toBe(i);
    }

    // trueOrphans is populated (we seeded one).
    expect(Array.isArray(data.trueOrphans)).toBe(true);
    expect(data.trueOrphans.length).toBeGreaterThanOrEqual(1);
    for (const o of data.trueOrphans) {
      expect(typeof o.nodeId).toBe('string');
      expect(o.nodeId.length).toBeGreaterThan(0);
      expect(o.degree).toBe(0);
    }
  });

  test('createKmCoreRouter with { readOnly: true } rejects POST/PUT/DELETE', async () => {
    // Spin a SECOND app with readOnly:true to isolate from the beforeEach mount.
    const roApp = express();
    roApp.use(express.json());
    const roRouter = Router();
    createKmCoreRouter(store, roRouter, {
      snapshotDir: path.join(tmpdir, 'exports'),
      readOnly: true,
    });
    roApp.use('/api/v1', roRouter);

    // POST against a read-only mount must NOT succeed. Per task contract: either
    // 405 (Method Not Allowed) OR 404 (route not registered when readOnly).
    const postRes = await request(roApp).post('/api/v1/entities').send({
      name: 'X',
      entityType: 'Component',
      layer: 'evidence',
      description: '',
      metadata: {},
    });
    expect([404, 405]).toContain(postRes.status);

    // GET (idempotent read) MUST still work on a readOnly mount.
    const getRes = await request(roApp).get('/api/v1/entities');
    expect(getRes.status).toBe(200);
  });
});
