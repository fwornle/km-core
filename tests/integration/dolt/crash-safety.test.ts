// Crash safety on Dolt (plan Step 4): SIGKILL the server in the middle of a
// burst of writes, restart it on the same data dir with no repair step, and
// check what survived.
//
// Measured on Dolt 2.8.3: every write the store acknowledged (SQL
// transaction committed) survives SIGKILL even though no Dolt commit was made
// (commitDebounceMs 5000) — the working set is durable per SQL transaction.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphKMStore, mintEntityId } from '../../../src/index.js';
import { HAS_DOLT, startDoltServer, type DoltTestServer } from '../../_helpers/dolt-server.js';

describe.skipIf(!HAS_DOLT)('Dolt crash safety (SIGKILL during writes)', () => {
  let server: DoltTestServer;
  let tmp: string;

  beforeAll(async () => {
    server = await startDoltServer();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-crash-'));
  }, 30000);
  afterAll(async () => {
    await server?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('every acknowledged write survives a SIGKILL; restart needs no repair', async () => {
    const database = 'crash_db';
    const quiet = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const store = new GraphKMStore({
      dolt: server.opts(database, { createDatabase: true, connectTimeoutMs: 2000 }),
      exportDir: fs.mkdtempSync(path.join(tmp, 'x-')),
      debounceMs: 60_000,
    });
    const ids = Array.from({ length: 200 }, () => mintEntityId());
    const acked: string[] = [];
    let failedAt = -1;
    let killed: Promise<void> | null = null;
    try {
      await store.open();
      for (let i = 0; i < ids.length; i++) {
        try {
          await store.putEntity({ id: ids[i], name: `burst-${i}`, entityType: 'Component', metadata: { i } }, { skipOntologyCheck: true });
          acked.push(ids[i]);
          if (acked.length === 100) killed = server.kill(); // not awaited: writes keep coming
        } catch {
          failedAt = i;
          break;
        }
      }
      await killed;
      await store.close().catch(() => undefined);
    } finally {
      process.stderr.write = quiet;
    }
    expect(acked.length).toBeGreaterThanOrEqual(100);
    expect(failedAt).toBeGreaterThan(-1);

    await server.start(); // same data dir, no repair step
    const conn = await server.connect(database);
    try {
      const [rows] = await conn.query('SELECT id, name, metadata FROM entities');
      const stored = rows as Array<{ id: string; name: string; metadata: { i: number } }>;
      const have = new Set(stored.map((r) => r.id));
      const missing = acked.filter((id) => !have.has(id));
      const unacked = stored.filter((r) => !acked.includes(r.id)).map((r) => r.id);
      process.stdout.write(
        `[crash-safety] acknowledged ${acked.length}, stored ${stored.length}, missing ${missing.length}, ` +
          `stored-but-unacknowledged ${unacked.length} (the in-flight write may land either way)\n`,
      );
      expect(missing).toEqual([]);
      // No partial rows: every stored row is complete, and at most the one
      // in-flight write is present without its acknowledgement.
      expect(unacked.length).toBeLessThanOrEqual(1);
      for (const r of stored) expect(r.name).toBe(`burst-${r.metadata.i}`);
      // the server is fully usable: a new store opens and writes
      const after = new GraphKMStore({ dolt: server.opts(database), exportDir: fs.mkdtempSync(path.join(tmp, 'y-')), debounceMs: 0 });
      await after.open();
      expect((await after.allEntities()).length).toBe(stored.length);
      await after.putEntity({ name: 'after-restart', entityType: 'Component' }, { skipOntologyCheck: true });
      await after.close();
    } finally {
      await conn.end();
    }
  }, 120_000);
});
