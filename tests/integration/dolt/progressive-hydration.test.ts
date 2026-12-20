// Progressive hydration on Dolt: open() serves the hot part (everything but
// old history) at once and pages the history in behind it. No read that
// needs the history, no write and no export may see the partial graph.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GraphKMStore, type HydrationStatus, type ProvenanceStamp, type SerializedGraph } from '../../../src/index.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const PROV: ProvenanceStamp = { provider: 'test', model: 'm', runId: 'r', timestamp: '2026-12-01T00:00:00.000Z' };
const DAY = 86_400_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const uuid = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const HOT = 5;
const OLD = 30;

/** A project, HOT recent + OLD old observations, one old digest over the
 *  oldest observation, and an old entity with no ontology class. */
function seedGraph(): SerializedGraph {
  const nodes: SerializedGraph['nodes'] = [];
  const edges: SerializedGraph['edges'] = [];
  const node = (n: number, attrs: Record<string, unknown>) => {
    const key = uuid(n);
    nodes.push({ key, attributes: { id: key, name: `n${n}`, ...attrs } as never });
    return key;
  };
  const project = node(1, { entityType: 'Project', ontologyClass: 'Project', createdAt: iso(400 * DAY) });
  const obs: string[] = [];
  for (let i = 0; i < HOT; i++) obs.push(node(100 + i, { entityType: 'Observation', ontologyClass: 'Observation', createdAt: iso(i * 3_600_000 + 60_000) }));
  for (let i = 0; i < OLD; i++) obs.push(node(200 + i, { entityType: 'Observation', ontologyClass: 'Observation', createdAt: iso((20 + i) * DAY) }));
  const digest = node(300, { entityType: 'Digest', ontologyClass: 'Digest', createdAt: iso(60 * DAY) });
  node(400, { entityType: 'Note', createdAt: iso(90 * DAY) }); // no ontologyClass column value
  for (const o of obs) edges.push({ key: `${project}|contains|${o}`, source: project, target: o, attributes: { from: project, to: o, type: 'contains' } as never });
  const oldest = obs[obs.length - 1]!;
  edges.push({ key: `${digest}|derivedFrom|${oldest}`, source: digest, target: oldest, attributes: { from: digest, to: oldest, type: 'derivedFrom' } as never });
  return { attributes: {}, options: { type: 'directed', multi: true, allowSelfLoops: true }, nodes, edges };
}

describe.skipIf(!HAS_DOLT)('GraphKMStore progressive hydration on Dolt', () => {
  let server: DoltTestServer;
  let tmp: string;
  const stores: GraphKMStore[] = [];

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-prog-'));
  }, 30000);
  afterEach(async () => {
    for (const s of stores.splice(0)) await s.close().catch(() => undefined);
  });
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function seeded(): Promise<string> {
    const database = `t_${randomBytes(6).toString('hex')}`;
    const seed = new GraphKMStore({
      dolt: server.opts(database, { createDatabase: true, commitDebounceMs: 0 }),
      exportDir: fs.mkdtempSync(path.join(tmp, 'seed-')),
      debounceMs: 60_000,
    });
    await seed.open();
    await seed.restore(seedGraph());
    await seed.commitVersion('seed');
    await seed.close();
    return database;
  }

  function progressive(database: string, exportDir = fs.mkdtempSync(path.join(tmp, 'x-'))) {
    const store = new GraphKMStore({
      dolt: server.opts(database, { commitDebounceMs: 0 }),
      exportDir,
      debounceMs: 0,
      progressive: { classes: ['Observation', 'Digest', 'Note'], hotDays: 14, pageSize: 7 },
    });
    stores.push(store);
    return store;
  }

  it('serves the hot part, pages the history in, then reports complete', async () => {
    const database = await seeded();
    const store = progressive(database);
    const pages: HydrationStatus[] = [];
    store.on('store:hydration', (s: HydrationStatus) => pages.push(s));

    await store.open();
    const at = store.hydration;
    expect(at.cutoff).not.toBeNull();
    expect(at.history).toBe(OLD + 2); // old observations, the digest, the class-less note
    expect(at.hotMs).not.toBeNull();

    // Inside the hot window: answered without waiting, and complete.
    const recent = await store.findByOntologyClass('Observation', { since: at.cutoff! });
    expect(recent).toHaveLength(HOT);
    // A class that is not deferred is whole from the start.
    expect(await store.findByOntologyClass('Project')).toHaveLength(1);

    await store.whenHydrated();
    const done = store.hydration;
    expect(done.stage).toBe('complete');
    expect(done.loaded).toBe(OLD + 2);
    expect(done.completeMs).not.toBeNull();
    expect(pages.length).toBeGreaterThanOrEqual(Math.ceil((OLD + 2) / 7));
    // newest-first: the loaded count only grows
    for (let i = 1; i < pages.length; i++) expect(pages[i]!.loaded).toBeGreaterThan(pages[i - 1]!.loaded);

    expect(await store.findByOntologyClass('Observation')).toHaveLength(HOT + OLD);
    expect(await store.findByOntologyClass('Note')).toHaveLength(1);
    // Edges to history held back in the hot part are attached once it arrives.
    expect(await store.findRelations({ type: 'contains' })).toHaveLength(HOT + OLD);
    expect(await store.findRelations({ type: 'derivedFrom' })).toHaveLength(1);
  });

  it('a read that needs the history waits for it instead of answering from the hot part', async () => {
    const database = await seeded();
    const store = progressive(database);
    await store.open();
    // Not awaited separately: the read itself must wait.
    expect(await store.findByOntologyClass('Observation')).toHaveLength(HOT + OLD);
    expect(await store.getEntity(uuid(200 + OLD - 1) as never)).toMatchObject({ name: `n${200 + OLD - 1}` });
    expect(store.hydration.stage).toBe('complete');
  });

  it('a write waits for the hydration, so the export it triggers holds the whole graph', async () => {
    const database = await seeded();
    const exportDir = fs.mkdtempSync(path.join(tmp, 'x-'));
    const store = progressive(database, exportDir);
    await store.open();
    const id = await store.putEntity({ name: 'fresh', entityType: 'Observation', ontologyClass: 'Observation' }, { provenance: PROV });
    expect(store.hydration.stage).toBe('complete');
    await store.exportJson();
    const files = fs.readdirSync(exportDir).filter((f) => f.endsWith('.json'));
    let observations = 0;
    for (const f of files) {
      const g = JSON.parse(fs.readFileSync(path.join(exportDir, f), 'utf-8')) as SerializedGraph;
      observations += g.nodes.filter((n) => (n.attributes as { entityType?: string }).entityType === 'Observation').length;
    }
    expect(observations).toBe(HOT + OLD + 1);
    expect(await store.getEntity(id)).toMatchObject({ name: 'fresh' });
  });

  it('close() during the background load stops it cleanly', async () => {
    const database = await seeded();
    const store = progressive(database);
    await store.open();
    await store.close();
    stores.splice(stores.indexOf(store), 1);
    // A fresh plain open still sees everything (nothing was lost or written).
    const plain = new GraphKMStore({ dolt: server.opts(database, { readOnly: true }), exportDir: fs.mkdtempSync(path.join(tmp, 'x-')) });
    stores.push(plain);
    await plain.open();
    expect(await plain.findByOntologyClass('Observation')).toHaveLength(HOT + OLD);
  });

  it('a database created before ix_class_created gets the index on the next writable connect', async () => {
    const database = await seeded();
    const c = await server.connect(database);
    try {
      await c.query('DROP INDEX ix_class_created ON entities');
      await c.query("CALL DOLT_COMMIT('-a', '-m', 'drop index')");
      const store = progressive(database);
      await store.open();
      const [rows] = await c.query("SHOW INDEX FROM entities WHERE Key_name = 'ix_class_created'");
      expect((rows as unknown[]).length).toBeGreaterThan(0);
    } finally {
      await c.end();
    }
  });
});
