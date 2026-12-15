// DoltPersistence — the Dolt backend of GraphKMStore.
//
// Entities, relations, records and tombstones are rows in a `dolt sql-server`
// database (schema: dolt-schema.ts). Every mutation is row-level SQL in one
// transaction; nothing rewrites the whole graph. Graphology stays the
// in-memory engine; this class only moves rows in and out.
//
// km-core never reads environment variables (D-28): the caller resolves the
// connection and passes it in as `DoltStoreOptions`.
//
// Error messages name `host:port/database` and never the password.

import mysql from 'mysql2/promise';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Entity, Relation, SerializedGraph } from '../types/entity.js';
import { type ExportLayout, domainLayout } from './layout.js';
import { relationKey, TOMBSTONES_ATTR, type Tombstone, type Tombstones } from './merge.js';
import {
  type HydrateReport,
  type PersistenceBackend,
  readMergedSources,
} from './persistence.js';
import {
  canonicalJson,
  DOLT_SCHEMA_STATEMENTS,
  DOLT_TABLES,
  ENTITY_COLUMNS,
  ENTITY_UPSERT,
  entityRow,
  quoteCol,
  RELATION_COLUMNS,
  RELATION_UPSERT,
  relationRow,
  rowToEntity,
  rowToRelation,
  rowToTombstone,
  tombstoneRow,
  type TombstoneKind,
} from './dolt-schema.js';

/** How a store reaches its Dolt database. Either `url`
 *  (`mysql://user:password@host:port`) or the separate fields. */
export interface DoltStoreOptions {
  url?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  /** Database name, `^[A-Za-z][A-Za-z0-9_]{0,63}$`. */
  database: string;
  /** Reads only: writes throw, hydrate imports nothing, no schema is created. */
  readOnly?: boolean;
  /** `CREATE DATABASE IF NOT EXISTS` before connecting. */
  createDatabase?: boolean;
  /** Debounce for commits of writes outside a changeset. Default 5000; 0 = commit at once. */
  commitDebounceMs?: number;
  /** Author of commits km-core makes on its own. Default `km-core <km-core@km-core>`. */
  commitAuthor?: string;
  /** Minimum interval between database-hash checks before reads. Default 1000; 0 = every read. */
  coherenceMs?: number;
  /** Connection pool size. Default 4. */
  poolSize?: number;
  /** How long to keep retrying the first connection. Default 30000. */
  connectTimeoutMs?: number;
}

export const DOLT_DATABASE_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const DOLT_DEFAULT_AUTHOR = 'km-core <km-core@km-core>';

interface ResolvedConn {
  host: string;
  port: number;
  user: string;
  password?: string;
  database: string;
}

function resolveConn(opts: DoltStoreOptions): ResolvedConn {
  if (!DOLT_DATABASE_RE.test(opts.database ?? '')) {
    throw new Error(`km-core/dolt: invalid database name ${JSON.stringify(opts.database)}`);
  }
  let host = opts.host ?? '127.0.0.1';
  let port = opts.port ?? 3306;
  let user = opts.user ?? 'root';
  let password = opts.password;
  if (opts.url) {
    const u = new URL(opts.url);
    if (u.protocol !== 'mysql:') throw new Error(`km-core/dolt: unsupported URL scheme '${u.protocol}'`);
    host = u.hostname || host;
    if (u.port) port = Number(u.port);
    if (u.username) user = decodeURIComponent(u.username);
    if (u.password) password = decodeURIComponent(u.password);
  }
  return { host, port, user, ...(password ? { password } : {}), database: opts.database };
}

function where(c: ResolvedConn): string {
  return `${c.host}:${c.port}/${c.database}`;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run `fn` until it succeeds or `timeoutMs` has passed, backing off 250 ms → 4 s. */
async function withRetry<T>(fn: () => Promise<T>, timeoutMs: number, c: ResolvedConn): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let delay = 250;
  let last: unknown;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (Date.now() + delay > deadline) break;
      await sleep(delay);
      delay = Math.min(delay * 2, 4000);
    }
  }
  throw new Error(
    `km-core/dolt: cannot reach Dolt at ${where(c)} within ${Math.round(timeoutMs / 1000)}s ` +
      `— is the dolt sql-server (supervisord program 'dolt') running? Last error: ${errMessage(last)}`,
  );
}

async function serverConnection(opts: DoltStoreOptions) {
  const c = resolveConn(opts);
  return withRetry(
    () => mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password }),
    opts.connectTimeoutMs ?? 30000,
    c,
  );
}

/** `CREATE DATABASE IF NOT EXISTS <database>` on the server `opts` names. */
export async function createDoltDatabase(opts: DoltStoreOptions): Promise<void> {
  const c = resolveConn(opts);
  const conn = await serverConnection(opts);
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${c.database}\``);
  } finally {
    await conn.end();
  }
}

/** `DROP DATABASE IF EXISTS <database>` on the server `opts` names. */
export async function dropDoltDatabase(opts: DoltStoreOptions): Promise<void> {
  const c = resolveConn(opts);
  const conn = await serverConnection(opts);
  try {
    await conn.query(`DROP DATABASE IF EXISTS \`${c.database}\``);
  } finally {
    await conn.end();
  }
}

/** A relation by its identity. */
export interface RelationTriple {
  from: string;
  type: string;
  to: string;
}

/** Row-level changes applied in one transaction by `applyChanges`. */
export interface DoltChanges {
  upsertEntities?: Array<{ key: string; attributes: Entity }>;
  /** Entity ids; their incident relations are deleted with them. */
  deleteEntities?: string[];
  upsertRelations?: Array<RelationTriple & { attributes: Relation }>;
  deleteRelations?: RelationTriple[];
  upsertTombstones?: Array<{ kind: TombstoneKind; key: string; tombstone: Tombstone }>;
  deleteTombstones?: Array<{ kind: TombstoneKind; key: string }>;
}

/** Rows written by `syncGraph`. */
export interface SyncStats {
  entitiesWritten: number;
  entitiesDeleted: number;
  relationsWritten: number;
  relationsDeleted: number;
  tombstonesWritten: number;
  tombstonesDeleted: number;
  /** Relations skipped because an endpoint is not in the target graph. */
  relationsSkipped: number;
}

export interface DoltPersistenceOptions {
  domains?: readonly string[];
  layout?: ExportLayout;
}

const ENTITY_CHUNK = 200;
const RELATION_CHUNK = 1000;
const KEY_CHUNK = 200;
const GRAPH_OPTIONS = { type: 'directed', multi: true, allowSelfLoops: true };
/** The `records` prefix that holds graph-level attributes (the one prefix
 *  callers may not use). */
const GRAPH_PREFIX = 'graph';
const GRAPH_ATTRS_ID = 'attributes';

function chunks<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

function placeholders(width: number, rows: number): string {
  const one = `(${new Array(width).fill('?').join(', ')})`;
  return new Array(rows).fill(one).join(', ');
}

/** Simulate a row round trip, for comparing a graph value with a stored row. */
function columnsOf(values: unknown[], columns: readonly string[], json: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  columns.forEach((c, i) => {
    const v = values[i];
    out[c] = json.has(c) && typeof v === 'string' ? JSON.parse(v) : v;
  });
  return out;
}
const ENTITY_JSON = new Set(['created_by', 'legacy_id', 'enriched_context', 'metadata', 'embedding', 'extra']);
const RELATION_JSON = new Set(['metadata', 'extra']);

function entityFingerprint(key: string, attrs: Entity): string {
  return canonicalJson(rowToEntity(columnsOf(entityRow(attrs, key), ENTITY_COLUMNS, ENTITY_JSON)));
}

function relationFingerprint(t: RelationTriple, attrs: Relation): string {
  return canonicalJson(
    rowToRelation(columnsOf(relationRow(attrs, t.from, t.type, t.to), RELATION_COLUMNS, RELATION_JSON)),
  );
}

function graphAttributesWithout(attrs: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs ?? {})) if (k !== TOMBSTONES_ATTR && v !== undefined) out[k] = v;
  return out;
}

export class DoltPersistence implements PersistenceBackend {
  readonly options: DoltStoreOptions;
  readonly readOnly: boolean;
  private readonly conn: ResolvedConn;
  private readonly layout: ExportLayout;
  private pool: Pool | null = null;
  private ready: Promise<void> | null = null;
  private mutex: Promise<unknown> = Promise.resolve();
  lastReport: HydrateReport | null = null;
  /** What the last hydrate wrote into the database (null: read-only or nothing merged). */
  lastSync: SyncStats | null = null;

  constructor(opts: DoltStoreOptions, exportDir: string, popts?: DoltPersistenceOptions) {
    this.options = { ...opts };
    this.readOnly = opts.readOnly === true;
    this.conn = resolveConn(opts);
    this.layout = popts?.layout ?? domainLayout(exportDir, popts?.domains ?? ['general']);
  }

  /** `host:port/database` — for logs; never includes the password. */
  get location(): string {
    return where(this.conn);
  }

  get database(): string {
    return this.conn.database;
  }

  // ------------------------------------------------------------------
  // Connection and schema
  // ------------------------------------------------------------------

  /** Connect (with backoff) and make sure the schema exists. Idempotent. */
  connect(): Promise<void> {
    if (!this.ready) {
      this.ready = this.doConnect().catch((err) => {
        this.ready = null;
        const p = this.pool;
        this.pool = null;
        if (p) void p.end().catch(() => undefined);
        throw err;
      });
    }
    return this.ready;
  }

  private async doConnect(): Promise<void> {
    if (this.options.createDatabase && !this.readOnly) await createDoltDatabase(this.options);
    const c = this.conn;
    this.pool = mysql.createPool({
      host: c.host,
      port: c.port,
      user: c.user,
      password: c.password,
      database: c.database,
      connectionLimit: this.options.poolSize ?? 4,
      waitForConnections: true,
      charset: 'utf8mb4',
    });
    const pool = this.pool;
    await withRetry(() => pool.query('SELECT 1'), this.options.connectTimeoutMs ?? 30000, c);
    await this.ensureSchema();
  }

  private async db(): Promise<Pool> {
    await this.connect();
    return this.pool!;
  }

  /** Run one statement on the pool. Values are always bound. */
  async query<T extends RowDataPacket = RowDataPacket>(sql: string, params: unknown[] = []): Promise<T[]> {
    const pool = await this.db();
    const [rows] = await pool.query<T[]>(sql, params);
    return rows;
  }

  private async ensureSchema(): Promise<void> {
    const pool = this.pool!;
    if (this.readOnly) {
      const [rows] = await pool.query<RowDataPacket[]>(`SHOW TABLES LIKE 'entities'`);
      if (rows.length === 0) {
        throw new Error(`km-core/dolt: ${this.location} has no km-core schema (a read-only store cannot create it)`);
      }
      return;
    }
    for (const stmt of DOLT_SCHEMA_STATEMENTS) await pool.query(stmt);
    const [status] = await pool.query<RowDataPacket[]>(
      `SELECT table_name FROM dolt_status WHERE status = 'new table'`,
    );
    const fresh = status.map((r) => String(r.table_name)).filter((t) => (DOLT_TABLES as readonly string[]).includes(t));
    if (fresh.length === 0) return;
    const conn = await pool.getConnection();
    try {
      await conn.query(`CALL DOLT_ADD(${fresh.map(() => '?').join(', ')})`, fresh);
      await conn.query(`CALL DOLT_COMMIT('-m', ?, '--author', ?)`, [
        'km-core: schema',
        this.options.commitAuthor ?? DOLT_DEFAULT_AUTHOR,
      ]);
    } finally {
      conn.release();
    }
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error(`km-core/dolt: ${this.location} is opened read-only`);
  }

  /** Commit all working changes. Returns false when there was nothing to commit. */
  async commitAll(message: string, author?: string): Promise<boolean> {
    this.assertWritable();
    const pool = await this.db();
    try {
      await pool.query(`CALL DOLT_COMMIT('-a', '-m', ?, '--author', ?)`, [
        message,
        author ?? this.options.commitAuthor ?? DOLT_DEFAULT_AUTHOR,
      ]);
      return true;
    } catch (err) {
      if (/nothing to commit/i.test(errMessage(err))) return false;
      throw err;
    }
  }

  // ------------------------------------------------------------------
  // Graph
  // ------------------------------------------------------------------

  /** The stored graph. Edge keys are `relationKey(from, type, to)`. */
  async readGraph(): Promise<SerializedGraph> {
    const pool = await this.db();
    const [[ents], [rels], [stones], [attrs]] = await Promise.all([
      pool.query<RowDataPacket[]>(`SELECT * FROM entities ORDER BY id`),
      pool.query<RowDataPacket[]>(`SELECT * FROM relations ORDER BY from_id, type, to_id`),
      pool.query<RowDataPacket[]>(`SELECT kind, \`key\`, at, meta FROM tombstones`),
      pool.query<RowDataPacket[]>(`SELECT value FROM records WHERE prefix = ? AND id = ?`, [
        GRAPH_PREFIX,
        GRAPH_ATTRS_ID,
      ]),
    ]);
    const tomb: Tombstones = { entities: {}, relations: {} };
    for (const r of stones) {
      (r.kind === 'entity' ? tomb.entities : tomb.relations)[String(r.key)] = rowToTombstone(r);
    }
    const extraAttrs = (attrs[0]?.value ?? {}) as Record<string, unknown>;
    return {
      attributes: { ...extraAttrs, [TOMBSTONES_ATTR]: tomb },
      options: { ...GRAPH_OPTIONS },
      nodes: ents.map((r) => ({ key: String(r.id), attributes: rowToEntity(r) })),
      edges: rels.map((r) => ({
        key: relationKey(String(r.from_id), String(r.type), String(r.to_id)),
        source: String(r.from_id),
        target: String(r.to_id),
        attributes: rowToRelation(r),
      })),
    };
  }

  /**
   * Load the database and merge the JSON exports over it. Unless read-only,
   * whatever the exports add or change is written back (one commit), so the
   * database holds the merged graph.
   */
  async hydrate(): Promise<SerializedGraph | null> {
    const stored = await this.readGraph();
    const t = stored.attributes[TOMBSTONES_ATTR] as Tombstones;
    const empty =
      stored.nodes.length === 0 &&
      stored.edges.length === 0 &&
      Object.keys(t.entities).length === 0 &&
      Object.keys(t.relations).length === 0;
    const { graph: merged, report } = await readMergedSources(this.layout, empty ? null : stored);
    this.lastReport = report;

    let imported = 'read-only, nothing imported';
    this.lastSync = null;
    if (!this.readOnly && merged) {
      const s = await this.syncGraph(merged, stored);
      this.lastSync = s;
      const e = s.entitiesWritten + s.entitiesDeleted;
      const r = s.relationsWritten + s.relationsDeleted;
      const n = e + r + s.tombstonesWritten + s.tombstonesDeleted;
      if (n > 0) await this.commitAll(`km-core: import JSON exports (${e} entities, ${r} relations)`);
      imported = `imported ${e} entity, ${r} relation, ${s.tombstonesWritten + s.tombstonesDeleted} tombstone row change(s)`;
    } else if (!this.readOnly) {
      imported = 'nothing imported';
    }
    process.stderr.write(
      `[km-core/dolt] hydrate: ${merged === null ? 'nothing to load (empty graph)' :
        `${report.stats.nodes} nodes, ${report.stats.edges} edges`} — Dolt ${this.location} ` +
        `${empty ? 'empty' : `${stored.nodes.length} nodes`}, ${report.files.length} JSON file(s); ` +
        `${report.stats.replaced} newer copies taken, ${report.stats.tombstoned} tombstoned, ` +
        `${report.stats.dangling} relations to absent entities kept aside; ${imported}\n`,
    );
    return merged;
  }

  /** Re-merge the JSON exports over `base` (the live graph on a reload). */
  async readMerged(base: SerializedGraph | null): Promise<SerializedGraph | null> {
    const { graph, report } = await readMergedSources(this.layout, base);
    this.lastReport = report;
    return graph;
  }

  /**
   * Make the database equal `target`: diff it against the stored rows (by
   * canonical key-sorted JSON) and write only the differences, in one
   * transaction. Relations whose endpoint is not in `target` are skipped
   * (merge's "dangling" set). Records other than the graph attributes are
   * untouched.
   */
  async syncGraph(target: SerializedGraph, current?: SerializedGraph): Promise<SyncStats> {
    this.assertWritable();
    const cur = current ?? (await this.readGraph());
    const stats: SyncStats = {
      entitiesWritten: 0,
      entitiesDeleted: 0,
      relationsWritten: 0,
      relationsDeleted: 0,
      tombstonesWritten: 0,
      tombstonesDeleted: 0,
      relationsSkipped: 0,
    };
    const changes: Required<DoltChanges> = {
      upsertEntities: [],
      deleteEntities: [],
      upsertRelations: [],
      deleteRelations: [],
      upsertTombstones: [],
      deleteTombstones: [],
    };

    const curNodes = new Map(cur.nodes.map((n) => [n.key, entityFingerprint(n.key, n.attributes)]));
    const want = new Set<string>();
    for (const n of target.nodes) {
      want.add(n.key);
      if (curNodes.get(n.key) !== entityFingerprint(n.key, n.attributes)) {
        changes.upsertEntities.push({ key: n.key, attributes: n.attributes });
      }
    }
    for (const k of curNodes.keys()) if (!want.has(k)) changes.deleteEntities.push(k);

    const tripleOf = (e: SerializedGraph['edges'][number]): RelationTriple => ({
      from: e.source,
      type: String((e.attributes as { type?: unknown } | undefined)?.type ?? ''),
      to: e.target,
    });
    const curEdges = new Map<string, string>();
    for (const e of cur.edges) {
      const t = tripleOf(e);
      curEdges.set(relationKey(t.from, t.type, t.to), relationFingerprint(t, e.attributes));
    }
    const wantEdges = new Set<string>();
    for (const e of target.edges) {
      const t = tripleOf(e);
      if (!want.has(t.from) || !want.has(t.to)) {
        stats.relationsSkipped++;
        continue;
      }
      const k = relationKey(t.from, t.type, t.to);
      if (wantEdges.has(k)) continue;
      wantEdges.add(k);
      if (curEdges.get(k) !== relationFingerprint(t, e.attributes)) {
        changes.upsertRelations.push({ ...t, attributes: e.attributes });
      }
    }
    const deletedEntities = new Set(changes.deleteEntities);
    for (const e of cur.edges) {
      const t = tripleOf(e);
      const k = relationKey(t.from, t.type, t.to);
      if (wantEdges.has(k)) continue;
      // Rows incident to a deleted entity go with it in applyChanges.
      if (!deletedEntities.has(t.from) && !deletedEntities.has(t.to)) changes.deleteRelations.push(t);
      stats.relationsDeleted++;
    }

    const curT = (cur.attributes?.[TOMBSTONES_ATTR] ?? { entities: {}, relations: {} }) as Tombstones;
    const wantT = (target.attributes?.[TOMBSTONES_ATTR] ?? { entities: {}, relations: {} }) as Tombstones;
    for (const [kind, field] of [['entity', 'entities'], ['relation', 'relations']] as const) {
      const have = curT[field] ?? {};
      const need = wantT[field] ?? {};
      for (const [key, tombstone] of Object.entries(need)) {
        if (canonicalJson(have[key]) !== canonicalJson(tombstone)) changes.upsertTombstones.push({ kind, key, tombstone });
      }
      for (const key of Object.keys(have)) if (!(key in need)) changes.deleteTombstones.push({ kind, key });
    }

    const curAttrs = graphAttributesWithout(cur.attributes);
    const wantAttrs = graphAttributesWithout(target.attributes);
    const attrsChanged = canonicalJson(curAttrs) !== canonicalJson(wantAttrs);

    stats.entitiesWritten = changes.upsertEntities.length;
    stats.entitiesDeleted = changes.deleteEntities.length;
    stats.relationsWritten = changes.upsertRelations.length;
    stats.tombstonesWritten = changes.upsertTombstones.length;
    stats.tombstonesDeleted = changes.deleteTombstones.length;

    const any =
      stats.entitiesWritten + stats.entitiesDeleted + stats.relationsWritten + stats.relationsDeleted +
      stats.tombstonesWritten + stats.tombstonesDeleted > 0;
    if (any || attrsChanged) {
      await this.transaction(async (conn) => {
        await this.applyOn(conn, changes);
        if (attrsChanged) await this.writeGraphAttributes(conn, wantAttrs);
      });
    }
    return stats;
  }

  /** Apply row-level changes in ONE transaction; rolled back on error. */
  async applyChanges(changes: DoltChanges): Promise<void> {
    this.assertWritable();
    await this.transaction((conn) => this.applyOn(conn, changes));
  }

  /**
   * Replace every entity, relation and tombstone (and the graph attributes)
   * with `graph`, in one transaction. Records are untouched.
   */
  async replaceAll(graph: SerializedGraph): Promise<void> {
    this.assertWritable();
    const keys = new Set(graph.nodes.map((n) => n.key));
    const t = (graph.attributes?.[TOMBSTONES_ATTR] ?? { entities: {}, relations: {} }) as Tombstones;
    await this.transaction(async (conn) => {
      await conn.query('DELETE FROM relations');
      await conn.query('DELETE FROM entities');
      await conn.query('DELETE FROM tombstones');
      const seen = new Set<string>();
      await this.applyOn(conn, {
        upsertEntities: graph.nodes.map((n) => ({ key: n.key, attributes: n.attributes })),
        upsertRelations: graph.edges
          .map((e) => ({
            from: e.source,
            type: String((e.attributes as { type?: unknown } | undefined)?.type ?? ''),
            to: e.target,
            attributes: e.attributes,
          }))
          .filter((r) => {
            const k = relationKey(r.from, r.type, r.to);
            if (!keys.has(r.from) || !keys.has(r.to) || seen.has(k)) return false;
            seen.add(k);
            return true;
          }),
        upsertTombstones: [
          ...Object.entries(t.entities ?? {}).map(([key, tombstone]) => ({ kind: 'entity' as const, key, tombstone })),
          ...Object.entries(t.relations ?? {}).map(([key, tombstone]) => ({ kind: 'relation' as const, key, tombstone })),
        ],
      });
      await this.writeGraphAttributes(conn, graphAttributesWithout(graph.attributes));
    });
  }

  private async writeGraphAttributes(conn: PoolConnection, attrs: Record<string, unknown>): Promise<void> {
    if (Object.keys(attrs).length === 0) {
      await conn.query('DELETE FROM records WHERE prefix = ? AND id = ?', [GRAPH_PREFIX, GRAPH_ATTRS_ID]);
    } else {
      await conn.query(
        'INSERT INTO records (prefix, id, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
        [GRAPH_PREFIX, GRAPH_ATTRS_ID, JSON.stringify(attrs)],
      );
    }
  }

  /** Serialise writers inside this process; Dolt handles other processes. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(fn, fn);
    this.mutex = run.catch(() => undefined);
    return run;
  }

  /** One SQL transaction on one connection, under the writer mutex. */
  async transaction<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
    const pool = await this.db();
    return this.serial(async () => {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        try {
          const out = await fn(conn);
          await conn.commit();
          return out;
        } catch (err) {
          await conn.rollback().catch(() => undefined);
          throw err;
        }
      } finally {
        conn.release();
      }
    });
  }

  private async applyOn(conn: PoolConnection, c: DoltChanges): Promise<void> {
    const ecols = ENTITY_COLUMNS.map(quoteCol).join(', ');
    for (const part of chunks(c.upsertEntities ?? [], ENTITY_CHUNK)) {
      await conn.query(
        `INSERT INTO entities (${ecols}) VALUES ${placeholders(ENTITY_COLUMNS.length, part.length)} ` +
          `ON DUPLICATE KEY UPDATE ${ENTITY_UPSERT}`,
        part.flatMap((e) => entityRow(e.attributes, e.key)),
      );
    }
    const rcols = RELATION_COLUMNS.map(quoteCol).join(', ');
    for (const part of chunks(c.upsertRelations ?? [], RELATION_CHUNK)) {
      await conn.query(
        `INSERT INTO relations (${rcols}) VALUES ${placeholders(RELATION_COLUMNS.length, part.length)} ` +
          `ON DUPLICATE KEY UPDATE ${RELATION_UPSERT}`,
        part.flatMap((r) => relationRow(r.attributes, r.from, r.type, r.to)),
      );
    }
    for (const part of chunks(c.deleteRelations ?? [], KEY_CHUNK)) {
      await conn.query(
        `DELETE FROM relations WHERE ${part.map(() => '(from_id = ? AND `type` = ? AND to_id = ?)').join(' OR ')}`,
        part.flatMap((r) => [r.from, r.type, r.to]),
      );
    }
    for (const part of chunks(c.deleteEntities ?? [], KEY_CHUNK)) {
      const ph = part.map(() => '?').join(', ');
      // D-08: relations go before their entity, inside the same transaction.
      await conn.query(`DELETE FROM relations WHERE from_id IN (${ph}) OR to_id IN (${ph})`, [...part, ...part]);
      await conn.query(`DELETE FROM entities WHERE id IN (${ph})`, part);
    }
    for (const part of chunks(c.upsertTombstones ?? [], KEY_CHUNK)) {
      await conn.query(
        `INSERT INTO tombstones (kind, \`key\`, at, meta) VALUES ${placeholders(4, part.length)} ` +
          'ON DUPLICATE KEY UPDATE at = VALUES(at), meta = VALUES(meta)',
        part.flatMap((t) => tombstoneRow(t.kind, t.key, t.tombstone)),
      );
    }
    for (const part of chunks(c.deleteTombstones ?? [], KEY_CHUNK)) {
      await conn.query(
        `DELETE FROM tombstones WHERE ${part.map(() => '(kind = ? AND `key` = ?)').join(' OR ')}`,
        part.flatMap((t) => [t.kind, t.key]),
      );
    }
  }

  /** No-op: every write is already row-level SQL. */
  async persistGraph(_serialized: SerializedGraph): Promise<void> {
    /* nothing to do */
  }

  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = null;
    this.ready = null;
    if (pool) await pool.end();
  }

  // ------------------------------------------------------------------
  // Keyed records (changesets, producer settings). `graph` is reserved.
  // ------------------------------------------------------------------

  private static checkPrefix(prefix: string): void {
    if (prefix === GRAPH_PREFIX) throw new Error("record prefix 'graph' is reserved");
  }

  async putRecord(prefix: string, id: string, value: unknown): Promise<void> {
    DoltPersistence.checkPrefix(prefix);
    this.assertWritable();
    const json = JSON.stringify(value);
    await this.query(
      'INSERT INTO records (prefix, id, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
      [prefix, id, json === undefined ? null : json],
    );
  }

  async getRecord<T>(prefix: string, id: string): Promise<T | undefined> {
    DoltPersistence.checkPrefix(prefix);
    const rows = await this.query('SELECT value FROM records WHERE prefix = ? AND id = ?', [prefix, id]);
    const v = rows[0]?.value;
    return v === null || v === undefined ? undefined : (v as T);
  }

  async deleteRecord(prefix: string, id: string): Promise<void> {
    DoltPersistence.checkPrefix(prefix);
    this.assertWritable();
    await this.query('DELETE FROM records WHERE prefix = ? AND id = ?', [prefix, id]);
  }

  async listRecords<T>(prefix: string): Promise<T[]> {
    DoltPersistence.checkPrefix(prefix);
    const rows = await this.query('SELECT value FROM records WHERE prefix = ? ORDER BY id', [prefix]);
    return rows.filter((r) => r.value !== null && r.value !== undefined).map((r) => r.value as T);
  }
}
