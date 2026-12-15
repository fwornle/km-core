// Versioning on Dolt (plan Step 4): debounced commits, commitVersion,
// snapshot tags + restore in place, scoped revert, entity history.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type mysql from 'mysql2/promise';
import { GraphKMStore, mintEntityId, type ProvenanceStamp } from '../../../src/index.js';
import type { DoltStoreOptions } from '../../../src/store/dolt-persistence.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

const PROV: ProvenanceStamp = { provider: 'test', model: 'm', runId: 'r', timestamp: '2026-12-01T00:00:00.000Z' };
const TAG = (label: string) => `snapshot/${label}-${new Date().toISOString().replace(/:/g, '-')}`;

describe.skipIf(!HAS_DOLT)('GraphKMStore versioning on Dolt', () => {
  let server: DoltTestServer;
  let tmp: string;
  const cleanup: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-ver-'));
  }, 30000);
  afterEach(async () => {
    for (const c of cleanup.splice(0).reverse()) await c().catch(() => undefined);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function make(extra: Partial<DoltStoreOptions> = {}) {
    const database = `t_${randomBytes(6).toString('hex')}`;
    const exportDir = fs.mkdtempSync(path.join(tmp, 'x-'));
    const store = new GraphKMStore({
      dolt: server.opts(database, { createDatabase: true, ...extra }),
      exportDir,
      debounceMs: 0,
    });
    await store.open();
    const conn: mysql.Connection = await server.connect(database);
    cleanup.push(() => store.close(), () => conn.end());
    const rows = async (sql: string, p: unknown[] = []) => (await conn.query(sql, p))[0] as Array<Record<string, unknown>>;
    const commits = async () => Number((await rows('SELECT COUNT(*) AS n FROM dolt_log'))[0].n);
    return { store, conn, rows, commits, database, exportDir };
  }

  it('the debounce folds two writes into one commit', async () => {
    const { store, rows, commits } = await make({ commitDebounceMs: 150 });
    const n0 = await commits();
    await store.putEntity({ name: 'a', entityType: 'Component' }, { provenance: PROV });
    await store.putEntity({ name: 'b', entityType: 'Component' }, { provenance: PROV });
    expect(await commits()).toBe(n0);
    await new Promise((r) => setTimeout(r, 400));
    expect(await commits()).toBe(n0 + 1);
    expect((await rows('SELECT message FROM dolt_log LIMIT 1'))[0].message).toBe('km-core: 2 write(s)');
    expect(await rows('SELECT * FROM dolt_status')).toEqual([]);
  });

  it('commitVersion uses the given author; a second call with nothing pending makes no commit', async () => {
    const { store, rows, commits } = await make();
    await store.putEntity({ name: 'a', entityType: 'Component' }, { provenance: PROV });
    const r = await store.commitVersion('learned a', 'online-learning');
    expect(r.committed).toBe(true);
    expect(r.commit).toMatch(/^[0-9a-v]{32}$/);
    const head = (await rows('SELECT committer, email, message FROM dolt_log LIMIT 1'))[0];
    expect(head).toEqual({ committer: 'online-learning', email: 'online-learning@km-core', message: 'learned a' });
    const n = await commits();
    expect(await store.commitVersion('again', 'online-learning')).toEqual({ committed: false });
    expect(await commits()).toBe(n);
    // the name is sanitised
    await store.putEntity({ name: 'b', entityType: 'Component' }, { provenance: PROV });
    await store.commitVersion('x', 'evil <name>; rm');
    expect((await rows('SELECT committer FROM dolt_log LIMIT 1'))[0].committer).toBe('evil__name___rm');
  });

  it('restoreToTag restores the SAME store instance and keeps records written after the tag', async () => {
    const { store, rows } = await make({ commitDebounceMs: 0 });
    const a = await store.putEntity({ name: 'a', entityType: 'Component' }, { provenance: PROV });
    const b = await store.putEntity({ name: 'b', entityType: 'Component' }, { provenance: PROV });
    await store.records.putRecord('changeset', 'before', { n: 1 });
    await store.commitVersion('before tag');
    const tag = TAG('t1');
    const info = await store.createSnapshotTag(tag, 'before mutations');
    expect(info?.name).toBe(tag);

    const c = await store.putEntity({ name: 'c', entityType: 'Component' }, { provenance: PROV });
    await store.mergeAttributes(a, { description: 'changed' });
    await store.deleteEntity(b);
    await store.records.putRecord('changeset', 'after', { n: 2 });
    expect(await store.getEntity(c)).toBeDefined();

    const reloaded = vi.fn();
    store.on('store:reloaded', reloaded);
    const r = await store.restoreToTag(tag);
    expect(r.restored).toBe(true);
    expect(reloaded).toHaveBeenCalledWith(expect.objectContaining({ reason: 'restore' }));
    expect(await store.getEntity(c)).toBeUndefined();
    expect(await store.getEntity(b)).toBeDefined();
    expect((await store.getEntity(a))!.description).toBe('');
    expect(await store.records.getRecord('changeset', 'after')).toEqual({ n: 2 });
    expect(await store.records.getRecord('changeset', 'before')).toEqual({ n: 1 });
    expect(await rows('SELECT * FROM dolt_status')).toEqual([]);
    expect((await store.listSnapshotTags()).map((t) => t.name)).toEqual([tag]);
  });

  it('reverts an in-scope commit; refuses an out-of-scope one and changes nothing', async () => {
    const { store, rows } = await make();
    const base = await store.putEntity({ name: 'base', entityType: 'Component' }, { provenance: PROV });
    await store.commitVersion('base');
    const x = mintEntityId();
    await store.putEntity({ id: x, name: 'x', entityType: 'Component' }, { provenance: PROV });
    await store.addRelation({ from: base, to: x, type: 'uses' });
    const c1 = await store.commitVersion('add x', 'online-learning');

    // out of scope: the scope names only x, but the commit also added the relation
    const out = await store.revertCommit(c1.commit!, { entities: [x], relations: [] });
    expect(out.status).toBe('outside-scope');
    expect(out.reason).toMatch(/relation/);
    expect(await store.getEntity(x)).toBeDefined();

    const ok = await store.revertCommit(c1.commit!, { entities: [x], relations: [{ from: base, type: 'uses', to: x }] });
    expect(ok.status).toBe('reverted');
    expect(await store.getEntity(x)).toBeUndefined();
    expect(await store.findRelations({ from: base })).toEqual([]);
    expect(String((await rows('SELECT message FROM dolt_log LIMIT 1'))[0].message)).toMatch(/^Revert "add x"/);

    // a commit that touched a record row is out of scope too
    await store.records.putRecord('changeset', 'k', { v: 1 });
    const y = await store.putEntity({ name: 'y', entityType: 'Component' }, { provenance: PROV });
    const c2 = await store.commitVersion('y + record');
    const rec = await store.revertCommit(c2.commit!, { entities: [y], relations: [] });
    expect(rec.status).toBe('outside-scope');
    expect(rec.reason).toMatch(/record/);
  });

  it('a revert tombstones what it removed, inside the revert commit, so an older export cannot bring it back', async () => {
    const { store, rows, commits, exportDir } = await make();
    const base = await store.putEntity({ name: 'base', entityType: 'Component' }, { provenance: PROV });
    await store.commitVersion('base');
    const x = mintEntityId();
    await store.putEntity({ id: x, name: 'x', entityType: 'Component' }, { provenance: PROV });
    await store.addRelation({ from: base, to: x, type: 'uses' });
    const c1 = await store.commitVersion('add x', 'online-learning');

    // The export as it stands now holds x: a teammate's copy, or our own
    // file before the next export rewrites it.
    await store.exportJson();
    const files = fs.readdirSync(exportDir).filter((f) => f.endsWith('.json'));
    const stale = new Map(files.map((f) => [f, fs.readFileSync(path.join(exportDir, f), 'utf8')]));
    expect([...stale.values()].some((s) => s.includes(x))).toBe(true);

    const n0 = await commits();
    const ok = await store.revertCommit(c1.commit!, { entities: [x], relations: [{ from: base, type: 'uses', to: x }] }, 'reviewer');
    expect(ok.status).toBe('reverted');
    // One revert = one commit, still the Revert commit, now carrying the tombstones.
    expect(await commits()).toBe(n0 + 1);
    const head = (await rows('SELECT commit_hash, message, committer FROM dolt_log LIMIT 1'))[0];
    expect(String(head.message)).toMatch(/^Revert "add x"/);
    expect(head.commit_hash).toBe((ok as { commit: string }).commit);
    expect(head.committer).toBe('reviewer');
    expect(await rows('SELECT * FROM dolt_status')).toEqual([]);
    const stones = await rows('SELECT kind, `key` FROM tombstones ORDER BY kind');
    expect(stones.map((s) => s.kind)).toEqual(['entity', 'relation']);
    expect(stones[0].key).toBe(x);
    expect(String(stones[1].key).split('\u0000')).toEqual([base, 'uses', x]);

    // Put the stale export back and merge it: x stays gone.
    await new Promise((r) => setTimeout(r, 5));
    for (const [f, s] of stale) fs.writeFileSync(path.join(exportDir, f), s);
    await store.reloadSources();
    expect(await store.getEntity(x)).toBeUndefined();
    expect(await store.findRelations({ from: base })).toEqual([]);
    expect(await rows('SELECT id FROM entities WHERE id = ?', [x])).toEqual([]);
  });

  it('entity history: one added and three modified', async () => {
    const { store } = await make();
    const id = await store.putEntity({ name: 'h', entityType: 'Component' }, { provenance: PROV });
    await store.commitVersion('create h', 'producer-a');
    for (let i = 1; i <= 3; i++) {
      await store.mergeAttributes(id, { description: `v${i}` });
      await store.commitVersion(`edit ${i}`, 'producer-b');
    }
    await store.mergeAttributes(id, { description: 'uncommitted' }); // WORKING is excluded
    const h = (await store.entityHistory(id))!;
    expect(h.map((e) => e.change)).toEqual(['added', 'modified', 'modified', 'modified']);
    expect(h.map((e) => e.message)).toEqual(['create h', 'edit 1', 'edit 2', 'edit 3']);
    expect(h[0].author).toBe('producer-a');
    expect(h[0].date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('rejects an injected hash or tag before any SQL runs', async () => {
    const { store } = await make();
    const backend = (store as unknown as { dolt: { query: (...a: unknown[]) => unknown } }).dolt;
    const spy = vi.spyOn(backend, 'query');
    await expect(store.revertCommit('x; DROP TABLE entities', { entities: [], relations: [] })).rejects.toThrow(/invalid commit hash/);
    await expect(store.restoreToTag("snapshot/x'); DROP TABLE entities; --")).rejects.toThrow(/invalid tag name/);
    await expect(store.createSnapshotTag('snapshot/../../x')).rejects.toThrow(/invalid tag name/);
    expect(spy.mock.calls.filter((c) => /DROP/i.test(JSON.stringify(c)))).toEqual([]);
    expect(spy.mock.calls.filter((c) => /DOLT_(RESET|TAG|REVERT)/.test(String(c[0])))).toEqual([]);
  });

  it('a LevelDB store reports "not versioned" and never throws', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ldb-'));
    const store = new GraphKMStore({ dbPath: path.join(dir, 'db'), exportDir: path.join(dir, 'x'), debounceMs: 0 });
    await store.open();
    cleanup.push(() => store.close());
    expect(store.versioned).toBe(false);
    expect(await store.commitVersion('m')).toEqual({ committed: false, reason: 'not-versioned' });
    expect(await store.restoreToTag(TAG('x'))).toEqual({ restored: false, reason: 'not-versioned' });
    expect(await store.revertCommit('x', { entities: [], relations: [] })).toEqual({ status: 'not-versioned' });
    expect(await store.createSnapshotTag(TAG('x'))).toBeNull();
    expect(await store.listSnapshotTags()).toEqual([]);
    expect(await store.entityHistory('x')).toBeNull();
  });
});
