// The knowledge timeline reads lineage under the current name (`derived_from`)
// AND the older per-kind names (`derivedFrom` digest -> observation,
// `synthesizedFrom` insight -> digest): every commit before the rename carries
// the old ones, so a timeline over history must keep reading them.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphKMStore, type SerializedGraph } from '../../../src/index.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const uuid = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = (d: number) => `2026-12-${String(d).padStart(2, '0')}T10:00:00.000Z`;

function seedGraph(): SerializedGraph {
  const nodes: SerializedGraph['nodes'] = [];
  const edges: SerializedGraph['edges'] = [];
  const node = (n: number, cls: string, day: number) => {
    const key = uuid(n);
    nodes.push({ key, attributes: { id: key, name: `${cls}${n}`, entityType: cls, ontologyClass: cls, createdAt: at(day) } as never });
    return key;
  };
  const edge = (from: string, type: string, to: string) =>
    edges.push({ key: `${from}|${type}|${to}`, source: from, target: to, attributes: { from, to, type } as never });
  const o1 = node(1, 'Observation', 1), o2 = node(2, 'Observation', 2);
  const dOld = node(10, 'Digest', 3), dNew = node(11, 'Digest', 4);
  const iOld = node(20, 'Insight', 5), iNew = node(21, 'Insight', 6);
  edge(dOld, 'derivedFrom', o1);
  edge(dNew, 'derived_from', o2);
  edge(iOld, 'synthesizedFrom', dOld);
  edge(iNew, 'derived_from', dNew);
  return { attributes: {}, options: { type: 'directed', multi: true, allowSelfLoops: true }, nodes, edges };
}

describe.skipIf(!HAS_DOLT)('knowledge timeline — lineage under old and new names', () => {
  let server: DoltTestServer;
  let tmp: string;
  let store: GraphKMStore;

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-lineage-'));
    const database = `t_${randomBytes(6).toString('hex')}`;
    store = new GraphKMStore({
      dolt: server.opts(database, { createDatabase: true, commitDebounceMs: 0 }),
      exportDir: fs.mkdtempSync(path.join(tmp, 'x-')),
      debounceMs: 60_000,
    });
    await store.open();
    await store.restore(seedGraph());
    await store.commitVersion('seed');
  }, 30000);
  afterAll(async () => {
    await store?.close().catch(() => undefined);
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lists the sources of digests and insights under either name', async () => {
    const tl = await store.knowledgeTimeline({ from: at(1), to: at(28) });
    const src = (n: number) => tl!.items.find((i) => i.id === uuid(n))!.sources
    expect(src(10)).toEqual([uuid(1)]);
    expect(src(11)).toEqual([uuid(2)]);
    expect(src(20)).toEqual([uuid(10)]);
    expect(src(21)).toEqual([uuid(11)]);
  });

  it('detail resolves sources and users under either name', async () => {
    const oldDigest = await store.knowledgeTimelineDetail(uuid(10));
    expect(oldDigest!.sources).toEqual([uuid(1)]);
    expect(oldDigest!.usedBy.map((u) => u.id)).toEqual([uuid(20)]);
    const newDigest = await store.knowledgeTimelineDetail(uuid(11));
    expect(newDigest!.sources).toEqual([uuid(2)]);
    expect(newDigest!.usedBy.map((u) => u.id)).toEqual([uuid(21)]);
  });
});
