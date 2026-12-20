// Dolt schema and lossless row mappers for the Dolt persistence backend.
//
// The graph lives in four tables:
//
//   entities   — one row per entity; the attributes km-core knows get a
//                column, everything else goes to the `extra` JSON column.
//   relations  — PK (from_id, type, to_id), the identity merge.ts uses for a
//                relation. Both endpoints are foreign-key checked.
//   records    — the RecordStore content (changesets, producer settings).
//   tombstones — deletions, in the shape of merge.ts's `Tombstone`.
//
// Round-trip rules (the JSON exports and the LevelDB blob are lossless, so
// the rows must be too):
//
//   - `undefined` maps to NULL, and NULL never comes back as a key.
//   - A string column only takes strings. Any other value of a known string
//     attribute (an explicit `null`, a number, an object) goes to `extra`.
//   - A JSON column takes anything except `null`; an explicit `null` goes to
//     `extra` as `null`. `embedding: []` is stored as `[]`.
//   - `extra` is spread LAST on read, so whatever it holds wins.
//   - mysql2 decodes JSON columns itself; values are never `JSON.parse`d
//     again here.
//   - JSON is written from the app with `JSON.stringify` and bound as a
//     parameter (decision D-09), never built with SQL JSON functions.

import type { Entity, Relation } from '../types/entity.js';
import type { Tombstone } from './merge.js';

const TABLE_OPTS = 'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin';

/** The four `CREATE TABLE IF NOT EXISTS` statements, in dependency order. */
export const DOLT_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS entities (
  id               VARCHAR(64)  NOT NULL PRIMARY KEY,
  name             VARCHAR(512) NOT NULL,
  entity_type      VARCHAR(128),
  ontology_class   VARCHAR(128),
  layer            VARCHAR(32),
  description      LONGTEXT,
  created_at       VARCHAR(40),
  updated_at       VARCHAR(40),
  valid_from       VARCHAR(40),
  valid_until      VARCHAR(40),
  role             VARCHAR(128),
  created_by       JSON,
  legacy_id        JSON,
  enriched_context JSON,
  metadata         JSON,
  embedding        JSON,
  extra            JSON,
  KEY ix_class (ontology_class),
  KEY ix_class_created (ontology_class, created_at),
  KEY ix_name (name(191))
) ${TABLE_OPTS}`,
  `CREATE TABLE IF NOT EXISTS relations (
  from_id     VARCHAR(64)  NOT NULL,
  type        VARCHAR(128) NOT NULL,
  to_id       VARCHAR(64)  NOT NULL,
  metadata    JSON,
  created_at  VARCHAR(40),
  valid_from  VARCHAR(40),
  valid_until VARCHAR(40),
  extra       JSON,
  PRIMARY KEY (from_id, type, to_id),
  KEY ix_to (to_id),
  CONSTRAINT fk_rel_from FOREIGN KEY (from_id) REFERENCES entities (id),
  CONSTRAINT fk_rel_to FOREIGN KEY (to_id) REFERENCES entities (id)
) ${TABLE_OPTS}`,
  `CREATE TABLE IF NOT EXISTS records (
  prefix VARCHAR(128) NOT NULL,
  id     VARCHAR(255) NOT NULL,
  value  JSON,
  PRIMARY KEY (prefix, id)
) ${TABLE_OPTS}`,
  `CREATE TABLE IF NOT EXISTS tombstones (
  kind ENUM('entity','relation') NOT NULL,
  \`key\` VARCHAR(512) NOT NULL,
  at   VARCHAR(40),
  meta JSON,
  PRIMARY KEY (kind, \`key\`)
) ${TABLE_OPTS}`,
];

export const DOLT_TABLES = ['entities', 'relations', 'records', 'tombstones'] as const;

/**
 * Indexes added after a table was first created. `CREATE TABLE IF NOT
 * EXISTS` never touches an existing table, so a database created before an
 * index existed gets it here, once, on the first writable connect.
 *
 * `ix_class_created` serves progressive hydration: the hot window and every
 * background page are range scans on (class, created_at).
 */
export const DOLT_INDEX_MIGRATIONS: readonly { table: (typeof DOLT_TABLES)[number]; name: string; ddl: string }[] = [
  {
    table: 'entities',
    name: 'ix_class_created',
    ddl: 'CREATE INDEX ix_class_created ON entities (ontology_class, created_at)',
  },
];

// ---------------------------------------------------------------------------
// Column maps. Order matters: it is the INSERT column order.
// ---------------------------------------------------------------------------

type Col = readonly [attr: string, column: string, kind: 'str' | 'json'];

const ENTITY_COLS: readonly Col[] = [
  ['id', 'id', 'str'],
  ['name', 'name', 'str'],
  ['entityType', 'entity_type', 'str'],
  ['ontologyClass', 'ontology_class', 'str'],
  ['layer', 'layer', 'str'],
  ['description', 'description', 'str'],
  ['createdAt', 'created_at', 'str'],
  ['updatedAt', 'updated_at', 'str'],
  ['validFrom', 'valid_from', 'str'],
  ['validUntil', 'valid_until', 'str'],
  ['role', 'role', 'str'],
  ['createdBy', 'created_by', 'json'],
  ['legacyId', 'legacy_id', 'json'],
  ['enrichedContext', 'enriched_context', 'json'],
  ['metadata', 'metadata', 'json'],
  ['embedding', 'embedding', 'json'],
];

const RELATION_COLS: readonly Col[] = [
  ['from', 'from_id', 'str'],
  ['type', 'type', 'str'],
  ['to', 'to_id', 'str'],
  ['metadata', 'metadata', 'json'],
  ['createdAt', 'created_at', 'str'],
  ['validFrom', 'valid_from', 'str'],
  ['validUntil', 'valid_until', 'str'],
];

export const ENTITY_COLUMNS: readonly string[] = [...ENTITY_COLS.map((c) => c[1]), 'extra'];
export const RELATION_COLUMNS: readonly string[] = [...RELATION_COLS.map((c) => c[1]), 'extra'];

/** Columns that are part of the primary key (never in `ON DUPLICATE KEY UPDATE`). */
const ENTITY_PK = new Set(['id']);
const RELATION_PK = new Set(['from_id', 'type', 'to_id']);

/** `col = VALUES(col)` list for an upsert of `columns`, minus the key. */
export function upsertAssignments(columns: readonly string[], pk: ReadonlySet<string>): string {
  return columns
    .filter((c) => !pk.has(c))
    .map((c) => `${quoteCol(c)} = VALUES(${quoteCol(c)})`)
    .join(', ');
}
export const ENTITY_UPSERT = upsertAssignments(ENTITY_COLUMNS, ENTITY_PK);
export const RELATION_UPSERT = upsertAssignments(RELATION_COLUMNS, RELATION_PK);

export function quoteCol(c: string): string {
  return c === 'key' || c === 'type' ? `\`${c}\`` : c;
}

type Row = Record<string, unknown>;

function toRow(
  attrs: Record<string, unknown>,
  cols: readonly Col[],
  forced: Row,
  fallback: Row,
): unknown[] {
  const known = new Set(cols.map((c) => c[0]));
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (!known.has(k) && v !== undefined) extra[k] = v;
  }
  const out: unknown[] = [];
  for (const [attr, , kind] of cols) {
    const v = attrs[attr];
    if (attr in forced) {
      // Key columns hold the graph's identity; an attribute that disagrees
      // with it is kept verbatim in `extra`.
      out.push(forced[attr]);
      if (v !== undefined && v !== forced[attr]) extra[attr] = v;
    } else if (v === undefined) {
      out.push(fallback[attr] ?? null);
    } else if (kind === 'str') {
      if (typeof v === 'string') out.push(v);
      else {
        extra[attr] = v;
        out.push(fallback[attr] ?? null);
      }
    } else if (v === null) {
      extra[attr] = null;
      out.push(null);
    } else {
      out.push(JSON.stringify(v));
    }
  }
  out.push(Object.keys(extra).length ? JSON.stringify(extra) : null);
  return out;
}

function fromRow(r: Row, cols: readonly Col[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [attr, column] of cols) {
    const v = r[column];
    if (v !== null && v !== undefined) out[attr] = v;
  }
  const extra = r.extra;
  if (extra !== null && extra !== undefined && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

/** Bound values for one `entities` row, in `ENTITY_COLUMNS` order. */
export function entityRow(e: Entity | Record<string, unknown>, key?: string): unknown[] {
  const a = e as Record<string, unknown>;
  // `id` is the graph key. `name` is NOT NULL: an entity without a string
  // name keeps its real value in `extra`.
  return toRow(a, ENTITY_COLS, { id: key ?? String(a.id) }, { name: '' });
}

/** Bound values for one `relations` row, in `RELATION_COLUMNS` order. The
 *  endpoints and type come from the arguments (the graph edge), so a relation
 *  whose attributes lack them still lands under its real triple. */
export function relationRow(r: Relation | Record<string, unknown>, from: string, type: string, to: string): unknown[] {
  return toRow(r as Record<string, unknown>, RELATION_COLS, { from, type, to }, {});
}

export function rowToEntity(r: Row): Entity {
  return fromRow(r, ENTITY_COLS) as unknown as Entity;
}

export function rowToRelation(r: Row): Relation {
  return fromRow(r, RELATION_COLS) as unknown as Relation;
}

export type TombstoneKind = 'entity' | 'relation';

export function tombstoneRow(kind: TombstoneKind, key: string, t: Tombstone): unknown[] {
  return [kind, key, t.at ?? null, t.meta === undefined ? null : JSON.stringify(t.meta)];
}

export function rowToTombstone(r: Row): Tombstone {
  const t: Tombstone = { at: r.at as string };
  if (r.meta !== null && r.meta !== undefined) t.meta = r.meta as Record<string, unknown>;
  return t;
}

/** JSON with object keys sorted at every level: Dolt normalises key order
 *  (decision D-10), so equality checks compare this form. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(sortKeys(v));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) {
      if (o[k] !== undefined) out[k] = sortKeys(o[k]);
    }
    return out;
  }
  return v;
}
