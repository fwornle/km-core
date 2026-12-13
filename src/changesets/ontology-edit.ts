// Ontology edits as changesets (KM roadmap P6).
//
// A class added, changed or removed is a reviewable unit like any entity
// write: a changeset of kind `ontology` carries `ontologyOps`, the policy
// decides (both KBs hold `ontology` changesets), and applying one rewrites
// the ontology file and reloads the registry. Undo puts each class back as it
// was, while the class still reads as the apply left it.
//
// Files are edited where they really are: an ontology directory may consist
// of symlinks (coding's obs-api dir links its siblings), and renaming a temp
// file onto the link would replace the link with a copy.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OntologyClass, OntologyFile } from '../types/ontology.js';
import { isUpperCategory } from '../ontology/categories.js';

export type OntologyOp =
  | { type: 'putClass'; file: string; className: string; classDef: OntologyClass }
  | { type: 'deleteClass'; file: string; className: string };

export interface OntologyUndoEntry {
  file: string;
  className: string;
  /** The class before the apply (`null` = did not exist). */
  before: OntologyClass | null;
  /** The class right after the apply (`null` = removed). */
  after: OntologyClass | null;
}

const stable = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
};
const same = (a: unknown, b: unknown) => stable(a) === stable(b);

/** An ontology file name inside the directory: no path, no display overlay. */
export function checkOntologyOp(op: OntologyOp): void {
  if (!op || (op.type !== 'putClass' && op.type !== 'deleteClass')) throw new Error(`unknown ontology op: ${String((op as { type?: unknown })?.type)}`);
  if (typeof op.file !== 'string' || op.file !== path.basename(op.file) || !op.file.endsWith('.json') || op.file.endsWith('.display.json')) {
    throw new Error(`ontology op: '${String(op.file)}' is not an ontology file name`);
  }
  if (typeof op.className !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(op.className)) {
    throw new Error(`ontology op: invalid class name '${String(op.className)}'`);
  }
  if (op.type === 'putClass') {
    const d = op.classDef;
    if (!d || typeof d.description !== 'string' || !d.description.trim()) throw new Error(`ontology op: class ${op.className} needs a description`);
    if (!d.relationships || typeof d.relationships !== 'object') throw new Error(`ontology op: class ${op.className} needs relationships ({} for none)`);
    if (d.category !== undefined && !isUpperCategory(d.category)) throw new Error(`ontology op: class ${op.className} names unknown category '${String(d.category)}'`);
  }
}

function realFile(dir: string, file: string): string {
  const p = path.join(dir, file);
  if (!fs.existsSync(p)) throw new Error(`ontology file ${file} not found in ${dir}`);
  return fs.realpathSync(p);
}

function readFile(p: string): OntologyFile {
  const j = JSON.parse(fs.readFileSync(p, 'utf8')) as OntologyFile;
  if (!j?.meta || !j.classes) throw new Error(`${p} is not an ontology file`);
  return j;
}

function writeFile(p: string, j: OntologyFile): void {
  const tmp = `${p}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

/** Every class name the directory defines, by the files the registry loads. */
function classNames(dir: string, files: Map<string, OntologyFile>): Set<string> {
  const names = new Set<string>();
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || f.endsWith('.display.json')) continue;
    const j = files.get(f) ?? (() => { try { return readFile(path.join(dir, f)); } catch { return null; } })();
    for (const n of Object.keys(j?.classes ?? {})) names.add(n);
  }
  return names;
}

/**
 * Apply ontology ops to the files in `dir`. All-or-nothing: every op is
 * checked against the edited state first (a parent must exist, a class still
 * extended by another may not go), then the files are written.
 */
export function applyOntologyOps(dir: string, ops: OntologyOp[]): OntologyUndoEntry[] {
  ops.forEach(checkOntologyOp);
  const files = new Map<string, OntologyFile>();
  const paths = new Map<string, string>();
  const load = (file: string) => {
    if (!files.has(file)) {
      const p = realFile(dir, file);
      paths.set(file, p);
      files.set(file, readFile(p));
    }
    return files.get(file)!;
  };
  const undo: OntologyUndoEntry[] = [];
  for (const op of ops) {
    const j = load(op.file);
    const before = (j.classes[op.className] as OntologyClass | undefined) ?? null;
    if (op.type === 'putClass') j.classes[op.className] = op.classDef;
    else {
      if (!before) throw new Error(`ontology op: ${op.file} has no class ${op.className}`);
      delete j.classes[op.className];
    }
    const seen = undo.find((u) => u.file === op.file && u.className === op.className);
    const after = (j.classes[op.className] as OntologyClass | undefined) ?? null;
    if (seen) seen.after = after;
    else undo.push({ file: op.file, className: op.className, before, after });
  }
  const names = classNames(dir, files);
  for (const [file, j] of files) {
    for (const [n, c] of Object.entries(j.classes)) {
      if (c.extends && !names.has(c.extends)) throw new Error(`ontology op: ${file}:${n} extends ${c.extends}, which no ontology file defines`);
    }
  }
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || f.endsWith('.display.json') || files.has(f)) continue;
    let j: OntologyFile;
    try { j = readFile(path.join(dir, f)); } catch { continue; }
    for (const [n, c] of Object.entries(j.classes)) {
      if (c.extends && !names.has(c.extends)) throw new Error(`ontology op: ${f}:${n} still extends ${c.extends}`);
    }
  }
  for (const [file, j] of files) writeFile(paths.get(file)!, j);
  return undo;
}

/** Classes changed since the apply (their revert would lose that change). */
export function ontologyConflicts(dir: string, undo: OntologyUndoEntry[]): string[] {
  const out: string[] = [];
  for (const u of undo) {
    let now: OntologyClass | null = null;
    try { now = (readFile(realFile(dir, u.file)).classes[u.className] as OntologyClass | undefined) ?? null; } catch { now = null; }
    if (!same(now, u.after)) out.push(`${u.file}:${u.className}`);
  }
  return out;
}

/** Put every class back as it was before the apply. */
export function revertOntologyOps(dir: string, undo: OntologyUndoEntry[]): void {
  const ops: OntologyOp[] = [...undo].reverse().map((u) => (u.before
    ? { type: 'putClass', file: u.file, className: u.className, classDef: u.before }
    : { type: 'deleteClass', file: u.file, className: u.className }));
  applyOntologyOps(dir, ops);
}
