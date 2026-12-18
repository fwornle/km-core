// gatedStore: writers keep their store calls; the calls become changesets.

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GraphKMStore, CurationGate, gatedStore, validatePolicy, mintEntityId } from '../../src/index.js';

const POLICY = validatePolicy({
  kb: 't',
  rules: [
    { source: 'observation', action: 'apply' },
    { source: 'agent', action: 'hold' },
  ],
});

describe('gatedStore', () => {
  let tmpdir: string;
  let store: GraphKMStore;
  let gate: CurationGate;

  beforeEach(async () => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-core-gated-'));
    store = new GraphKMStore({ dbPath: path.join(tmpdir, 'db'), exportDir: path.join(tmpdir, 'ex'), debounceMs: 0 });
    await store.open();
    gate = new CurationGate(store, { policy: POLICY });
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  test('ungated: transparent', async () => {
    const s = gatedStore(store, null, { source: 'observation' });
    const id = await s.putEntity({ name: 'x', entityType: 'Insight' }, { skipOntologyCheck: true });
    expect((await s.getEntity(id))?.name).toBe('x');
    expect(s.lastChangeset).toBeNull();
    expect(await gate.list()).toEqual([]);
  });

  test('exposes its gate (null when ungated)', () => {
    expect(gatedStore(store, gate, { source: 'observation' }).gate).toBe(gate);
    expect(gatedStore(store, null, { source: 'observation' }).gate).toBeNull();
  });

  test('a gate with an evidence hook holds a thinly evidenced write', async () => {
    const policy = validatePolicy({
      kb: 't',
      rules: [{ source: 'consolidation', kind: 'add', evidenceBelow: 2, action: 'hold', reason: 'thin' }, { source: 'consolidation', action: 'apply' }],
    });
    const evidence = (cs: { ops: Array<{ type: string; entity?: { metadata?: { days?: number } } }> }) =>
      cs.ops.find((o) => o.type === 'putEntity')?.entity?.metadata?.days ?? Number.NaN;
    const evGate = new CurationGate(store, { policy, evidence });
    const s = gatedStore(store, evGate, { source: 'consolidation' });
    const thin = await s.putEntity({ name: 'one day', entityType: 'Insight', metadata: { days: 1 } }, { skipOntologyCheck: true });
    expect(s.lastChangeset).toMatchObject({ status: 'held', decision: { reason: 'thin', evidence: 1 } });
    expect(await store.getEntity(thin)).toBeUndefined();
    const ok = await s.putEntity({ name: 'two days', entityType: 'Insight', metadata: { days: 2 } }, { skipOntologyCheck: true });
    expect(s.lastChangeset?.status).toBe('applied');
    expect((await store.getEntity(ok))?.name).toBe('two days');
  });

  test('each write becomes an applied changeset; the minted id is returned', async () => {
    const s = gatedStore(store, gate, { source: 'observation', provenance: { runId: 'run-7' } });
    const id = await s.putEntity({ name: 'x', entityType: 'Insight' }, { skipOntologyCheck: true });
    expect((await store.getEntity(id))?.name).toBe('x');
    expect(s.lastChangeset).toMatchObject({ status: 'applied', source: 'observation', kind: 'add', provenance: { runId: 'run-7' } });
    await s.mergeAttributes(id, { description: 'd' });
    expect(s.lastChangeset?.kind).toBe('update');
    expect(await s.deleteEntity(id)).toBe(true);
    expect(s.lastChangeset?.kind).toBe('delete');
    expect(await s.deleteEntity(id)).toBe(false);
    expect((await gate.list()).length).toBe(3);
  });

  test('held writes are not visible and deleteEntity reports false', async () => {
    const existing = await store.putEntity({ name: 'keep', entityType: 'Insight' }, { skipOntologyCheck: true });
    const s = gatedStore(store, gate, { source: 'agent' });
    const id = await s.putEntity({ name: 'held', entityType: 'Insight' }, { skipOntologyCheck: true });
    expect(await store.getEntity(id)).toBeUndefined();
    expect(await s.deleteEntity(existing)).toBe(false);
    expect(await store.getEntity(existing)).toBeDefined();
    expect((await gate.list({ status: 'held' })).length).toBe(2);
  });

  test('unit() makes one changeset of an entity and its relations', async () => {
    const s = gatedStore(store, gate, { source: 'observation' });
    const anchor = await store.putEntity({ name: 'anchor', entityType: 'Insight' }, { skipOntologyCheck: true });
    const { result, changeset } = await s.unit({ rationale: 'digest + links', groupId: 'g' }, async (tx) => {
      const id = await tx.putEntity({ name: 'digest', entityType: 'Digest' }, { skipOntologyCheck: true });
      await tx.addRelation({ from: id, to: anchor, type: 'summarizes' } as never);
      return id;
    });
    expect(changeset).toMatchObject({ status: 'applied', rationale: 'digest + links', groupId: 'g' });
    expect(changeset?.ops.map((o) => o.type)).toEqual(['putEntity', 'addRelation']);
    expect((await store.findRelations({ from: result } as never)).length).toBe(1);
  });

  test('a held unit holds all of it', async () => {
    const s = gatedStore(store, gate, { source: 'agent' });
    const anchor = await store.putEntity({ name: 'anchor', entityType: 'Insight' }, { skipOntologyCheck: true });
    const { result, changeset } = await s.unit({}, async (tx) => {
      const id = await tx.putEntity({ name: 'p', entityType: 'Insight' }, { skipOntologyCheck: true });
      await tx.addRelation({ from: id, to: anchor, type: 'related_to' } as never);
      return id;
    });
    expect(changeset?.status).toBe('held');
    expect(await store.getEntity(result)).toBeUndefined();
    await gate.accept(changeset!.id, 'frank');
    expect((await store.findRelations({ from: result } as never)).length).toBe(1);
  });

  test('a failed changeset throws like the direct call would', async () => {
    const s = gatedStore(store, gate, { source: 'observation' });
    await expect(s.addRelation({ from: mintEntityId(), to: mintEntityId(), type: 'x' } as never)).rejects.toThrow(/failed: .*does not exist/);
  });

  test('a strict put keeps the D-32 provenance stamp; no provenance throws as directly', async () => {
    const s = gatedStore(store, gate, { source: 'observation' });
    const stamp = { provider: 'wave', model: 'm', runId: 'run-1', timestamp: '2026-12-12T00:00:00.000Z' };
    const id = await s.putEntity({ name: 'c', entityType: 'Component' }, { provenance: stamp });
    const prov = (await store.getEntity(id))?.metadata?.provenance as { createdBy: unknown; confirmationCount: number };
    expect(prov.createdBy).toEqual(stamp);
    expect(prov.confirmationCount).toBe(1);
    await s.putEntity({ id, name: 'c', entityType: 'Component' }, { provenance: { ...stamp, runId: 'run-2' } });
    const again = (await store.getEntity(id))?.metadata?.provenance as { lastConfirmedBy: { runId: string }; confirmationCount: number };
    expect(again.confirmationCount).toBe(2);
    expect(again.lastConfirmedBy.runId).toBe('run-2');
    await expect(s.putEntity({ name: 'x', entityType: 'Insight' })).rejects.toThrow(/D-30/);
  });

  test('raw bypasses the gate', async () => {
    const s = gatedStore(store, gate, { source: 'agent' });
    const id = await s.raw.putEntity({ name: 'direct', entityType: 'Insight' }, { skipOntologyCheck: true });
    expect(await store.getEntity(id)).toBeDefined();
  });
});
