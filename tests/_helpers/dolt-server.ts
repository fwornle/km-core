// A real `dolt sql-server` for integration tests — never a mock.
//
// One server per test file (no globalSetup), so a crash test can own and
// SIGKILL its server. Each server runs in its own temp dir with its own
// DOLT_ROOT_PATH, so the operator's global Dolt config is never touched.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import mysql from 'mysql2/promise';
import { dropDoltDatabase, type DoltStoreOptions } from '../../src/store/dolt-persistence.js';

export const HAS_DOLT = spawnSync('dolt', ['version'], { stdio: 'ignore' }).status === 0;

export interface DoltTestServer {
  host: string;
  port: number;
  dir: string;
  dataDir: string;
  /** Environment the server runs with (DOLT_ROOT_PATH). */
  env: NodeJS.ProcessEnv;
  /** Connection options for `database`. */
  opts(database: string, extra?: Partial<DoltStoreOptions>): DoltStoreOptions;
  /** A raw mysql2 connection (optionally to a database). */
  connect(database?: string): Promise<mysql.Connection>;
  /** SIGTERM and wait for exit. */
  stop(): Promise<void>;
  /** SIGKILL and wait for exit. */
  kill(): Promise<void>;
  /** Respawn on the same data dir and wait until it answers. */
  start(): Promise<void>;
  /** Stop and remove the temp dir. */
  dispose(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function waitExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

export async function startDoltServer(): Promise<DoltTestServer> {
  if (!HAS_DOLT) throw new Error('dolt is not installed (install Dolt 2.8.3)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kmcore-dolt-'));
  const root = path.join(dir, 'root');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, DOLT_ROOT_PATH: root };
  for (const [k, v] of [['user.name', 'km-core-test'], ['user.email', 'km-core-test@km-core']]) {
    const r = spawnSync('dolt', ['config', '--global', '--add', k, v], { env, stdio: 'ignore' });
    if (r.status !== 0) throw new Error(`dolt config ${k} failed`);
  }
  const port = await freePort();
  const host = '127.0.0.1';
  let child: ChildProcess | null = null;
  let log = '';

  const ping = async (): Promise<boolean> => {
    try {
      const c = await mysql.createConnection({ host, port, user: 'root', connectTimeout: 1000 });
      await c.query('SELECT 1');
      await c.end();
      return true;
    } catch {
      return false;
    }
  };

  const start = async (): Promise<void> => {
    log = '';
    child = spawn('dolt', ['sql-server', '--host', host, '--port', String(port), '--data-dir', dataDir], {
      cwd: dir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => { log = (log + d).slice(-4000); });
    child.stderr?.on('data', (d) => { log = (log + d).slice(-4000); });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      if (await ping()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`dolt sql-server did not answer on ${host}:${port} within 20s:\n${log}`);
  };

  const signal = async (sig: NodeJS.Signals): Promise<void> => {
    const c = child;
    child = null;
    if (!c) return;
    c.kill(sig);
    await waitExit(c);
  };

  await start();
  const server: DoltTestServer = {
    host,
    port,
    dir,
    dataDir,
    env,
    opts: (database, extra) => ({ host, port, user: 'root', database, connectTimeoutMs: 5000, ...extra }),
    connect: (database) =>
      mysql.createConnection({ host, port, user: 'root', ...(database ? { database } : {}) }),
    stop: () => signal('SIGTERM'),
    kill: () => signal('SIGKILL'),
    start,
    dispose: async () => {
      await signal('SIGTERM');
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
  return server;
}

export interface TestDatabase {
  name: string;
  drop(): Promise<void>;
}

/** A fresh database name `t_<12 hex>` (created by the store via
 *  `createDatabase`, or here when `create` is true). */
export async function createTestDatabase(server: DoltTestServer, create = true): Promise<TestDatabase> {
  const name = `t_${randomBytes(6).toString('hex')}`;
  if (create) {
    const c = await server.connect();
    await c.query(`CREATE DATABASE \`${name}\``);
    await c.end();
  }
  return { name, drop: () => dropDoltDatabase(server.opts(name)) };
}
