// KM roadmap P6: one upper ontology (shared categories) and ontology edits as
// changesets — held, accepted (file rewritten + registry reloaded), reverted.

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  GraphKMStore,
  CurationGate,
  OntologyRegistry,
  validatePolicy,
  type ChangeSetInput,
} from '../../src/index.js';

const PROV = { provider: 'test', model: 'm', runId: 'r1', timestamp: '2026-12-13T00:00:00.000Z' };
const POLICY = validatePolicy({ kb: 'coding', rules: [{ kind: 'ontology', action: 'hold' }, { source: 'migration', action: 'apply' }] });

const write = (p: string, j: unknown) => fs.writeFileSync(p, JSON.stringify(j, null, 2));
const read = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

describe('ontology categories and changesets', () => {
  let tmp: string;
  let real: string;
  let dir: string;
  let store: GraphKMStore;
  let registry: OntologyRegistry;
  let gate: CurationGate;
  let reloads: number;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-core-onto-'));
    // The files live one level up and the registry's dir links them, as in
    // coding's .data/ontologies/obs-api.
    real = path.join(tmp, 'ontologies');
    dir = path.join(real, 'kb');
    fs.mkdirSync(dir, { recursive: true });
    write(path.join(real, 'upper.json'), {
      meta: { name: 'upper', version: '1', description: 'u' },
      classes: {
        Component: { description: 'c', relationships: {}, category: 'System' },
        Fault: { description: 'f', relationships: {}, category: 'Failure' },
        Failure: { description: 'OKM-style root', relationships: {} },
      },
    });
    write(path.join(real, 'lower.json'), {
      meta: { name: 'lower', version: '1', description: 'l' },
      classes: {
        Adapter: { extends: 'Component', description: 'a', relationships: {} },
        Incident: { extends: 'Failure', description: 'i', relationships: {} },
      },
    });
    fs.symlinkSync('../upper.json', path.join(dir, 'upper.json'));
    fs.symlinkSync('../lower.json', path.join(dir, 'lower.json'));
    registry = new OntologyRegistry({ ontologyDir: dir });
    store = new GraphKMStore({ dbPath: path.join(tmp, 'leveldb'), exportDir: path.join(tmp, 'exports'), debounceMs: 0 });
    await store.open();
    reloads = 0;
    gate = new CurationGate(store, {
      policy: POLICY,
      trust: false,
      ontology: { dir, reload: async () => { reloads++; await registry.reload(); } },
    });
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const put = (className: string, classDef: Record<string, unknown>, file = 'lower.json'): ChangeSetInput => ({
    source: 'agent', kind: 'ontology', ops: [],
    ontologyOps: [{ type: 'putClass', file, className, classDef: classDef as never }],
    provenance: PROV, rationale: 'add a class', evidence: [],
  });

  test('categoryOf: own category, inherited along extends, or an OKM root by name', () => {
    expect(registry.categoryOf('Component')).toBe('System');
    expect(registry.categoryOf('Adapter')).toBe('System');
    expect(registry.categoryOf('Incident')).toBe('Failure');
    expect(registry.categoryOf('Nope')).toBeUndefined();
  });

  test('an ontology changeset is held, then accept writes the real file and reloads', async () => {
    const cs = await gate.submit(put('Plugin', { extends: 'Adapter', description: 'p', relationships: {} }));
    expect(cs.status).toBe('held');
    expect(registry.isValidClass('Plugin')).toBe(false);

    const done = await gate.accept(cs.id, 'tester');
    expect(done.status).toBe('accepted');
    expect(reloads).toBe(1);
    expect(registry.categoryOf('Plugin')).toBe('System');
    // Written through the link, not over it.
    expect(fs.lstatSync(path.join(dir, 'lower.json')).isSymbolicLink()).toBe(true);
    expect(read(path.join(real, 'lower.json')).classes.Plugin.extends).toBe('Adapter');

    await gate.revert(done.id, 'tester');
    expect(read(path.join(real, 'lower.json')).classes.Plugin).toBeUndefined();
    expect(registry.isValidClass('Plugin')).toBe(false);
  });

  test('revert refuses while the class changed since, unless forced', async () => {
    const cs = await gate.accept((await gate.submit(put('Plugin', { extends: 'Adapter', description: 'p', relationships: {} }))).id, 't');
    const j = read(path.join(real, 'lower.json'));
    j.classes.Plugin.description = 'edited by hand';
    write(path.join(real, 'lower.json'), j);
    await expect(gate.revert(cs.id, 't')).rejects.toThrow(/changed since/);
    await gate.revert(cs.id, 't', undefined, { force: true });
    expect(read(path.join(real, 'lower.json')).classes.Plugin).toBeUndefined();
  });

  test('an edit that breaks the hierarchy fails and writes nothing', async () => {
    const before = fs.readFileSync(path.join(real, 'lower.json'), 'utf8');
    const orphan = await gate.accept((await gate.submit(put('Orphan', { extends: 'Missing', description: 'o', relationships: {} }))).id, 't');
    expect(orphan.status).toBe('failed');
    expect(orphan.error).toMatch(/extends Missing/);

    const del = await gate.submit({
      source: 'agent', kind: 'ontology', ops: [],
      ontologyOps: [{ type: 'deleteClass', file: 'upper.json', className: 'Component' }],
      provenance: PROV, rationale: 'drop', evidence: [],
    });
    const failed = await gate.accept(del.id, 't');
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/still extends Component/);
    expect(fs.readFileSync(path.join(real, 'lower.json'), 'utf8')).toBe(before);
  });

  test('input checks: unknown category, path in file name, ontologyOps on another kind', async () => {
    await expect(gate.submit(put('X', { description: 'x', relationships: {}, category: 'Stuff' }))).rejects.toThrow(/unknown category/);
    await expect(gate.submit(put('X', { description: 'x', relationships: {} }, '../lower.json'))).rejects.toThrow(/not an ontology file name/);
    await expect(gate.submit({ ...put('X', { description: 'x', relationships: {} }), kind: 'add' })).rejects.toThrow(/belong to kind ontology/);
  });

  test('a gate without an ontology directory fails the apply instead of writing elsewhere', async () => {
    const bare = new CurationGate(store, { policy: validatePolicy({ kb: 'x', rules: [{ kind: 'ontology', action: 'apply' }] }), trust: false });
    const cs = await bare.submit(put('Plugin', { extends: 'Adapter', description: 'p', relationships: {} }));
    expect(cs.status).toBe('failed');
    expect(cs.error).toMatch(/no ontology directory/);
  });
});
