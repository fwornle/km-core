// Coherence on Dolt (plan Step 4, D-13): Dolt is the shared truth and each
// process's graph a cache, checked by database hash before reads.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GraphKMStore, mintEntityId, type ProvenanceStamp } from '../../../src/index.js';
import type { DoltStoreOptions } from '../../../src/store/dolt-persistence.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const run = promisify(execFile);
const PROV: ProvenanceStamp = { provider: 'test', model: 'm', runId: 'r', timestamp: '2026-12-01T00:00:00.000Z' };
const KMCORE = path.resolve(import.meta.dirname, '../../..');

describe.skipIf(!HAS_DOLT)('GraphKMStore coherence on Dolt', () => {
  let server: DoltTestServer;
  let tmp: string;
  const stores: GraphKMStore[] = [];

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-coh-'));
  }, 30000);
  afterEach(async () => {
    for (const s of stores.splice(0)) await s.close().catch(() => undefined);
  });
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function open(database: string, extra: Partial<DoltStoreOptions> = {}) {
    const store = new GraphKMStore({
      dolt: server.opts(database, { createDatabase: !extra.readOnly, ...extra }),
      exportDir: fs.mkdtempSync(path.join(tmp, 'x-')),
      debounceMs: 0,
    });
    await store.open();
    stores.push(store);
    return store;
  }
  const db = () => `t_${randomBytes(6).toString('hex')}`;

  it('same process: a read-only reader with coherenceMs 0 sees the writer\'s put', async () => {
    const name = db();
    const writer = await open(name, { commitDebounceMs: 0 });
    const reader = await open(name, { readOnly: true, coherenceMs: 0 });
    const id = await writer.putEntity({ name: 'w', entityType: 'Component' }, { provenance: PROV });
    expect(await reader.getEntity(id)).toMatchObject({ id, name: 'w' });
    // and uncommitted working writes too (the hash covers the working set)
    const w2 = await open(name, { commitDebounceMs: 60_000 });
    const id2 = await w2.putEntity({ name: 'w2', entityType: 'Component' }, { provenance: PROV });
    expect(await reader.getEntity(id2)).toMatchObject({ name: 'w2' });
  });

  it('a second OS process writes and the parent sees it on its next read', async () => {
    const name = db();
    const parent = await open(name, { coherenceMs: 0 });
    await parent.putEntity({ name: 'seed', entityType: 'Component' }, { provenance: PROV });
    const id = mintEntityId();
    const { stdout } = await run(
      'npx',
      ['tsx', 'tests/_helpers/dolt-writer-child.ts', server.host, String(server.port), name, id, 'from-child', fs.mkdtempSync(path.join(tmp, 'c-'))],
      { cwd: KMCORE, timeout: 60_000 },
    );
    expect(stdout).toContain(`wrote ${id}`);
    expect(await parent.getEntity(id as never)).toMatchObject({ name: 'from-child' });
    expect(await parent.countByOntologyClass('Component')).toBe(2);
  }, 90_000);

  it('own writes and reads cause 0 reloads', async () => {
    const store = await open(db(), { coherenceMs: 0, commitDebounceMs: 0 });
    const r0 = store.reloadCount;
    let events = 0;
    store.on('store:reloaded', () => { events++; });
    for (let i = 0; i < 5; i++) {
      const id = await store.putEntity({ name: `own-${i}`, entityType: 'Component' }, { provenance: PROV });
      expect(await store.getEntity(id)).toBeDefined();
    }
    await store.commitVersion('own');
    expect((await store.allEntities()).length).toBe(5);
    expect(store.reloadCount - r0).toBe(0);
    expect(events).toBe(0);
  });

  it('20 reads leave dolt_status empty (reads never write)', async () => {
    const name = db();
    const store = await open(name, { coherenceMs: 0, commitDebounceMs: 0 });
    const id = await store.putEntity({ name: 'r', entityType: 'Component' }, { provenance: PROV });
    const conn = await server.connect(name);
    try {
      expect((await conn.query('SELECT * FROM dolt_status'))[0]).toEqual([]);
      for (let i = 0; i < 20; i++) {
        await store.getEntity(id);
        await store.findRelations({});
        await store.refresh();
      }
      expect((await conn.query('SELECT * FROM dolt_status'))[0]).toEqual([]);
    } finally {
      await conn.end();
    }
  });
});
