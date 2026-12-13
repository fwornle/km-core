// Trust (KM roadmap P5): one derived score per entity, shared by every KB.

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  GraphKMStore,
  CurationGate,
  validatePolicy,
  mintEntityId,
  computeTrust,
  storedTrust,
  trustChanged,
  pickCanonical,
  recomputeTrust,
  TRUST_FLOOR,
  type Entity,
  type EntityId,
} from '../../src/index.js';
import { fingerprint } from '../../src/changesets/index.js';

const NOW = new Date('2026-12-13T12:00:00.000Z');
const daysAgo = (d: number): string => new Date(NOW.getTime() - d * 86_400_000).toISOString();

const entity = (over: Partial<Entity> & { metadata?: Record<string, unknown> } = {}): Entity => ({
  id: mintEntityId(),
  name: 'E',
  entityType: 'Insight',
  createdAt: daysAgo(1),
  updatedAt: daysAgo(1),
  confirmationCount: 0,
  metadata: {},
  ...over,
} as unknown as Entity);

describe('computeTrust', () => {
  test('authority: OKM source tier beats changeset source beats provenance', () => {
    const doc = computeTrust(entity({ metadata: { sourceAuthority: 'official_doc', changeset: { source: 'agent' } } }), { now: NOW });
    expect(doc.authority).toBe(0.95);
    expect(doc.basis.authority).toBe('source:official_doc');
    const agent = computeTrust(entity({ metadata: { changeset: { source: 'agent' } } }), { now: NOW });
    expect(agent.authority).toBe(0.4);
    // coding keeps provenance as a JSON string
    const legacy = computeTrust(entity({ metadata: { provenance: JSON.stringify({ createdBy: { provider: 'observation-writer' } }) } }), { now: NOW });
    expect(legacy.basis.authority).toBe('provider:consolidation');
    // trusted-path entities keep createdBy at the top level
    const top = computeTrust(entity({ createdBy: { provider: 'wave-analysis' } } as never), { now: NOW });
    expect(top.basis.authority).toBe('provider:wave-analysis');
    expect(computeTrust(entity(), { now: NOW }).basis.authority).toBe('default');
  });

  test('freshness: 0.05 per full week, floor 0.3; churn-gated decay wins when present', () => {
    expect(computeTrust(entity({ updatedAt: daysAgo(6), createdAt: daysAgo(6) }), { now: NOW }).freshness).toBe(1);
    expect(computeTrust(entity({ updatedAt: daysAgo(15), createdAt: daysAgo(15) }), { now: NOW }).freshness).toBe(0.9);
    expect(computeTrust(entity({ updatedAt: daysAgo(400), createdAt: daysAgo(400) }), { now: NOW }).freshness).toBe(0.3);
    const stable = computeTrust(entity({ updatedAt: daysAgo(400), createdAt: daysAgo(400), metadata: { decayBreakdown: { ageDrag: 0, emergentDrag: 0.04 } } }), { now: NOW });
    expect(stable.freshness).toBe(0.96);
    expect(stable.basis.freshness).toBe('churn');
    // a confirmation resets the clock
    const confirmed = entity({ updatedAt: daysAgo(400), createdAt: daysAgo(400), metadata: { provenance: { lastConfirmedBy: { timestamp: daysAgo(2) } } } });
    expect(computeTrust(confirmed, { now: NOW }).freshness).toBe(1);
  });

  test('freshness of reviewed documents (P6): counts from reviewedAt, capped once reviewDue passed', () => {
    // Ingested yesterday, last reviewed 15 days ago: 15 days old, not 1.
    const pack = entity({ updatedAt: daysAgo(1), createdAt: daysAgo(1), metadata: { reviewedAt: daysAgo(15) } });
    const t = computeTrust(pack, { now: NOW });
    expect(t.freshness).toBe(0.9);
    expect(t.basis.freshness).toBe('review');
    // Review promised by a date that has passed: at most 0.5.
    const overdue = computeTrust(entity({ metadata: { reviewedAt: daysAgo(3), reviewDue: daysAgo(1) } }), { now: NOW });
    expect(overdue.freshness).toBe(0.5);
    expect(overdue.basis.freshness).toBe('overdue');
    // A due date still ahead changes nothing.
    expect(computeTrust(entity({ metadata: { reviewedAt: daysAgo(3), reviewDue: daysAgo(-90) } }), { now: NOW }).freshness).toBe(1);
    // The creation stamp (lastConfirmedBy = createdBy) is not a confirmation.
    const created = { provider: 'okm', model: 'm', runId: 'r', timestamp: daysAgo(1) };
    const fresh = entity({ updatedAt: daysAgo(1), createdAt: daysAgo(1), metadata: { reviewedAt: daysAgo(15), provenance: { createdBy: created, lastConfirmedBy: created } } });
    expect(computeTrust(fresh, { now: NOW }).freshness).toBe(0.9);
    // A later write that confirms it does count.
    const reconfirmed = entity({ metadata: { reviewedAt: daysAgo(15), provenance: { createdBy: created, lastConfirmedBy: { ...created, timestamp: daysAgo(0) } } } });
    expect(computeTrust(reconfirmed, { now: NOW }).freshness).toBe(1);
    // Already below the cap: the age stands.
    expect(computeTrust(entity({ metadata: { reviewedAt: daysAgo(400), reviewDue: daysAgo(10) } }), { now: NOW }).freshness).toBe(0.3);
  });

  test('verification: left out when nothing was checkable, counted when it was', () => {
    const none = computeTrust(entity({ metadata: { codeVerification: { verificationRatio: 0, totalClaims: 0 } } }), { now: NOW });
    expect(none.verification).toBeNull();
    const stale = computeTrust(entity({ metadata: { codeVerification: { verificationRatio: 0, totalClaims: 4 } } }), { now: NOW });
    expect(stale.verification).toBe(0);
    expect(stale.score).toBeLessThan(none.score);
    const okb = computeTrust(entity({ metadata: { verification: { ratio: 0.5, checked: 2 } } }), { now: NOW });
    expect(okb.basis.verification).toBe('okb');
  });

  test('feedback and supersession move the score; it stays in [0, 1]', () => {
    const base = computeTrust(entity(), { now: NOW }).score;
    expect(computeTrust(entity(), { now: NOW, signals: { used: 3 } }).score).toBeGreaterThan(base);
    expect(computeTrust(entity(), { now: NOW, signals: { wrong: 1 } }).score).toBeLessThan(base);
    const dead = computeTrust(entity({ validUntil: daysAgo(1) }), { now: NOW, signals: { wrong: 9, rejected: 9 } });
    expect(dead.score).toBeGreaterThanOrEqual(0);
    expect(dead.score).toBeLessThan(TRUST_FLOOR);
  });

  test('pure: same input, same output; trustChanged ignores computedAt', () => {
    const e = entity({ metadata: { sourceAuthority: 'team_knowledge' } });
    const a = computeTrust(e, { now: NOW });
    const b = computeTrust(e, { now: new Date(NOW.getTime() + 3_600_000) });
    expect(trustChanged(a, b)).toBe(false);
    expect(trustChanged(a, { ...b, score: a.score - 0.05 })).toBe(true);
    expect(trustChanged(null, a)).toBe(true);
  });

  test('pickCanonical: most trusted, newest on a tie', () => {
    const weak = entity({ metadata: { changeset: { source: 'agent' } } });
    const strong = entity({ metadata: { sourceAuthority: 'official_doc' } });
    expect(pickCanonical([weak, strong], { now: NOW })).toBe(strong);
    const older = entity({ updatedAt: daysAgo(2) });
    const newer = entity({ updatedAt: daysAgo(1) });
    expect(pickCanonical([older, newer], { now: NOW })).toBe(newer);
  });
});

describe('trust in the store', () => {
  let tmpdir: string;
  let store: GraphKMStore;

  beforeEach(async () => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-trust-'));
    store = new GraphKMStore({ dbPath: path.join(tmpdir, 'leveldb'), exportDir: path.join(tmpdir, 'exports'), debounceMs: 0 });
    await store.open();
  });
  afterEach(async () => {
    await store.close();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  const PROV = { provider: 'test', model: 'm', runId: 'r1', timestamp: NOW.toISOString() };

  test('recomputeTrust writes only what moved, without bumping updatedAt', async () => {
    const id = await store.putEntity({ name: 'A', entityType: 'Insight', metadata: {} } as never, { provenance: PROV } as never);
    const before = (await store.getEntity(id))!;
    const first = await recomputeTrust(store, { now: NOW });
    expect(first.written).toBe(1);
    const after = (await store.getEntity(id))!;
    expect(storedTrust(after)?.score).toBeGreaterThan(0);
    expect(after.updatedAt).toBe(before.updatedAt);
    const again = await recomputeTrust(store, { now: NOW });
    expect(again.written).toBe(0);
    const signalled = await recomputeTrust(store, { now: NOW, signalsFor: () => ({ wrong: 1 }) });
    expect(signalled.written).toBe(1);
  });

  test('the gate stamps trust on apply; trust is not part of the undo fingerprint', async () => {
    const gate = new CurationGate(store, {
      policy: validatePolicy({ kb: 'coding', rules: [{ source: 'migration', action: 'apply' }] }),
      now: () => NOW,
    });
    const id = mintEntityId() as EntityId;
    const cs = await gate.submit({
      source: 'migration', kind: 'add', provenance: PROV, rationale: 'r', evidence: [],
      ops: [{ type: 'putEntity', entity: { id, name: 'B', entityType: 'Insight', metadata: {} } as never }],
    } as never);
    expect(cs.status).toBe('applied');
    const e = (await store.getEntity(id))!;
    expect(storedTrust(e)?.basis.authority).toBe('changeset:migration');
    const fp = fingerprint(e);
    await recomputeTrust(store, { now: NOW, signalsFor: () => ({ stale: 2 }) });
    expect(fingerprint(await store.getEntity(id))).toBe(fp);
    const reverted = await gate.revert(cs.id, 'test');
    expect(['reverted', 'held']).toContain(reverted.status);
  });
});
