// Trust (KM roadmap P5): one 0–1 score per entity, shared by every KB.
//
// Before this, each consumer judged an entity its own way: coding's
// retrieval demoted insights by their code-verification ratio, coding's
// consolidator decayed `confidence` by churn, OKM scored `confidence` from
// confirmations and source authority. `computeTrust` folds those signals
// into one score whose components stay visible, so a ranking, a floor or a
// reviewer can say WHY an entity is trusted.
//
//   authority     who stated it: OKM `sourceAuthority`, else the source of
//                 the changeset that wrote it, else the writer recorded in
//                 `metadata.source`, else its provenance provider
//   freshness     the consolidator's churn-gated decay when the entity has
//                 one (stable code does not age), else 0.05 per full week
//                 since it was last written or confirmed, floor 0.3
//   verification  share of its code claims still true (coding verifier),
//                 or of its code / job references (OKB verifier); null when
//                 nothing was checkable — then it is left out, not zeroed
//   confirmations independent confirmations (diminishing: 0 → 0.5, 1 → 0.75…)
//   feedback      agents' kb_feedback (used / wrong / stale), reviews
//                 (accepted / rejected changesets), superseded
//
// Trust is DERIVED: it is written straight to the store (no changeset, no
// `updatedAt` bump, ignored by undo fingerprints), and only when it moved,
// so a nightly recompute does not churn the exports. Weekly freshness steps
// bound that churn to once a week per entity.

import type { Entity } from '../types/entity.js';
import type { EntityId } from '../ids/branded.js';

export interface TrustSignals {
  used?: number;
  wrong?: number;
  stale?: number;
  accepted?: number;
  rejected?: number;
}

export interface Trust {
  score: number;
  authority: number;
  freshness: number;
  verification: number | null;
  confirmations: number;
  feedback: number;
  basis: {
    authority: string;
    /** churn: consolidator decay; age: since the last write/confirmation;
     *  review: since `reviewedAt`; overdue: `reviewDue` has passed. */
    freshness: FreshnessBasis;
    verification: 'code' | 'okb' | null;
  };
  computedAt: string;
}

export interface TrustOptions {
  now?: Date;
  signals?: TrustSignals;
}

/** Below this an entity is not injected (retrieval) — the design's judge floor. */
export const TRUST_FLOOR = 0.35;

/** OKM's source tiers (official docs outrank team knowledge, RCA, user input). */
export const SOURCE_AUTHORITY: Readonly<Record<string, number>> = {
  official_doc: 0.95,
  team_knowledge: 0.8,
  automated_rca: 0.65,
  user_input: 0.5,
};

/** Changeset sources (P1). A reviewed proposal earns more via `accepted`. */
export const CHANGESET_AUTHORITY: Readonly<Record<string, number>> = {
  human: 0.9,
  'okb-ingest': 0.75,
  verifier: 0.75,
  'wave-analysis': 0.7,
  migration: 0.65,
  consolidation: 0.65,
  observation: 0.6,
  rca: 0.6,
  'gap-miner': 0.5,
  agent: 0.4,
};

/** Provenance providers of entities written before changesets existed. */
const PROVIDER_AUTHORITY: Readonly<Record<string, [string, number]>> = {
  'observation-writer': ['consolidation', 0.65],
  'observation-consolidator': ['consolidation', 0.65],
  'consolidator-bridge': ['consolidation', 0.65],
  'wave-analysis': ['wave-analysis', 0.7],
  'semantic-analysis': ['wave-analysis', 0.7],
};

/**
 * `metadata.source` of pre-changeset coding entities (the phase-42 migration
 * kept the original writer here; its provider is the migration adapter).
 */
const METADATA_SOURCE_AUTHORITY: Readonly<Record<string, number>> = {
  manual: 0.8,
  'wave-analysis': 0.7,
  online: 0.65,
  auto: 0.6,
};

const DEFAULT_AUTHORITY = 0.6;
const WEEK_MS = 7 * 86_400_000;
const FRESHNESS_PER_WEEK = 0.05;
const FRESHNESS_FLOOR = 0.3;
/** Freshness ceiling once a document's `reviewDue` date has passed (P6). */
export const REVIEW_OVERDUE_FRESHNESS = 0.5;
export type FreshnessBasis = 'churn' | 'age' | 'review' | 'overdue';
const WEIGHTS = { authority: 0.35, freshness: 0.25, verification: 0.25, confirmations: 0.15 };
const SUPERSEDED_PENALTY = 0.25;

const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/** coding stores some metadata objects as JSON strings. */
function obj(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === 'object') return v as Record<string, unknown>;
  if (typeof v === 'string' && v.startsWith('{')) {
    try { return JSON.parse(v) as Record<string, unknown>; } catch { return null; }
  }
  return null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ms = (v: unknown): number | null => {
  if (typeof v !== 'string' && !(v instanceof Date)) return null;
  const t = new Date(v as string).getTime();
  return Number.isFinite(t) ? t : null;
};

/**
 * Provenance as written: `metadata.provenance` (D-32 assembly) or, for the
 * trusted/legacy path, top-level `createdBy` / `lastConfirmedBy` (what the
 * wire serializer folds in for API readers — the store does not).
 */
function provenanceOf(e: Entity, meta: Record<string, unknown>): Record<string, unknown> {
  const p = obj(meta.provenance) ?? {};
  const top = e as unknown as Record<string, unknown>;
  return {
    ...p,
    createdBy: obj(p.createdBy) ?? obj(top.createdBy),
    lastConfirmedBy: obj(p.lastConfirmedBy) ?? obj(top.lastConfirmedBy),
  };
}

function authorityOf(e: Entity, meta: Record<string, unknown>): [string, number] {
  const sa = typeof meta.sourceAuthority === 'string' ? meta.sourceAuthority : null;
  if (sa && SOURCE_AUTHORITY[sa] !== undefined) return [`source:${sa}`, SOURCE_AUTHORITY[sa]];
  const cs = obj(meta.changeset);
  const src = typeof cs?.source === 'string' ? cs.source : null;
  if (src && CHANGESET_AUTHORITY[src] !== undefined) return [`changeset:${src}`, CHANGESET_AUTHORITY[src]];
  const writer = typeof meta.source === 'string' ? meta.source : null;
  if (writer && METADATA_SOURCE_AUTHORITY[writer] !== undefined) return [`writer:${writer}`, METADATA_SOURCE_AUTHORITY[writer]];
  const by = obj(provenanceOf(e, meta).createdBy);
  const provider = typeof by?.provider === 'string' ? by.provider : null;
  if (provider && PROVIDER_AUTHORITY[provider]) {
    const [label, value] = PROVIDER_AUTHORITY[provider];
    return [`provider:${label}`, value];
  }
  return ['default', DEFAULT_AUTHORITY];
}

function freshnessOf(e: Entity, meta: Record<string, unknown>, now: number): [number, FreshnessBasis] {
  const decay = obj(meta.decayBreakdown);
  const age = num(decay?.ageDrag);
  const emergent = num(decay?.emergentDrag);
  if (age !== null || emergent !== null) {
    return [r3(Math.max(FRESHNESS_FLOOR, 1 - (age ?? 0) - (emergent ?? 0))), 'churn'];
  }
  const prov = provenanceOf(e, meta);
  // The first write stamps lastConfirmedBy = createdBy; only a later one is a
  // confirmation (otherwise a reviewed document would date from its ingest).
  const lastConfirmed = ms(obj(prov.lastConfirmedBy)?.timestamp);
  const confirmed = [
    lastConfirmed !== null && lastConfirmed !== ms(obj(prov.createdBy)?.timestamp) ? lastConfirmed : null,
    ms((e as unknown as Record<string, unknown>).lastConfirmedAt),
    ms(meta.lastConfirmedAt), ms(meta.reviewDate),
  ];
  // A reviewed document (a knowledge pack page) is as old as its last
  // review, not as its ingest: re-ingesting it unchanged must not make it new.
  const reviewed = ms(meta.reviewedAt);
  const stamps = (reviewed !== null ? [reviewed, ...confirmed] : [ms(e.updatedAt), ms(e.createdAt), ...confirmed])
    .filter((t): t is number => t !== null);
  let basis: FreshnessBasis = reviewed !== null ? 'review' : 'age';
  let f = 1;
  if (stamps.length) {
    const weeks = Math.floor(Math.max(0, now - Math.max(...stamps)) / WEEK_MS);
    f = Math.max(FRESHNESS_FLOOR, 1 - FRESHNESS_PER_WEEK * weeks);
  }
  // Its owner promised a review by this date and it has passed.
  const due = ms(meta.reviewDue);
  if (due !== null && now > due && f > REVIEW_OVERDUE_FRESHNESS) {
    f = REVIEW_OVERDUE_FRESHNESS;
    basis = 'overdue';
  }
  return [r3(f), basis];
}

function verificationOf(meta: Record<string, unknown>): [number | null, 'code' | 'okb' | null] {
  const cv = obj(meta.codeVerification);
  const ratio = num(cv?.verificationRatio);
  const claims = num(cv?.totalClaims);
  // totalClaims absent on older records: a ratio alone still counts.
  if (ratio !== null && (claims === null || claims > 0)) return [clamp(ratio, 0, 1), 'code'];
  const v = obj(meta.verification);
  const vr = num(v?.ratio);
  const checked = num(v?.checked);
  if (vr !== null && (checked === null || checked > 0)) return [clamp(vr, 0, 1), 'okb'];
  return [null, null];
}

function confirmationsOf(e: Entity, meta: Record<string, unknown>): number {
  const prov = obj(meta.provenance);
  return Math.max(0,
    num(prov?.confirmationCount) ?? 0,
    num((e as unknown as Record<string, unknown>).confirmationCount) ?? 0);
}

function feedbackOf(e: Entity, s: TrustSignals, now: number): number {
  const n = (v?: number): number => Math.max(0, Number(v) || 0);
  let f = Math.min(0.09, 0.03 * n(s.used)) + Math.min(0.1, 0.05 * n(s.accepted))
    - 0.15 * n(s.wrong) - 0.1 * n(s.stale) - 0.15 * n(s.rejected);
  const until = ms(e.validUntil);
  if (until !== null && until <= now) f -= SUPERSEDED_PENALTY;
  return r3(clamp(f, -0.6, 0.15));
}

/** The trust an entity has now. Pure: same entity, signals and time → same result. */
export function computeTrust(e: Entity, opts: TrustOptions = {}): Trust {
  const now = (opts.now ?? new Date()).getTime();
  const meta = (e.metadata ?? {}) as Record<string, unknown>;
  const [authorityBasis, authority] = authorityOf(e, meta);
  const [freshness, freshnessBasis] = freshnessOf(e, meta, now);
  const [verification, verificationBasis] = verificationOf(meta);
  const confirmations = confirmationsOf(e, meta);
  const corroboration = 1 - 0.5 ** (confirmations + 1);
  const feedback = feedbackOf(e, opts.signals ?? {}, now);

  let sum = WEIGHTS.authority * authority + WEIGHTS.freshness * freshness + WEIGHTS.confirmations * corroboration;
  let weight = WEIGHTS.authority + WEIGHTS.freshness + WEIGHTS.confirmations;
  if (verification !== null) { sum += WEIGHTS.verification * verification; weight += WEIGHTS.verification; }
  const score = r3(clamp(sum / weight + feedback, 0, 1));

  return {
    score,
    authority: r3(authority),
    freshness,
    verification: verification === null ? null : r3(verification),
    confirmations,
    feedback,
    basis: { authority: authorityBasis, freshness: freshnessBasis, verification: verificationBasis },
    computedAt: new Date(now).toISOString(),
  };
}

/** The stored trust, if any (tolerates the JSON-string metadata coding writes). */
export function storedTrust(e: Entity | undefined | null): Trust | null {
  const t = obj((e?.metadata as Record<string, unknown> | undefined)?.trust);
  return t && typeof t.score === 'number' ? (t as unknown as Trust) : null;
}

/** True when `next` differs from `prev` by more than rounding (computedAt aside). */
export function trustChanged(prev: Trust | null, next: Trust): boolean {
  if (!prev) return true;
  const keys = ['score', 'authority', 'freshness', 'verification', 'confirmations', 'feedback'] as const;
  for (const k of keys) {
    const a = prev[k];
    const b = next[k];
    if (a === null || b === null ? a !== b : Math.abs(Number(a) - Number(b)) >= 0.005) return true;
  }
  return prev.basis?.authority !== next.basis.authority
    || prev.basis?.freshness !== next.basis.freshness
    || prev.basis?.verification !== next.basis.verification;
}

/** The most trusted of several entities that say the same thing (supersession, merges). */
export function pickCanonical<T extends Entity>(entities: T[], opts: TrustOptions = {}): T | undefined {
  let best: T | undefined;
  let bestScore = -1;
  let bestAt = -1;
  for (const e of entities) {
    const s = computeTrust(e, opts).score;
    const at = ms(e.updatedAt) ?? ms(e.createdAt) ?? 0;
    if (s > bestScore || (s === bestScore && at > bestAt)) { best = e; bestScore = s; bestAt = at; }
  }
  return best;
}

/** What `recomputeTrust` needs from a store: read, and a raw (ungated) attribute write. */
export interface TrustStore {
  allEntities(opts?: { includeSuperseded?: boolean }): Promise<Entity[]>;
  getEntity(id: EntityId): Promise<Entity | undefined>;
  mergeAttributes(id: EntityId, attributes: Partial<Entity>): Promise<void>;
}

export interface RecomputeOptions {
  now?: Date;
  /** Only these entities (else every entity, superseded included). */
  ids?: string[];
  /** Per-entity signals (feedback, reviews). */
  signalsFor?: (id: string) => TrustSignals | undefined;
  /** Compute and count, write nothing. */
  dryRun?: boolean;
}

export interface RecomputeResult {
  scanned: number;
  written: number;
  belowFloor: number;
}

/**
 * Recompute and store trust, writing only entities whose trust moved. Pass
 * the RAW store: trust is derived, so it bypasses the curation gate.
 */
export async function recomputeTrust(store: TrustStore, opts: RecomputeOptions = {}): Promise<RecomputeResult> {
  const now = opts.now ?? new Date();
  const entities = opts.ids
    ? (await Promise.all(opts.ids.map((id) => store.getEntity(id as EntityId)))).filter((e): e is Entity => !!e)
    : await store.allEntities({ includeSuperseded: true });
  let written = 0;
  let belowFloor = 0;
  for (const e of entities) {
    const next = computeTrust(e, { now, signals: opts.signalsFor?.(String(e.id)) });
    if (next.score < TRUST_FLOOR) belowFloor++;
    if (!trustChanged(storedTrust(e), next)) continue;
    written++;
    if (opts.dryRun) continue;
    const meta = (e.metadata ?? {}) as Record<string, unknown>;
    await store.mergeAttributes(e.id as EntityId, { metadata: { ...meta, trust: next } } as Partial<Entity>);
  }
  return { scanned: entities.length, written, belowFloor };
}
