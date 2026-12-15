// Performance on Dolt (plan Step 4) — skipped in CI (shared runners make
// timings meaningless). Synthetic graph shaped like the live KB: 3,200
// entities (30 % with 384-dim embeddings) and 20,000 relations.
//
// Targets: hydrate median ≤ 150 ms, put + commit median ≤ 20 ms.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphKMStore, mintEntityId } from '../../../src/index.js';
import type { Entity, SerializedGraph } from '../../../src/types/entity.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const ms = (t: bigint) => Number(process.hrtime.bigint() - t) / 1e6;

function synthetic(nEntities: number, nRelations: number): SerializedGraph {
  // mulberry32: 32-bit integer math, so the sequence never collapses into a
  // short cycle (a float LCG does, and the edge loop below never ends).
  let seed = 42;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const nodes = Array.from({ length: nEntities }, (_, i) => {
    const id = mintEntityId();
    const a: Record<string, unknown> = {
      id, name: `Entity ${i} ${'x'.repeat(20)}`, entityType: i % 3 ? 'Observation' : 'Component',
      ontologyClass: i % 3 ? 'Observation' : 'Component', layer: 'evidence',
      description: 'lorem ipsum '.repeat(40), createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      validFrom: '2026-12-01T00:00:00.000Z', legacyId: { system: 'B', id: `legacy-${i}` },
      metadata: { project: 'coding', team: 'coding', score: rnd(), provenance: { createdBy: { provider: 'p', model: 'm', runId: 'r', timestamp: 't' } } },
    };
    if (i % 10 < 3) a.embedding = Array.from({ length: 384 }, () => rnd() - 0.5);
    return { key: id, attributes: a as unknown as Entity };
  });
  const edges: SerializedGraph['edges'] = [];
  const seen = new Set<string>();
  const types = ['contains', 'mentions', 'related_to', 'parent-child'];
  while (edges.length < nRelations) {
    const s = nodes[Math.floor(rnd() * nEntities)].key;
    const t = nodes[Math.floor(rnd() * nEntities)].key;
    const type = types[Math.floor(rnd() * types.length)];
    const k = `${s}|${type}|${t}`;
    if (s === t || seen.has(k)) continue;
    seen.add(k);
    edges.push({ key: `e${edges.length}`, source: s, target: t, attributes: { from: s, to: t, type, metadata: { w: rnd() } } as never });
  }
  return { attributes: {}, options: { type: 'directed', multi: true, allowSelfLoops: true }, nodes, edges };
}

describe.skipIf(!HAS_DOLT || !!process.env.CI)('Dolt performance (3,200 entities / 20,000 relations)', () => {
  let server: DoltTestServer;
  let tmp: string;
  const database = 'perf';

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-perf-'));
  }, 30000);
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('meets the hydrate and write targets', async () => {
    const quiet = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const report: Record<string, number> = {};
    try {
      const exportDir = fs.mkdtempSync(path.join(tmp, 'x-'));
      const seedStore = new GraphKMStore({ dolt: server.opts(database, { createDatabase: true, commitDebounceMs: 0 }), exportDir, debounceMs: 60_000 });
      await seedStore.open();
      let t = process.hrtime.bigint();
      await seedStore.restore(synthetic(3200, 20000));
      report.bulkLoadMs = ms(t);
      await seedStore.close();

      // hydrate = open() of a store on the populated database (read rows,
      // merge with the — empty — exports, diff: nothing to import)
      const hydrate: number[] = [];
      const hydrateRo: number[] = [];
      for (let i = 0; i < 5; i++) {
        for (const [ro, into] of [[false, hydrate], [true, hydrateRo]] as const) {
          const s = new GraphKMStore({ dolt: server.opts(database, { readOnly: ro }), exportDir, debounceMs: 60_000 });
          t = process.hrtime.bigint();
          await s.open();
          into.push(ms(t));
          if (i === 0) expect((await s.allEntities()).length).toBe(3200);
          await s.close();
        }
      }
      report.hydrateMedianMs = median(hydrate);
      report.hydrateReadOnlyMedianMs = median(hydrateRo);

      const store = new GraphKMStore({ dolt: server.opts(database, { coherenceMs: 60_000 }), exportDir, debounceMs: 60_000 });
      await store.open();
      const write: number[] = [];
      for (let i = 0; i < 20; i++) {
        t = process.hrtime.bigint();
        await store.putEntity({ name: `perf-${i}`, entityType: 'Component' }, { skipOntologyCheck: true });
        await store.commitVersion(`perf ${i}`);
        write.push(ms(t));
      }
      report.putCommitMedianMs = median(write);

      const reload: number[] = [];
      const reloadFn = (store as unknown as { reloadFromDolt: () => Promise<void> }).reloadFromDolt.bind(store);
      for (let i = 0; i < 5; i++) {
        t = process.hrtime.bigint();
        await reloadFn();
        reload.push(ms(t));
      }
      report.reloadMedianMs = median(reload);
      await store.close();
    } finally {
      process.stderr.write = quiet;
    }
    process.stdout.write(`[performance] ${JSON.stringify(Object.fromEntries(Object.entries(report).map(([k, v]) => [k, Math.round(v * 10) / 10])))}\n`);
    expect(report.hydrateMedianMs).toBeLessThanOrEqual(150);
    expect(report.putCommitMedianMs).toBeLessThanOrEqual(20);
  }, 300_000);
});
