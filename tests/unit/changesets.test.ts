// Changesets: policy evaluation, the curation gate (apply / hold / discard,
// accept / reject, failure), persistence across reopen, and the
// /api/v1/changesets routes.

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import express, { Router } from 'express';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  GraphKMStore,
  CurationGate,
  evaluatePolicy,
  validatePolicy,
  mintEntityId,
  type ChangeSet,
  type ChangeSetInput,
  type CurationPolicy,
} from '../../src/index.js';
import { createKmCoreRouter } from '../../src/api/index.js';

const PROV = { provider: 'test', model: 'm', runId: 'r1', timestamp: '2026-12-12T00:00:00.000Z' };

const POLICY: CurationPolicy = validatePolicy({
  kb: 'coding',
  rules: [
    { source: 'observation', kind: 'add', action: 'apply' },
    { source: 'consolidation', kind: 'add', nearDuplicateAbove: 0.9, action: 'hold', reason: 'near-duplicate' },
    { source: 'consolidation', kind: 'add', action: 'apply' },
    { kind: ['merge', 'supersede', 'delete'], action: 'hold' },
    { source: 'wave-analysis', layer: ['L0', 'L1', 'L2'], action: 'hold' },
    { source: 'wave-analysis', layer: 'L3', action: 'apply' },
    { source: 'gap-miner', entityType: 'Noise', action: 'discard' },
    { source: ['migration', 'human'], action: 'apply' },
  ],
});

function input(over: Partial<ChangeSetInput> = {}): ChangeSetInput {
  return {
    source: 'observation',
    kind: 'add',
    ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'A thing', entityType: 'Insight' } }],
    provenance: PROV,
    rationale: 'seen in session',
    evidence: [],
    ...over,
  } as ChangeSetInput;
}

const asCs = (i: ChangeSetInput): ChangeSet =>
  ({ ...i, id: 'x', createdAt: '', status: 'proposed' }) as ChangeSet;

describe('evaluatePolicy', () => {
  test('first matching rule wins', async () => {
    const r = await evaluatePolicy(POLICY, asCs(input()));
    expect(r).toMatchObject({ action: 'apply', rule: 0 });
  });

  test('no match falls back to hold', async () => {
    const r = await evaluatePolicy(POLICY, asCs(input({ source: 'agent' })));
    expect(r).toMatchObject({ action: 'hold', rule: -1 });
  });

  test('policy default overrides hold', async () => {
    const r = await evaluatePolicy({ ...POLICY, default: 'discard' }, asCs(input({ source: 'agent' })));
    expect(r.action).toBe('discard');
  });

  test('near-duplicate rule applies only above the threshold', async () => {
    const cs = asCs(input({ source: 'consolidation' }));
    expect(await evaluatePolicy(POLICY, cs, { similarity: async () => 0.95 }))
      .toMatchObject({ action: 'hold', rule: 1, similarity: 0.95, reason: 'near-duplicate' });
    expect(await evaluatePolicy(POLICY, cs, { similarity: async () => 0.5 }))
      .toMatchObject({ action: 'apply', rule: 2, similarity: 0.5 });
  });

  test('near-duplicate rule is skipped when no similarity is available', async () => {
    const r = await evaluatePolicy(POLICY, asCs(input({ source: 'consolidation' })));
    expect(r).toMatchObject({ action: 'apply', rule: 2 });
    expect(r.similarity).toBeUndefined();
  });

  test('similarity is computed once', async () => {
    let calls = 0;
    const policy = validatePolicy({
      kb: 't',
      rules: [
        { source: 'consolidation', nearDuplicateAbove: 0.99, action: 'discard' },
        { source: 'consolidation', nearDuplicateAbove: 0.9, action: 'hold' },
      ],
    });
    await evaluatePolicy(policy, asCs(input({ source: 'consolidation' })), { similarity: async () => { calls++; return 0.5; } });
    expect(calls).toBe(1);
  });

  test('a scorer that names its best match puts it on the decision', async () => {
    const r = await evaluatePolicy(POLICY, asCs(input({ source: 'consolidation' })), {
      similarity: async () => ({ score: 0.93, match: 'existing-1' }),
    });
    expect(r).toMatchObject({ action: 'hold', reason: 'near-duplicate', similarity: 0.93, similarTo: 'existing-1' });
    // below the threshold the next rule decides, and still says what it compared with
    const low = await evaluatePolicy(POLICY, asCs(input({ source: 'consolidation' })), {
      similarity: async () => ({ score: 0.5, match: 'existing-2' }),
    });
    expect(low).toMatchObject({ action: 'apply', similarity: 0.5, similarTo: 'existing-2' });
  });

  test('evidenceBelow holds thinly evidenced adds, and is skipped when evidence is unknown', async () => {
    let calls = 0;
    const policy = validatePolicy({
      kb: 't',
      rules: [
        { source: 'consolidation', kind: 'add', evidenceBelow: 2, action: 'hold', reason: 'thin evidence' },
        { source: 'consolidation', kind: 'add', evidenceBelow: 3, action: 'discard' },
        { source: 'consolidation', kind: 'add', action: 'apply' },
      ],
    });
    const cs = asCs(input({ source: 'consolidation' }));
    const thin = await evaluatePolicy(policy, cs, { evidence: () => { calls++; return 1; } });
    expect(thin).toMatchObject({ action: 'hold', reason: 'thin evidence', evidence: 1 });
    expect(calls).toBe(1);
    // computed once across rules that both name evidenceBelow
    calls = 0;
    expect(await evaluatePolicy(policy, cs, { evidence: async () => { calls++; return 2; } }))
      .toMatchObject({ action: 'discard', evidence: 2 });
    expect(calls).toBe(1);
    expect(await evaluatePolicy(policy, cs, { evidence: () => 5 })).toMatchObject({ action: 'apply', evidence: 5 });
    // unknown evidence (NaN) or no hook: the evidence rules do not apply
    const unknown = await evaluatePolicy(policy, cs, { evidence: () => Number.NaN });
    expect(unknown).toMatchObject({ action: 'apply' });
    expect(unknown.evidence).toBeUndefined();
    expect(await evaluatePolicy(policy, cs)).toMatchObject({ action: 'apply' });
  });

  test('evidenceBelow must be a positive integer', () => {
    expect(() => validatePolicy({ kb: 't', rules: [{ evidenceBelow: 0, action: 'hold' }] })).toThrow(/invalid curation policy/);
    expect(() => validatePolicy({ kb: 't', rules: [{ evidenceBelow: 1.5, action: 'hold' }] })).toThrow(/invalid curation policy/);
  });

  test('layer and entityType rules', async () => {
    expect((await evaluatePolicy(POLICY, asCs(input({ source: 'wave-analysis', layer: 'L1' })))).action).toBe('hold');
    expect((await evaluatePolicy(POLICY, asCs(input({ source: 'wave-analysis', layer: 'L3' })))).action).toBe('apply');
    // wave-analysis without a layer matches neither rule → default hold
    expect((await evaluatePolicy(POLICY, asCs(input({ source: 'wave-analysis' })))).rule).toBe(-1);
    const noise = input({
      source: 'gap-miner',
      ops: [{ type: 'putEntity', entity: { name: 'n', entityType: 'Noise' } }],
    });
    expect((await evaluatePolicy(POLICY, asCs(noise))).action).toBe('discard');
  });

  test('kind lists match merge/supersede/delete before source rules', async () => {
    const r = await evaluatePolicy(POLICY, asCs(input({ source: 'migration', kind: 'delete' })));
    expect(r).toMatchObject({ action: 'hold', rule: 3 });
  });
});

describe('validatePolicy', () => {
  test('rejects unknown sources, actions and keys', () => {
    expect(() => validatePolicy({ kb: 'x', rules: [{ source: 'robot', action: 'apply' }] })).toThrow(/rules.0.source/);
    expect(() => validatePolicy({ kb: 'x', rules: [{ action: 'maybe' }] })).toThrow(/rules.0.action/);
    expect(() => validatePolicy({ kb: 'x', rules: [{ action: 'apply', sauce: 1 }] })).toThrow(/invalid curation policy/);
    expect(() => validatePolicy({ rules: [] })).toThrow(/kb/);
  });
});

describe('CurationGate', () => {
  let tmpdir: string;
  let store: GraphKMStore;
  let gate: CurationGate;

  const open = async () => {
    store = new GraphKMStore({
      dbPath: path.join(tmpdir, 'leveldb'),
      exportDir: path.join(tmpdir, 'exports'),
      debounceMs: 0,
    });
    await store.open();
    gate = new CurationGate(store, { policy: POLICY });
  };

  beforeEach(async () => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-core-changesets-'));
    await open();
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  test('apply writes the ops and stamps the changeset on the entity', async () => {
    const i = input();
    const cs = await gate.submit(i);
    expect(cs.status).toBe('applied');
    expect(cs.decision?.action).toBe('apply');
    const id = (i.ops[0] as { entity: { id: string } }).entity.id;
    const e = await store.getEntity(id as never);
    expect(e?.name).toBe('A thing');
    expect(e?.metadata?.changeset).toEqual({ id: cs.id, source: 'observation' });
  });

  test('hold stores the changeset and writes nothing until accepted', async () => {
    const i = input({ source: 'agent' });
    const id = (i.ops[0] as { entity: { id: string } }).entity.id;
    const held = await gate.submit(i);
    expect(held.status).toBe('held');
    expect(await store.getEntity(id as never)).toBeUndefined();

    const accepted = await gate.accept(held.id, 'frank', 'looks right');
    expect(accepted.status).toBe('accepted');
    expect(accepted.review).toMatchObject({ by: 'frank', note: 'looks right' });
    expect((await store.getEntity(id as never))?.name).toBe('A thing');
  });

  // A held entity is invisible until accepted. Writes that follow up on it
  // join its changeset instead of failing or stacking copies (bulk accept on
  // 2026-12-13 left 77 orphans and 23 duplicate insights without this).
  test('a relation to a held entity joins its changeset and lands on accept', async () => {
    const anchor = input();
    const anchorId = (anchor.ops[0] as { entity: { id: string } }).entity.id;
    await gate.submit(anchor);
    const held = await gate.submit(input({ source: 'agent' }));
    const heldId = (held.ops[0] as { entity: { id: string } }).entity.id;

    const rel = await gate.submit(input({
      source: 'consolidation',
      ops: [{ type: 'addRelation', relation: { from: anchorId, to: heldId, type: 'contains' } } as never],
      rationale: 'anchor the held one',
    }));
    expect(rel.id).toBe(held.id);
    expect(rel.status).toBe('held');
    expect(rel.joined).toEqual([expect.objectContaining({ why: 'names-held-entity', rationale: 'anchor the held one' })]);
    expect(await gate.list({ status: 'failed' })).toHaveLength(0);
    expect(await store.findRelations({ to: heldId as never })).toHaveLength(0);

    await gate.accept(held.id, 'frank');
    const edges = await store.findRelations({ from: anchorId as never, to: heldId as never });
    expect(edges).toHaveLength(1);
  });

  test('a relation whose endpoint nobody adds still fails as before', async () => {
    const cs = await gate.submit(input({
      ops: [{ type: 'addRelation', relation: { from: mintEntityId(), to: mintEntityId(), type: 'contains' } } as never],
    }));
    expect(cs.status).toBe('failed');
  });

  test('the same entity proposed again while held replaces the held proposal instead of stacking', async () => {
    const holdAll = new CurationGate(store, { policy: POLICY, similarity: async () => 0.95 });
    const first = await holdAll.submit(input({
      source: 'consolidation',
      ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'Weekly Snapshot Tags', entityType: 'Insight', description: 'old' } }],
    }));
    expect(first.status).toBe('held');
    const keptId = (first.ops[0] as { entity: { id: string } }).entity.id;

    const againId = mintEntityId();
    const again = await holdAll.submit(input({
      source: 'consolidation',
      ops: [{ type: 'putEntity', entity: { id: againId, name: '  weekly snapshot  tags', entityType: 'Insight', description: 'new' } }],
    }));
    expect(again.id).toBe(first.id);
    expect(await holdAll.list({ status: 'held' })).toHaveLength(1);
    expect(again.ops.filter((o) => o.type === 'putEntity')).toHaveLength(1);
    expect((again.ops[0] as { entity: { id: string; description: string } }).entity).toMatchObject({ id: keptId, description: 'new' });
    expect(again.aliases).toEqual({ [againId]: keptId });

    // A later write naming the folded id is renamed to the kept one.
    const anchor = input();
    const anchorId = (anchor.ops[0] as { entity: { id: string } }).entity.id;
    await holdAll.submit(anchor);
    await holdAll.submit(input({
      source: 'consolidation',
      ops: [{ type: 'addRelation', relation: { from: anchorId, to: againId, type: 'has_insight' } } as never],
    }));
    await holdAll.accept(first.id, 'frank');
    expect((await store.getEntity(keptId as never))?.description).toBe('new');
    expect(await store.getEntity(againId as never)).toBeUndefined();
    expect(await store.findRelations({ from: anchorId as never, to: keptId as never })).toHaveLength(1);
  });

  test('a different source proposing the same name is not folded', async () => {
    const a = await gate.submit(input({ source: 'agent', ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'X', entityType: 'Insight' } }] }));
    const b = await gate.submit(input({ source: 'gap-miner', ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'X', entityType: 'Insight' } }] }));
    expect(b.id).not.toBe(a.id);
    expect(await gate.list({ status: 'held' })).toHaveLength(2);
  });

  test('reject leaves the graph untouched', async () => {
    const i = input({ source: 'agent' });
    const id = (i.ops[0] as { entity: { id: string } }).entity.id;
    const held = await gate.submit(i);
    const rejected = await gate.reject(held.id, 'frank', 'wrong');
    expect(rejected.status).toBe('rejected');
    expect(await store.getEntity(id as never)).toBeUndefined();
    await expect(gate.accept(held.id, 'frank')).rejects.toThrow(/rejected, not held/);
  });

  test('withdraw: the producer takes a held proposal back — discarded, with who and why, not a rejection', async () => {
    const held = await gate.submit(input({ source: 'agent' }));
    const w = await gate.withdraw(held.id, 'align', 'resolved in run r2');
    expect(w.status).toBe('discarded');
    expect(w.review).toMatchObject({ by: 'align', note: 'resolved in run r2' });
    expect(await gate.list({ status: 'rejected' })).toHaveLength(0);
    await expect(gate.withdraw(held.id, 'align')).rejects.toThrow(/discarded, not held/);
  });

  test('discard writes nothing', async () => {
    const cs = await gate.submit(input({
      source: 'gap-miner',
      ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'n', entityType: 'Noise' } }],
    }));
    expect(cs.status).toBe('discarded');
    expect(await store.countByOntologyClass('Noise')).toBe(0);
  });

  test('a failing apply is recorded as failed, nothing half-written', async () => {
    const cs = await gate.submit(input({
      ops: [
        { type: 'putEntity', entity: { id: mintEntityId(), name: 'ok', entityType: 'Insight' } },
        { type: 'deleteEntity', id: 'not-a-uuid' as never },
      ],
    }));
    expect(cs.status).toBe('failed');
    expect(cs.error).toMatch(/./);
    let n = 0;
    for await (const _ of store.iterate()) n++;
    expect(n).toBe(0);
  });

  test('a source-edit changeset is held, and accepting it records the decision without touching the graph', async () => {
    const edit = {
      target: { kind: 'pack', source: 'pack-raas', itemId: 'pack-raas:content/jobs.md', url: 'https://g/x#L2' },
      current: 'Submit jobs with POST /v1/jobs.',
      proposed: 'Submit jobs with POST /v2/jobs.',
      action: 'pull-request',
    };
    const before = (await store.allEntities()).length;
    const cs = await gate.submit(input({ source: 'source-alignment', kind: 'source-edit', ops: [], sourceEdits: [edit], finding: { id: 'f1', kind: 'outdated' } }));
    expect(cs.status).toBe('held');
    const accepted = await gate.accept(cs.id, 'frank');
    expect(accepted.status).toBe('accepted');
    expect(accepted.sourceEdits).toEqual([edit]);
    expect(accepted.finding).toEqual({ id: 'f1', kind: 'outdated' });
    expect((await store.allEntities()).length).toBe(before);
    // revert has nothing to restore and just records it
    expect((await gate.revert(cs.id, 'frank', 'wrong call', { hold: true })).status).toBe('held');
  });

  test('an accepted source-edit records what carrying it out did; nothing else takes outcomes', async () => {
    const edit = { target: { kind: 'pack', source: 'p', itemId: 'p:a.md' }, current: 'a', proposed: 'b', action: 'pull-request' };
    const cs = await gate.submit(input({ source: 'source-alignment', kind: 'source-edit', ops: [], sourceEdits: [edit], finding: { id: 'f2' } }));
    const done = { edit: 0, action: 'draft-pr', status: 'done' as const, ref: 'https://g/pr/7', by: 'align' };
    await expect(gate.recordOutcome(cs.id, done)).rejects.toThrow(/is held, not accepted/);
    await gate.accept(cs.id, 'frank');
    await expect(gate.recordOutcome(cs.id, { ...done, edit: 1 })).rejects.toThrow(/index below 1/);
    await expect(gate.recordOutcome(cs.id, { ...done, status: 'maybe' as never })).rejects.toThrow(/status must be one of/);
    await gate.recordOutcome(cs.id, { edit: 0, action: 'draft-pr', status: 'failed', error: 'push rejected', by: 'align' });
    const after = await gate.recordOutcome(cs.id, done);
    expect(after.outcomes?.map((o) => [o.status, o.action, o.ref ?? o.error])).toEqual([['failed', 'draft-pr', 'push rejected'], ['done', 'draft-pr', 'https://g/pr/7']]);
    expect((await gate.get(cs.id))?.outcomes).toHaveLength(2);
    const plain = await gate.submit(input({ source: 'agent' }));
    await gate.accept(plain.id, 'frank');
    await expect(gate.recordOutcome(plain.id, done)).rejects.toThrow(/outcomes belong to source-edit/);
  });

  test('producer settings: stored as given, unknown producers refused', async () => {
    expect(await gate.getSettings('source-alignment')).toBeUndefined();
    const doc = await gate.setSettings('source-alignment', { actions: { pack: { default: 'draft-pr' } } }, 'frank');
    expect(doc).toMatchObject({ source: 'source-alignment', by: 'frank', settings: { actions: { pack: { default: 'draft-pr' } } } });
    expect((await gate.getSettings('source-alignment'))?.settings).toEqual({ actions: { pack: { default: 'draft-pr' } } });
    await expect(gate.setSettings('nobody', {}, 'frank')).rejects.toThrow(/unknown changeset source/);
  });

  test('source-edit input is checked', async () => {
    const se = (over: Partial<ChangeSetInput>) => input({ source: 'source-alignment', kind: 'source-edit', ops: [], ...over });
    await expect(gate.submit(se({}))).rejects.toThrow(/needs sourceEdits or a finding/);
    await expect(gate.submit(se({ ops: input().ops, finding: {} }))).rejects.toThrow(/changes no graph/);
    await expect(gate.submit(se({ sourceEdits: [{ target: { kind: 'pack' }, current: '', proposed: '', action: 'none' }] as never }))).rejects.toThrow(/target \{ kind, source, itemId \}/);
    await expect(gate.submit(input({ sourceEdits: [{ target: { kind: 'pack', source: 's', itemId: 'i' }, current: '', proposed: '', action: 'none' }] }))).rejects.toThrow(/belong to kind source-edit/);
  });

  test('input is checked', async () => {
    await expect(gate.submit(input({ ops: [] }))).rejects.toThrow(/no ops/);
    await expect(gate.submit(input({ rationale: ' ' }))).rejects.toThrow(/rationale/);
    await expect(gate.submit(input({ source: 'robot' as never }))).rejects.toThrow(/unknown changeset source/);
    await expect(gate.submit(input({ provenance: { provider: 'x' } as never }))).rejects.toThrow(/provenance/);
  });

  test('duplicate ids are refused', async () => {
    await gate.submit(input({ id: 'fixed-id', source: 'agent' }));
    await expect(gate.submit(input({ id: 'fixed-id' }))).rejects.toThrow(/already exists/);
  });

  test('list filters, newest first; counts; survives reopen', async () => {
    const a = await gate.submit(input());
    // Distinct entities: the same one proposed twice would fold into one held changeset.
    const b = await gate.submit(input({ source: 'agent', groupId: 'g1', ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'B', entityType: 'Insight' } }] }));
    const c = await gate.submit(input({ source: 'agent', groupId: 'g1', ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'C', entityType: 'Insight' } }] }));
    expect((await gate.list()).map((x) => x.id)).toEqual([c.id, b.id, a.id]);
    expect((await gate.list({ status: 'held' })).map((x) => x.id)).toEqual([c.id, b.id]);
    expect((await gate.list({ groupId: 'g1', limit: 1 })).map((x) => x.id)).toEqual([c.id]);
    expect(await gate.counts()).toMatchObject({ applied: 1, held: 2, heldOldestAt: b.createdAt });

    await store.close();
    await open();
    expect((await gate.list({ status: 'held' })).length).toBe(2);
    expect((await gate.get(a.id))?.status).toBe('applied');
  });

  test('compact drops old finished changesets, never held ones', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    gate = new CurationGate(store, { policy: POLICY, now: () => now });
    const old = await gate.submit(input());
    const heldOld = await gate.submit(input({ source: 'agent' }));
    now = new Date('2026-12-01T00:00:00Z');
    const fresh = await gate.submit(input());
    expect(await gate.compact(90)).toBe(1);
    expect(await gate.get(old.id)).toBeUndefined();
    expect(await gate.get(heldOld.id)).toBeDefined();
    expect(await gate.get(fresh.id)).toBeDefined();
  });

  test('compact can keep some statuses, and a dry run changes nothing', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    gate = new CurationGate(store, { policy: POLICY, now: () => now });
    const applied = await gate.submit(input());
    const held = await gate.submit(input({ source: 'agent' }));
    const rejected = await gate.reject(held.id, 'frank');
    now = new Date('2026-12-01T00:00:00Z');
    expect(await gate.compact(90, { statuses: ['applied'], dryRun: true })).toBe(1);
    expect(await gate.get(applied.id)).toBeDefined();
    expect(await gate.compact(90, { statuses: ['applied'] })).toBe(1);
    expect(await gate.get(applied.id)).toBeUndefined();
    expect((await gate.get(rejected.id))?.status).toBe('rejected');
    // held/proposed stay even when named.
    const open = await gate.submit(input({ source: 'agent' }));
    now = new Date('2027-06-01T00:00:00Z');
    expect(await gate.compact(1, { statuses: ['held', 'proposed'] })).toBe(0);
    expect(await gate.get(open.id)).toBeDefined();
  });

  test('a relation to a node created in the same changeset applies', async () => {
    const a = mintEntityId();
    const b = mintEntityId();
    const cs = await gate.submit(input({
      ops: [
        { type: 'putEntity', entity: { id: a, name: 'a', entityType: 'Insight' } },
        { type: 'putEntity', entity: { id: b, name: 'b', entityType: 'Insight' } },
        { type: 'addRelation', relation: { from: a, to: b, type: 'related_to' } as never },
        { type: 'mergeAttributes', id: b, attributes: { description: 'merged' } },
      ],
    }));
    expect(cs.status).toBe('applied');
    expect((await store.findRelations({ from: a } as never)).length).toBe(1);
    expect((await store.getEntity(b as never))?.description).toBe('merged');
  });

  test('a dangling relation fails the whole changeset before anything is written', async () => {
    const a = mintEntityId();
    const cs = await gate.submit(input({
      ops: [
        { type: 'putEntity', entity: { id: a, name: 'a', entityType: 'Insight' } },
        { type: 'addRelation', relation: { from: a, to: mintEntityId(), type: 'related_to' } as never },
      ],
    }));
    expect(cs.status).toBe('failed');
    expect(cs.error).toMatch(/does not exist/);
    expect(await store.getEntity(a as never)).toBeUndefined();
  });

  test('trusted delete accepts a legacy id, as deleteEntity does', async () => {
    await store.putEntity({ id: 'legacy-123' as never, name: 'old', entityType: 'Insight' }, { skipOntologyCheck: true });
    const strict = await gate.submit(input({ kind: 'update', source: 'migration', ops: [{ type: 'deleteEntity', id: 'legacy-123' as never }] }));
    expect(strict.status).toBe('failed');
    const trusted = await gate.submit(input({ kind: 'update', source: 'migration', ops: [{ type: 'deleteEntity', id: 'legacy-123' as never, trusted: true }] }));
    expect(trusted.status).toBe('applied');
    expect(await store.getEntity('legacy-123' as never)).toBeUndefined();
  });

  test('graph keys are not reachable as records', async () => {
    await expect(store.records.putRecord('graph', 'state', {})).rejects.toThrow(/reserved/);
  });
});

describe('/api/v1/changesets', () => {
  let tmpdir: string;
  let store: GraphKMStore;
  let app: express.Express;

  const mount = (readOnly = false) => {
    app = express();
    app.use(express.json());
    const r = Router();
    createKmCoreRouter(store, r, { curation: new CurationGate(store, { policy: POLICY }), readOnly });
    app.use('/api/v1', r);
  };

  beforeEach(async () => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-core-changesets-api-'));
    store = new GraphKMStore({
      dbPath: path.join(tmpdir, 'leveldb'),
      exportDir: path.join(tmpdir, 'exports'),
      debounceMs: 0,
    });
    await store.open();
    mount();
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  test('submit → held → accept', async () => {
    const sub = await request(app).post('/api/v1/changesets').send(input({ source: 'agent' }));
    expect(sub.status).toBe(201);
    expect(sub.body.data.status).toBe('held');
    const id = sub.body.data.id;

    const list = await request(app).get('/api/v1/changesets?status=held');
    expect(list.body.data.map((c: ChangeSet) => c.id)).toEqual([id]);

    const summary = await request(app).get('/api/v1/changesets/summary');
    expect(summary.body.data).toMatchObject({ kb: 'coding', held: 1 });

    const acc = await request(app).post(`/api/v1/changesets/${id}/accept`).set('x-reviewer', 'frank').send({});
    expect(acc.status).toBe(200);
    expect(acc.body.data).toMatchObject({ status: 'accepted', review: { by: 'frank' } });

    const again = await request(app).post(`/api/v1/changesets/${id}/reject`).send({ by: 'frank' });
    expect(again.status).toBe(409);
  });

  test('bad input is a 500 envelope, unknown id a 404', async () => {
    const bad = await request(app).post('/api/v1/changesets').send({ source: 'agent' });
    expect(bad.body.success).toBe(false);
    expect((await request(app).get('/api/v1/changesets/nope')).status).toBe(404);
    expect((await request(app).post('/api/v1/changesets/nope/accept').send({})).status).toBe(404);
  });

  test('settings and outcomes over HTTP', async () => {
    expect((await request(app).get('/api/v1/changesets/settings/source-alignment')).body).toEqual({ success: true, data: null });
    const put = await request(app).put('/api/v1/changesets/settings/source-alignment').set('x-reviewer', 'frank').send({ settings: { actions: { code: { default: 'issue' } } } });
    expect(put.body.data).toMatchObject({ by: 'frank', settings: { actions: { code: { default: 'issue' } } } });
    expect((await request(app).get('/api/v1/changesets/settings/source-alignment')).body.data.settings.actions.code.default).toBe('issue');
    expect((await request(app).put('/api/v1/changesets/settings/source-alignment').send({ settings: [] })).status).toBe(400);
    expect((await request(app).put('/api/v1/changesets/settings/nobody').send({ settings: {} })).status).toBe(400);

    const sub = await request(app).post('/api/v1/changesets').send(input({
      source: 'source-alignment', kind: 'source-edit', ops: [], finding: { id: 'f' },
      sourceEdits: [{ target: { kind: 'code', source: 'c', itemId: 'c:x.ts' }, current: 'x', proposed: 'y', action: 'issue' }],
    }));
    const id = sub.body.data.id;
    expect((await request(app).post(`/api/v1/changesets/${id}/outcome`).send({ edit: 0, action: 'issue', status: 'done' })).status).toBe(409);
    await request(app).post(`/api/v1/changesets/${id}/accept`).send({ by: 'frank' });
    const out = await request(app).post(`/api/v1/changesets/${id}/outcome`).set('x-reviewer', 'align').send({ edit: 0, action: 'issue', status: 'done', ref: 'https://g/issues/3' });
    expect(out.status).toBe(200);
    expect(out.body.data.outcomes).toEqual([expect.objectContaining({ edit: 0, status: 'done', ref: 'https://g/issues/3', by: 'align' })]);
    expect((await request(app).post('/api/v1/changesets/nope/outcome').send({})).status).toBe(404);
  });

  test('bulk accept reports per id', async () => {
    const a = (await request(app).post('/api/v1/changesets').send(input({ source: 'agent' }))).body.data.id;
    const b = (await request(app).post('/api/v1/changesets').send(input())).body.data.id; // applied
    const res = await request(app).post('/api/v1/changesets/accept-bulk').send({ ids: [a, b], by: 'frank' });
    expect(res.body.data).toEqual([
      { id: a, status: 'accepted' },
      expect.objectContaining({ id: b, status: 'error' }),
    ]);
  });

  test('readOnly keeps the read routes only', async () => {
    mount(true);
    expect((await request(app).get('/api/v1/changesets')).status).toBe(200);
    expect((await request(app).post('/api/v1/changesets').send(input())).status).toBe(404);
  });

  test('no gate, no routes', async () => {
    app = express();
    const r = Router();
    createKmCoreRouter(store, r, {});
    app.use('/api/v1', r);
    expect((await request(app).get('/api/v1/changesets')).status).toBe(404);
  });
});

describe('CurationGate journal (review queue survives a rebuilt LevelDB)', () => {
  let tmpdir: string;
  let journalDir: string;

  const openStore = async (db: string) => {
    const s = new GraphKMStore({ dbPath: path.join(tmpdir, db), exportDir: path.join(tmpdir, 'exports'), debounceMs: 0 });
    await s.open();
    return s;
  };

  beforeEach(() => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-core-journal-'));
    journalDir = path.join(tmpdir, 'changesets');
  });

  afterEach(() => {
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  test('held, rejected and accepted are journaled; applied is not', async () => {
    const store = await openStore('db1');
    const gate = new CurationGate(store, { policy: POLICY, journalDir });
    const applied = await gate.submit(input());
    const held = await gate.submit(input({ source: 'agent' }));
    expect(fs.existsSync(path.join(journalDir, `${applied.id}.json`))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(journalDir, `${held.id}.json`), 'utf8')).status).toBe('held');
    await gate.reject(held.id, 'frank', 'no');
    expect(JSON.parse(fs.readFileSync(path.join(journalDir, `${held.id}.json`), 'utf8')).status).toBe('rejected');
    await store.close();
  });

  test('a fresh LevelDB gets the queue back from the journal', async () => {
    const first = await openStore('db1');
    const g1 = new CurationGate(first, { policy: POLICY, journalDir });
    const held = await g1.submit(input({ source: 'agent', ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'Kept', entityType: 'Insight' } }] }));
    const rejected = await g1.submit(input({ source: 'agent', ops: [{ type: 'putEntity', entity: { id: mintEntityId(), name: 'Rejected', entityType: 'Insight' } }] }));
    await g1.reject(rejected.id, 'frank');
    await first.close();

    // The LevelDB is a projection: a rebuild starts from an empty one.
    const rebuilt = await openStore('db2');
    const g2 = new CurationGate(rebuilt, { policy: POLICY, journalDir });
    expect((await g2.list({ status: 'held' })).map((c) => c.id)).toEqual([held.id]);
    expect((await g2.get(rejected.id))?.status).toBe('rejected');
    expect(await g2.counts()).toMatchObject({ held: 1, rejected: 1 });
    // And it can still be accepted after the rebuild.
    await g2.accept(held.id, 'frank');
    expect((await g2.get(held.id))?.status).toBe('accepted');
    await rebuilt.close();
  });

  test('settings and outcomes survive a rebuilt LevelDB', async () => {
    const first = await openStore('db1');
    const g1 = new CurationGate(first, { policy: POLICY, journalDir });
    await g1.setSettings('source-alignment', { actions: { pack: { default: 'none' } } }, 'frank');
    const cs = await g1.submit(input({ source: 'source-alignment', kind: 'source-edit', ops: [], finding: { id: 'f' } }));
    await g1.accept(cs.id, 'frank');
    await g1.recordOutcome(cs.id, { edit: -1, action: 'none', status: 'skipped', error: 'undecided', by: 'align' });
    await first.close();
    const rebuilt = await openStore('db2');
    const g2 = new CurationGate(rebuilt, { policy: POLICY, journalDir });
    expect((await g2.getSettings('source-alignment'))?.settings).toEqual({ actions: { pack: { default: 'none' } } });
    expect((await g2.get(cs.id))?.outcomes?.map((o) => o.status)).toEqual(['skipped']);
    await rebuilt.close();
  });

  test('a journal copy never rolls a store record back', async () => {
    const store = await openStore('db1');
    const g1 = new CurationGate(store, { policy: POLICY, journalDir });
    const held = await g1.submit(input({ source: 'agent' }));
    // Stale journal copy: still says held.
    const stale = fs.readFileSync(path.join(journalDir, `${held.id}.json`), 'utf8');
    await g1.accept(held.id, 'frank');
    fs.writeFileSync(path.join(journalDir, `${held.id}.json`), stale);
    const g2 = new CurationGate(store, { policy: POLICY, journalDir });
    expect((await g2.get(held.id))?.status).toBe('accepted');
    await store.close();
  });

  test('compaction removes the journal file too', async () => {
    const store = await openStore('db1');
    let now = new Date('2026-01-01T00:00:00Z');
    const gate = new CurationGate(store, { policy: POLICY, journalDir, now: () => now });
    const held = await gate.submit(input({ source: 'agent' }));
    await gate.reject(held.id, 'frank');
    now = new Date('2026-12-01T00:00:00Z');
    expect(await gate.compact(90)).toBe(1);
    expect(fs.existsSync(path.join(journalDir, `${held.id}.json`))).toBe(false);
    await store.close();
  });
});
