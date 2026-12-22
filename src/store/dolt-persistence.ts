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
import { SNAPSHOT_ID_REGEX } from '../snapshots/SnapshotManager.js';
import { relationKey, TOMBSTONES_ATTR, type Tombstone, type Tombstones } from './merge.js';
import {
  type HydrateReport,
  type PersistenceBackend,
  readMergedSources,
} from './persistence.js';
import {
  canonicalJson,
  DOLT_INDEX_MIGRATIONS,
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
/** A Dolt commit hash (base32, 32 characters). */
export const DOLT_HASH_RE = /^[0-9a-v]{32}$/;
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

/** Server answers that waiting cannot change: the server is up and said no. */
const PERMANENT_ERRORS = new Set(['ER_BAD_DB_ERROR', 'ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR']);

/** Run `fn` until it succeeds or `timeoutMs` has passed, backing off 250 ms → 4 s.
 *  A permanent server answer (PERMANENT_ERRORS) fails at once. */

async function withRetry<T>(fn: () => Promise<T>, timeoutMs: number, c: ResolvedConn): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let delay = 250;
  let last: unknown;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && PERMANENT_ERRORS.has(code)) {
        throw new Error(`km-core/dolt: ${where(c)}: ${errMessage(err)}`);
      }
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

export interface CommitResult {
  committed: boolean;
  /** HEAD after the commit (absent when nothing was committed). */
  hash?: string;
  before: string;
  after: string;
}

export interface TagInfo {
  name: string;
  commit: string;
  tagger: string;
  email: string;
  date: string;
  message: string;
}

/** Everything one commit changed. */
export interface CommitTouches {
  entities: string[];
  relations: RelationTriple[];
  /** Changed `records` rows. */
  records: number;
  tombstones: Array<{ kind: TombstoneKind; key: string }>;
}

/** One commit in an entity's history. */
export interface EntityHistoryEntry {
  commit: string;
  change: 'added' | 'modified' | 'removed';
  author: string;
  email: string;
  date: string;
  message: string;
}

/** One commit in `dolt_log` with its per-diff-type entity counts. */
export interface CommitLogEntry {
  commit: string;
  committer: string;
  email: string;
  /** ISO-8601. */
  date: string;
  message: string;
  entitiesAdded: number;
  entitiesModified: number;
  entitiesRemoved: number;
  /** Entities this commit added (capped at ADDED_LIMIT), with their
   *  ontology class. A Digest also lists the observations it was built
   *  from (its `derivedFrom` relations). */
  added: CommitAddedEntity[];
}

export interface CommitAddedEntity {
  id: string;
  ontologyClass: string | null;
  derivedFrom?: string[];
}

const ADDED_LIMIT = 20;

/** One entity row of a commit's diff, with the sanitized fields the
 *  timeline needs. Descriptions are truncated; embeddings never leave. */
export interface CommitDetailEntity {
  id: string;
  name: string | null;
  change: 'added' | 'modified' | 'removed';
  ontologyClass: string | null;
  description: string | null;
  /** Whitelisted, human-readable metadata (agent, project, theme, files,
   *  quality, source counts). Never the raw conversation `messages`. */
  info: CommitEntityInfo;
}

export interface CommitEntityInfo {
  agent?: string;
  project?: string;
  /** Digest theme. */
  theme?: string;
  quality?: string;
  date?: string;
  filesTouched?: string[];
  /** How many observations a digest consolidates. */
  sourceCount?: number;
  observationIds?: string[];
}

function pickInfo(meta: unknown): CommitEntityInfo {
  const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
  const agents = strs(m.agents);
  const info: CommitEntityInfo = {};
  const agent = str(m.agent) ?? (agents && agents.length > 0 ? agents.join(', ') : undefined);
  if (agent) info.agent = agent;
  for (const k of ['project', 'theme', 'quality', 'date'] as const) {
    const v = str(m[k]);
    if (v) info[k] = v;
  }
  const files = strs(m.files_touched);
  if (files && files.length > 0) info.filesTouched = files.slice(0, 50);
  const obs = strs(m.observation_ids);
  if (obs && obs.length > 0) info.observationIds = obs.slice(0, 200);
  if (typeof m.sourceCount === 'number') info.sourceCount = m.sourceCount;
  else if (obs) info.sourceCount = obs.length;
  return info;
}

/** Everything one commit changed, in the shape the history routes serve.
 *  The commit's log row plus its entity diff rows (sanitized state at that
 *  commit) and the changed row counts of the other tables. */
export interface CommitDetail {
  commit: string;
  committer: string;
  email: string;
  /** ISO-8601. */
  date: string;
  message: string;
  entities: CommitDetailEntity[];
  /** `relations` rows whose content changed in this commit. */
  relationsChanged: number;
  /** `records` rows whose content changed in this commit. */
  recordsChanged: number;
}

/** Description length served in history responses. */
const COMMIT_DESCRIPTION_LIMIT = 2000;

/** One observation, digest or insight on the knowledge timeline, at its own
 *  date (the entity's `created_at`, not the commit that wrote it). */
export interface KnowledgeTimelineItem {
  id: string;
  kind: 'Observation' | 'Digest' | 'Insight';
  /** ISO-8601: when the observed work happened / the digest or insight was made. */
  date: string;
  /** Readable title: an observation's Intent line, a digest's theme, an insight's topic. */
  title: string;
  project: string | null;
  agent: string | null;
  quality: string | null;
  /** Ids of the entities this one was built from: an observation's for a
   *  digest (`derivedFrom`), a digest's for an insight (`synthesizedFrom`). */
  sources: string[];
}

export interface KnowledgeTimeline {
  items: KnowledgeTimelineItem[];
  /** Items per kind in the whole range, before `limit`. */
  totals: Record<'Observation' | 'Digest' | 'Insight', number>;
}

/** One entity of the knowledge timeline in full (sanitized). */
export interface KnowledgeTimelineDetail extends KnowledgeTimelineItem {
  description: string | null;
  info: CommitEntityInfo;
  /** The entities built from this one (the inverse of `sources`). */
  usedBy: Array<{ id: string; kind: string; title: string; date: string }>;
}

const TIMELINE_CLASSES = ['Observation', 'Digest', 'Insight'] as const;
/** Lineage edge types per kind. `derived_from` is the one name lineage is
 *  written under now; the older per-kind names stay readable because every
 *  commit before the rename carries them, and the timeline reads history. */
const TIMELINE_LINK_TYPES: Record<string, string[]> = {
  Digest: ['derived_from', 'derivedFrom'],
  Insight: ['derived_from', 'synthesizedFrom'],
};
/** Every lineage edge type, current and historical. */
const LINEAGE_TYPES = ['derived_from', 'derivedFrom', 'synthesizedFrom'];

/** An observation's Intent line, else its name without the "Intent:" prefix. */
function timelineTitle(cls: string, name: string, description: string | null, meta: Record<string, unknown>): string {
  if (cls === 'Observation' && description) {
    const m = /^\s*Intent:\s*(.+)$/m.exec(description);
    if (m) return m[1].trim().slice(0, 200);
  }
  if (cls === 'Digest' && typeof meta.theme === 'string' && meta.theme) return meta.theme.slice(0, 200);
  return name.replace(/^Intent:\s*/, '').slice(0, 200);
}

function parseMeta(v: unknown): Record<string, unknown> {
  if (v == null) return {};
  if (typeof v === 'string') {
    try { return JSON.parse(v) as Record<string, unknown>; } catch { return {}; }
  }
  return typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  const d = new Date(String(v).replace(' ', 'T') + (/[zZ+]/.test(String(v)) ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
}

function toTag(r: RowDataPacket): TagInfo {
  return {
    name: String(r.tag_name),
    commit: String(r.tag_hash),
    tagger: String(r.tagger),
    email: String(r.email),
    date: toIso(r.date),
    message: String(r.message ?? ''),
  };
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

/**
 * The part of the graph a progressive hydration loads in the background:
 * entities of `classes` (matched on `ontology_class` or `entity_type`)
 * created before `before` (ISO-8601). An entity with no `created_at` is
 * never history — it loads with the hot part.
 */
export interface HistoryWindow {
  classes: readonly string[];
  before: string;
}

/** WHERE clause matching a window's entities (bind `historyParams`). */
function historyMatch(w: HistoryWindow): string {
  if (w.classes.length === 0) return 'FALSE';
  const ph = w.classes.map(() => '?').join(', ');
  // COALESCE keeps the predicate two-valued: with a NULL column `IN` is
  // NULL, `NOT (NULL)` is NULL, and the row would match neither the hot read
  // nor any page — it would never load.
  return `(COALESCE(ontology_class, '') IN (${ph}) OR COALESCE(entity_type, '') IN (${ph})) ` +
    `AND created_at IS NOT NULL AND created_at < ?`;
}

function historyParams(w: HistoryWindow): unknown[] {
  return [...w.classes, ...w.classes, w.before];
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
      // Dolt's DATETIMEs (dolt_log, dolt_tags) are UTC; read them as strings.
      dateStrings: true,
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
    if (fresh.length > 0) {
      await this.commitSchema(fresh, 'km-core: schema');
      return; // a fresh table was created with every index already
    }
    const added: string[] = [];
    for (const m of DOLT_INDEX_MIGRATIONS) {
      const [ix] = await pool.query<RowDataPacket[]>(`SHOW INDEX FROM ${m.table} WHERE Key_name = ?`, [m.name]);
      if (ix.length > 0) continue;
      await pool.query(m.ddl);
      added.push(m.name);
      if (!fresh.includes(m.table)) fresh.push(m.table);
    }
    if (added.length > 0) await this.commitSchema(fresh, `km-core: schema (index ${added.join(', ')})`);
  }

  /** Stage `tables` and commit them as a schema change. */
  private async commitSchema(tables: readonly string[], message: string): Promise<void> {
    const conn = await this.pool!.getConnection();
    try {
      await conn.query(`CALL DOLT_ADD(${tables.map(() => '?').join(', ')})`, [...tables]);
      await conn.query(`CALL DOLT_COMMIT('-m', ?, '--author', ?)`, [
        message,
        this.options.commitAuthor ?? DOLT_DEFAULT_AUTHOR,
      ]);
    } finally {
      conn.release();
    }
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error(`km-core/dolt: ${this.location} is opened read-only`);
  }

  /**
   * `DOLT_COMMIT -a` of all working changes, on one connection. "Nothing to
   * commit" is `{ committed: false }`. `before`/`after` are the database
   * hashes around the commit, so a store can tell its own commit from
   * another writer's change.
   *
   * `amend: true` folds the working changes into HEAD instead (message
   * `null` keeps HEAD's message) — a revert's tombstones join the revert
   * commit that way, so one revert stays one commit.
   */
  async commit(message: string | null, author?: string, opts: { amend?: boolean } = {}): Promise<CommitResult> {
    this.assertWritable();
    const pool = await this.db();
    const conn = await pool.getConnection();
    try {
      const before = await DoltPersistence.hashOf(conn);
      let msg = message;
      if (msg === null) {
        if (!opts.amend) throw new Error('km-core/dolt: commit needs a message unless it amends');
        const [m] = await conn.query<RowDataPacket[]>(`SELECT message FROM dolt_log LIMIT 1`);
        msg = String(m[0].message);
      }
      try {
        await conn.query(
          opts.amend
            ? `CALL DOLT_COMMIT('-a', '--amend', '-m', ?, '--author', ?)`
            : `CALL DOLT_COMMIT('-a', '-m', ?, '--author', ?)`,
          [msg, author ?? this.options.commitAuthor ?? DOLT_DEFAULT_AUTHOR],
        );
      } catch (err) {
        if (/nothing to commit/i.test(errMessage(err))) return { committed: false, before, after: before };
        throw err;
      }
      const [rows] = await conn.query<RowDataPacket[]>(`SELECT HASHOF('HEAD') AS h`);
      const after = await DoltPersistence.hashOf(conn);
      return { committed: true, hash: String(rows[0].h), before, after };
    } finally {
      conn.release();
    }
  }

  private static async hashOf(conn: PoolConnection | Pool): Promise<string> {
    const [rows] = await conn.query<RowDataPacket[]>('SELECT DOLT_HASHOF_DB() AS h');
    return String(rows[0].h);
  }

  /** Hash of HEAD's commit. */
  async headHash(): Promise<string> {
    const rows = await this.query(`SELECT HASHOF('HEAD') AS h`);
    return String(rows[0].h);
  }

  /** Hash of the whole database including uncommitted working changes:
   *  changes whenever any writer writes (`DOLT_HASHOF_DB()`, present in
   *  Dolt 2.8.3). */
  async dbHash(): Promise<string> {
    return DoltPersistence.hashOf(await this.db());
  }

  private static checkHash(hash: string): void {
    if (typeof hash !== 'string' || !DOLT_HASH_RE.test(hash)) {
      throw new Error(`km-core/dolt: invalid commit hash ${JSON.stringify(hash)}`);
    }
  }

  private static checkTag(name: string): void {
    if (typeof name !== 'string' || !SNAPSHOT_ID_REGEX.test(name)) {
      throw new Error(`km-core/dolt: invalid tag name ${JSON.stringify(name)}`);
    }
  }

  /** Tag HEAD. Allowed on a read-only store: a tag changes no data. */
  async createTag(name: string, message: string): Promise<TagInfo> {
    DoltPersistence.checkTag(name);
    await this.query(`CALL DOLT_TAG(?, 'HEAD', '-m', ?)`, [name, message]);
    const rows = await this.query(
      'SELECT tag_name, tag_hash, tagger, email, date, message FROM dolt_tags WHERE tag_name = ?',
      [name],
    );
    return toTag(rows[0]);
  }

  /** Tags whose name starts with `prefix`, newest first. */
  async listTags(prefix: string): Promise<TagInfo[]> {
    const rows = await this.query(
      'SELECT tag_name, tag_hash, tagger, email, date, message FROM dolt_tags WHERE tag_name LIKE ? ORDER BY date DESC, tag_name DESC',
      [`${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`],
    );
    return rows.map(toTag);
  }

  /**
   * Move the branch to `ref` (a snapshot tag or a commit hash), keeping the
   * `records` table as it is now: a restore must not roll back changeset
   * records. The kept records are committed when they differ from `ref`'s.
   */
  async resetHard(ref: string): Promise<{ commit: string; recordsKept: boolean }> {
    this.assertWritable();
    if (!DOLT_HASH_RE.test(ref)) DoltPersistence.checkTag(ref);
    const pool = await this.db();
    return this.serial(async () => {
      const conn = await pool.getConnection();
      try {
        const [saved] = await conn.query<RowDataPacket[]>('SELECT prefix, id, value FROM records ORDER BY prefix, id');
        await conn.query(`CALL DOLT_RESET('--hard', ?)`, [ref]);
        const [now] = await conn.query<RowDataPacket[]>('SELECT prefix, id, value FROM records ORDER BY prefix, id');
        const same = canonicalJson(saved) === canonicalJson(now);
        if (!same) {
          await conn.beginTransaction();
          try {
            await conn.query('DELETE FROM records');
            for (const part of chunks(saved, KEY_CHUNK)) {
              await conn.query(
                `INSERT INTO records (prefix, id, value) VALUES ${placeholders(3, part.length)}`,
                part.flatMap((r) => [r.prefix, r.id, r.value === null ? null : JSON.stringify(r.value)]),
              );
            }
            await conn.commit();
          } catch (err) {
            await conn.rollback().catch(() => undefined);
            throw err;
          }
          await conn.query(`CALL DOLT_COMMIT('-a', '-m', ?, '--author', ?)`, [
            `km-core: keep records across restore to ${ref}`,
            this.options.commitAuthor ?? DOLT_DEFAULT_AUTHOR,
          ]);
        }
        const [h] = await conn.query<RowDataPacket[]>(`SELECT HASHOF('HEAD') AS h`);
        return { commit: String(h[0].h), recordsKept: !same };
      } finally {
        conn.release();
      }
    });
  }

  /** What one commit changed, read from `dolt_diff(<hash>~1, <hash>, …)`. */
  async commitTouches(hash: string): Promise<CommitTouches> {
    DoltPersistence.checkHash(hash);
    const parent = `${hash}~1`;
    const [ents, rels, recs, stones] = await Promise.all([
      this.query('SELECT to_id, from_id FROM DOLT_DIFF(?, ?, ?)', [parent, hash, 'entities']),
      this.query(
        'SELECT to_from_id, to_type, to_to_id, from_from_id, from_type, from_to_id FROM DOLT_DIFF(?, ?, ?)',
        [parent, hash, 'relations'],
      ),
      this.query('SELECT COUNT(*) AS n FROM DOLT_DIFF(?, ?, ?)', [parent, hash, 'records']),
      this.query('SELECT to_kind, to_key, from_kind, from_key FROM DOLT_DIFF(?, ?, ?)', [parent, hash, 'tombstones']),
    ]);
    const entities = new Set<string>();
    for (const r of ents) for (const v of [r.to_id, r.from_id]) if (v !== null && v !== undefined) entities.add(String(v));
    const relations = new Map<string, RelationTriple>();
    for (const r of rels) {
      for (const [f, t, o] of [[r.to_from_id, r.to_type, r.to_to_id], [r.from_from_id, r.from_type, r.from_to_id]]) {
        if (f === null || f === undefined) continue;
        const tr = { from: String(f), type: String(t), to: String(o) };
        relations.set(relationKey(tr.from, tr.type, tr.to), tr);
      }
    }
    const tombstones: Array<{ kind: TombstoneKind; key: string }> = [];
    for (const r of stones) {
      for (const [k, key] of [[r.to_kind, r.to_key], [r.from_kind, r.from_key]]) {
        if (k !== null && k !== undefined) tombstones.push({ kind: k as TombstoneKind, key: String(key) });
      }
    }
    return { entities: [...entities], relations: [...relations.values()], records: Number(recs[0]?.n ?? 0), tombstones };
  }

  /** `DOLT_REVERT` of one commit. On error the working set is reset and the
   *  error rethrown. Returns the revert commit's hash. */
  async revert(hash: string, author?: string): Promise<string> {
    this.assertWritable();
    DoltPersistence.checkHash(hash);
    const pool = await this.db();
    return this.serial(async () => {
      const conn = await pool.getConnection();
      try {
        try {
          await conn.query(`CALL DOLT_REVERT(?, '--author', ?)`, [hash, author ?? this.options.commitAuthor ?? DOLT_DEFAULT_AUTHOR]);
        } catch (err) {
          await conn.query(`CALL DOLT_RESET('--hard')`).catch(() => undefined);
          throw err;
        }
        const [h] = await conn.query<RowDataPacket[]>(`SELECT HASHOF('HEAD') AS h`);
        return String(h[0].h);
      } finally {
        conn.release();
      }
    });
  }

  /** Every commit that changed entity `id`, oldest first (uncommitted
   *  working changes excluded). */
  async entityHistory(id: string): Promise<EntityHistoryEntry[]> {
    const rows = await this.query(
      `SELECT d.to_commit AS commit_hash, d.diff_type, l.committer, l.email, l.date, l.message
         FROM dolt_diff_entities d JOIN dolt_log l ON l.commit_hash = d.to_commit
        WHERE (d.to_id = ? OR d.from_id = ?) AND d.to_commit <> 'WORKING'
        ORDER BY l.date ASC, l.commit_order ASC`,
      [id, id],
    );
    return rows.map((r) => ({
      commit: String(r.commit_hash),
      change: String(r.diff_type) as EntityHistoryEntry['change'],
      author: String(r.committer),
      email: String(r.email),
      date: toIso(r.date),
      message: String(r.message),
    }));
  }

  /** Recent commits with per-commit entity diff counts, newest first.
   *  `from`/`to` bound `dolt_log.date` (inclusive, ISO-8601). Uncommitted
   *  working changes are excluded. With `includeEmpty === false` commits
   *  that touched no entities (schema DDL, `km-core: pending writes`
   *  housekeeping) are dropped before `limit` is applied. */
  async commitLog(from?: string, to?: string, limit = 100, includeEmpty = true, offset = 0): Promise<CommitLogEntry[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (from !== undefined) { where.push('l.date >= ?'); params.push(from); }
    if (to !== undefined) { where.push('l.date <= ?'); params.push(to); }
    if (!includeEmpty) {
      where.push(`EXISTS (SELECT 1 FROM dolt_diff_entities d WHERE d.to_commit = l.commit_hash AND d.to_commit <> 'WORKING')`);
    }
    const w = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await this.query(
      `SELECT l.commit_hash, l.committer, l.email, l.date, l.message
         FROM dolt_log l ${w}
        ORDER BY l.date DESC, l.commit_order DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const hashes = rows.map((r) => String(r.commit_hash));
    const counts = new Map<string, { added: number; modified: number; removed: number }>();
    if (hashes.length > 0) {
      const ph = hashes.map(() => '?').join(', ');
      const diffRows = await this.query(
        `SELECT to_commit, diff_type, COUNT(*) AS n
           FROM dolt_diff_entities
          WHERE to_commit IN (${ph}) AND to_commit <> 'WORKING'
          GROUP BY to_commit, diff_type`,
        hashes,
      );
      for (const r of diffRows) {
        const key = String(r.to_commit);
        const s = counts.get(key) ?? { added: 0, modified: 0, removed: 0 };
        const n = Number(r.n ?? 0);
        const t = String(r.diff_type);
        if (t === 'added') s.added += n;
        else if (t === 'modified') s.modified += n;
        else if (t === 'removed') s.removed += n;
        counts.set(key, s);
      }
    }
    const added = new Map<string, CommitAddedEntity[]>();
    if (hashes.length > 0) {
      const ph = hashes.map(() => '?').join(', ');
      const addRows = await this.query(
        `SELECT to_commit, to_id, to_ontology_class
           FROM dolt_diff_entities
          WHERE to_commit IN (${ph}) AND diff_type = 'added'`,
        hashes,
      );
      for (const r of addRows) {
        const key = String(r.to_commit);
        const list = added.get(key) ?? [];
        if (list.length >= ADDED_LIMIT) continue;
        const cls = r.to_ontology_class == null ? null : String(r.to_ontology_class);
        list.push({ id: String(r.to_id), ontologyClass: cls });
        added.set(key, list);
      }
      // A digest's `derivedFrom` relations, read from the relation diff of
      // the commit that added it: retention later deletes most digests
      // together with their relations, so the current table has lost them.
      const digestCommits = [...added.entries()].filter(([, l]) => l.some((e) => e.ontologyClass === 'Digest'));
      if (digestCommits.length > 0) {
        const cph = digestCommits.map(() => '?').join(', ');
        const relRows = await this.query(
          `SELECT to_commit, to_from_id, to_to_id
             FROM dolt_diff_relations
            WHERE to_commit IN (${cph}) AND diff_type = 'added' AND to_type IN (?, ?)`,
          [...digestCommits.map(([c]) => c), ...TIMELINE_LINK_TYPES.Digest],
        );
        const sources = new Map<string, string[]>();
        for (const r of relRows) {
          const k = `${String(r.to_commit)}\u0000${String(r.to_from_id)}`;
          (sources.get(k) ?? sources.set(k, []).get(k)!).push(String(r.to_to_id));
        }
        for (const [c, list] of digestCommits) {
          for (const e of list) if (e.ontologyClass === 'Digest') e.derivedFrom = sources.get(`${c}\u0000${e.id}`) ?? [];
        }
      }
    }
    return rows.map((r) => {
      const c = String(r.commit_hash);
      const s = counts.get(c);
      return {
        commit: c,
        committer: String(r.committer),
        email: String(r.email ?? ''),
        date: toIso(r.date),
        message: String(r.message),
        entitiesAdded: s?.added ?? 0,
        entitiesModified: s?.modified ?? 0,
        entitiesRemoved: s?.removed ?? 0,
        added: added.get(c) ?? [],
      };
    });
  }

  /** One commit's full diff: its log row, its entity diff rows with the
   *  sanitized entity state at that commit, and the changed-row counts of
   *  the other tables. Throws when the commit is not in `dolt_log`. */
  /**
   * Observations, digests and insights at their own dates, oldest first,
   * with the links between them: a digest's `derivedFrom` observations and
   * an insight's `synthesizedFrom` digests. Reads the current tables (the
   * store keeps the full history); bounds and `kinds` narrow it.
   */
  async knowledgeTimeline(
    opts: { from?: string; to?: string; kinds?: string[]; limit?: number } = {},
  ): Promise<KnowledgeTimeline> {
    const kinds = (opts.kinds?.length ? opts.kinds : [...TIMELINE_CLASSES]).filter((k) =>
      (TIMELINE_CLASSES as readonly string[]).includes(k),
    );
    const totals = { Observation: 0, Digest: 0, Insight: 0 };
    if (kinds.length === 0) return { items: [], totals };
    const where = [`ontology_class IN (${kinds.map(() => '?').join(', ')})`];
    const params: unknown[] = [...kinds];
    if (opts.from) { where.push('created_at >= ?'); params.push(opts.from); }
    if (opts.to) { where.push('created_at <= ?'); params.push(opts.to); }
    const rows = await this.query(
      `SELECT id, name, ontology_class,
              COALESCE(NULLIF(created_at, ''), NULLIF(updated_at, ''),
                       JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.createdAt'))) AS created_at,
              LEFT(description, 600) AS description,
              JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.project')) AS project,
              COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.agent')),
                       JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.agents[0]'))) AS agent,
              JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.quality')) AS quality,
              JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.theme')) AS theme,
              JSON_UNQUOTE(JSON_EXTRACT(created_by, '$.agent')) AS created_agent
         FROM entities
        WHERE ${where.join(' AND ')}
        ORDER BY 4 ASC`,
      params,
    );
    for (const r of rows) totals[String(r.ontology_class) as keyof typeof totals]++;
    const limited = opts.limit && rows.length > opts.limit ? rows.slice(rows.length - opts.limit) : rows;

    const linkTypes = [...new Set(kinds.flatMap((k) => TIMELINE_LINK_TYPES[k] ?? []))];
    const sources = new Map<string, string[]>();
    if (linkTypes.length > 0) {
      const rel = await this.query(
        `SELECT from_id, to_id FROM relations WHERE type IN (${linkTypes.map(() => '?').join(', ')})`,
        linkTypes,
      );
      for (const r of rel) {
        const k = String(r.from_id);
        (sources.get(k) ?? sources.set(k, []).get(k)!).push(String(r.to_id));
      }
    }
    const items = limited.map((r): KnowledgeTimelineItem => {
      const cls = String(r.ontology_class) as KnowledgeTimelineItem['kind'];
      const meta: Record<string, unknown> = { theme: r.theme };
      return {
        id: String(r.id),
        kind: cls,
        date: toIso(r.created_at),
        title: timelineTitle(cls, String(r.name ?? ''), r.description == null ? null : String(r.description), meta),
        project: r.project == null ? null : String(r.project),
        agent: r.agent != null ? String(r.agent) : r.created_agent != null ? String(r.created_agent) : null,
        quality: r.quality == null ? null : String(r.quality),
        sources: sources.get(String(r.id)) ?? [],
      };
    });
    return { items, totals };
  }

  /** One timeline entity in full (sanitized: description truncated,
   *  whitelisted metadata, no embedding), with what was built from it.
   *  `id` may also be a legacy id (the dashboard lists digests by theirs);
   *  the result carries the graph id. */
  async knowledgeTimelineDetail(id: string): Promise<KnowledgeTimelineDetail | null> {
    const cols = `SELECT id, name, ontology_class,
              COALESCE(NULLIF(created_at, ''), NULLIF(updated_at, '')) AS created_at,
              description, metadata, created_by
         FROM entities`;
    let rows = await this.query(`${cols} WHERE id = ?`, [id]);
    if (rows.length === 0) {
      rows = await this.query(`${cols} WHERE JSON_UNQUOTE(JSON_EXTRACT(legacy_id, '$.id')) = ? LIMIT 1`, [id]);
    }
    if (rows.length === 0) return null;
    const r = rows[0];
    id = String(r.id);
    const cls = String(r.ontology_class);
    if (!(TIMELINE_CLASSES as readonly string[]).includes(cls)) return null;
    const meta = parseMeta(r.metadata);
    const desc = r.description == null ? null : String(r.description);
    const linkTypes = TIMELINE_LINK_TYPES[cls] ?? [];
    const src = linkTypes.length > 0
      ? (await this.query(
          `SELECT to_id FROM relations WHERE from_id = ? AND type IN (${linkTypes.map(() => '?').join(', ')})`,
          [id, ...linkTypes],
        )).map((x) => String(x.to_id))
      : [];
    const used = await this.query(
      `SELECT e.id, e.name, e.ontology_class, e.created_at,
              JSON_UNQUOTE(JSON_EXTRACT(e.metadata, '$.theme')) AS theme
         FROM relations r JOIN entities e ON e.id = r.from_id
        WHERE r.to_id = ? AND r.type IN (${LINEAGE_TYPES.map(() => '?').join(', ')})
        ORDER BY e.created_at`,
      [id, ...LINEAGE_TYPES],
    );
    const createdBy = parseMeta(r.created_by);
    return {
      id: String(r.id),
      kind: cls as KnowledgeTimelineItem['kind'],
      date: toIso(r.created_at),
      title: timelineTitle(cls, String(r.name ?? ''), desc, meta),
      project: typeof meta.project === 'string' ? meta.project : null,
      agent: typeof meta.agent === 'string'
        ? meta.agent
        : Array.isArray(meta.agents) && typeof meta.agents[0] === 'string'
          ? meta.agents[0]
          : typeof createdBy.agent === 'string' ? createdBy.agent : null,
      quality: typeof meta.quality === 'string' ? meta.quality : null,
      sources: src,
      description: desc == null ? null : desc.slice(0, COMMIT_DESCRIPTION_LIMIT),
      info: pickInfo(meta),
      usedBy: used.map((u) => ({
        id: String(u.id),
        kind: String(u.ontology_class),
        title: timelineTitle(String(u.ontology_class), String(u.name ?? ''), null, { theme: u.theme }),
        date: toIso(u.created_at),
      })),
    };
  }

  async commitDetail(hash: string): Promise<CommitDetail> {
    DoltPersistence.checkHash(hash);
    const logRows = await this.query(
      `SELECT committer, email, date, message FROM dolt_log WHERE commit_hash = ?`,
      [hash],
    );
    if (logRows.length === 0) {
      throw new Error(`km-core/dolt: commit ${hash} not found in dolt_log`);
    }
    const l = logRows[0];
    const diffRows = await this.query(
      `SELECT to_id, from_id, diff_type FROM dolt_diff_entities WHERE to_commit = ?`,
      [hash],
    );
    const state = new Map<string, { name: string | null; cls: string | null; desc: string | null; info: CommitEntityInfo }>();
    for (const ref of [hash, `${hash}~1`]) {
      let rows: RowDataPacket[] = [];
      try {
        rows = await this.query(`SELECT id, name, ontology_class, description, metadata FROM entities AS OF ?`, [ref]);
      } catch {
        rows = []; // the first commit has no parent
      }
      for (const r of rows) {
        const id = String(r.id);
        if (state.has(id)) continue;
        state.set(id, {
          name: r.name == null ? null : String(r.name),
          cls: r.ontology_class == null ? null : String(r.ontology_class),
          desc: r.description == null ? null : String(r.description).slice(0, COMMIT_DESCRIPTION_LIMIT),
          info: pickInfo(r.metadata),
        });
      }
    }
    const rank = { added: 0, modified: 1, removed: 2 } as const;
    const entities = diffRows
      .map((r) => {
        const id = r.to_id != null ? String(r.to_id) : String(r.from_id);
        const s = state.get(id);
        return {
          id,
          name: s?.name ?? null,
          change: String(r.diff_type) as CommitDetailEntity['change'],
          ontologyClass: s?.cls ?? null,
          description: s?.desc ?? null,
          info: s?.info ?? {},
        };
      })
      .sort((a, b) => (rank[a.change] ?? 3) - (rank[b.change] ?? 3) || a.id.localeCompare(b.id));
    const pool = await this.db();
    const countTable = async (table: string): Promise<number> => {
      try {
        const [rows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM DOLT_DIFF(?, ?, ?)`, [`${hash}~1`, hash, table]);
        return Number(rows[0]?.n ?? 0);
      } catch {
        return 0; // the first commit has no parent
      }
    };
    const [relationsChanged, recordsChanged] = await Promise.all([countTable('relations'), countTable('records')]);
    return {
      commit: hash,
      committer: String(l.committer),
      email: String(l.email ?? ''),
      date: toIso(l.date),
      message: String(l.message),
      entities,
      relationsChanged,
      recordsChanged,
    };
  }

  // ------------------------------------------------------------------
  // Graph
  // ------------------------------------------------------------------

  /**
   * The stored graph. Edge keys are `relationKey(from, type, to)`.
   *
   * `defer` leaves out the entities of `defer.classes` (by `ontology_class`
   * or `entity_type`) created before `defer.before` — progressive
   * hydration's hot window. Relations, tombstones and graph attributes are
   * always read whole; a relation to a left-out entity is the caller's to
   * hold until that entity arrives (`readEntityPage`).
   */
  async readGraph(defer?: HistoryWindow): Promise<SerializedGraph> {
    const pool = await this.db();
    const entityQuery = defer
      ? pool.query<RowDataPacket[]>(
          `SELECT * FROM entities WHERE NOT (${historyMatch(defer)}) ORDER BY id`,
          historyParams(defer),
        )
      : pool.query<RowDataPacket[]>(`SELECT * FROM entities ORDER BY id`);
    const [[ents], [rels], [stones], [attrs]] = await Promise.all([
      entityQuery,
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
    return this.hydrateOver(await this.readGraph());
  }

  /**
   * How many entities `readGraph(window)` left out: what the background
   * pages of a progressive hydration will bring in.
   */
  async countHistory(window: HistoryWindow): Promise<number> {
    const rows = await this.query(`SELECT COUNT(*) AS n FROM entities WHERE ${historyMatch(window)}`, historyParams(window));
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * One page of the entities `readGraph(window)` left out, newest first.
   * `after` is the last row of the previous page (keyset paging on
   * `(created_at, id)`, so a page never skips or repeats a row even when
   * timestamps tie).
   */
  async readEntityPage(
    window: HistoryWindow,
    after: { createdAt: string; id: string } | null,
    limit: number,
  ): Promise<SerializedGraph['nodes']> {
    const params: unknown[] = historyParams(window);
    let cursor = '';
    if (after) {
      cursor = ' AND (created_at < ? OR (created_at = ? AND id < ?))';
      params.push(after.createdAt, after.createdAt, after.id);
    }
    params.push(Math.max(1, Math.floor(limit)));
    const rows = await this.query(
      `SELECT * FROM entities WHERE ${historyMatch(window)}${cursor} ORDER BY created_at DESC, id DESC LIMIT ?`,
      params,
    );
    return rows.map((r) => ({ key: String(r.id), attributes: rowToEntity(r) }));
  }

  /**
   * Merge the JSON exports over `stored` (the database's graph, or the live
   * graph once a progressive hydration has loaded all of it) and, unless
   * read-only, write back whatever the exports added or changed (one
   * commit). This is the second half of `hydrate`.
   */
  async hydrateOver(stored: SerializedGraph): Promise<SerializedGraph | null> {
    const t = (stored.attributes[TOMBSTONES_ATTR] as Tombstones | undefined) ?? { entities: {}, relations: {} };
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
      if (n > 0) await this.commit(`km-core: import JSON exports (${e} entities, ${r} relations)`);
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

    // Unchanged rows are the common case (on hydrate, merge hands back the
    // very attribute objects `cur` holds), so reference equality is checked
    // before fingerprinting.
    const curNodes = new Map(cur.nodes.map((n) => [n.key, n.attributes]));
    const want = new Set<string>();
    for (const n of target.nodes) {
      want.add(n.key);
      const have = curNodes.get(n.key);
      if (have === n.attributes) continue;
      if (have === undefined || entityFingerprint(n.key, have) !== entityFingerprint(n.key, n.attributes)) {
        changes.upsertEntities.push({ key: n.key, attributes: n.attributes });
      }
    }
    for (const k of curNodes.keys()) if (!want.has(k)) changes.deleteEntities.push(k);

    const tripleOf = (e: SerializedGraph['edges'][number]): RelationTriple => ({
      from: e.source,
      type: String((e.attributes as { type?: unknown } | undefined)?.type ?? ''),
      to: e.target,
    });
    const curEdges = new Map<string, Relation>();
    for (const e of cur.edges) {
      const t = tripleOf(e);
      curEdges.set(relationKey(t.from, t.type, t.to), e.attributes);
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
      const have = curEdges.get(k);
      if (have === e.attributes) continue;
      if (have === undefined || relationFingerprint(t, have) !== relationFingerprint(t, e.attributes)) {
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

  /** Apply row-level changes in ONE transaction; rolled back on error.
   *  `before`/`after` are the database hashes around it (D-13: a store
   *  adopts `after` when `before` is the hash it last saw). */
  async applyChanges(changes: DoltChanges): Promise<{ before: string; after: string }> {
    this.assertWritable();
    let before = '';
    let after = '';
    await this.transaction(
      async (conn) => {
        before = await DoltPersistence.hashOf(conn);
        await this.applyOn(conn, changes);
      },
      async (conn) => {
        after = await DoltPersistence.hashOf(conn);
      },
    );
    return { before, after };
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
  async transaction<T>(
    fn: (conn: PoolConnection) => Promise<T>,
    afterCommit?: (conn: PoolConnection) => Promise<void>,
  ): Promise<T> {
    const pool = await this.db();
    return this.serial(async () => {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        try {
          const out = await fn(conn);
          await conn.commit();
          if (afterCommit) await afterCommit(conn);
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
