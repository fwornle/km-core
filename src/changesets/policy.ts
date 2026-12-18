// Curation policy: which changesets are applied, held for review, or
// discarded. First matching rule wins; no match = the policy default
// (`hold` unless stated). km-core takes the policy as a parsed object —
// the consumer reads it from YAML (km-core carries no YAML parser).

import { z } from 'zod';
import {
  CHANGESET_KINDS,
  CHANGESET_SOURCES,
  type ChangeSet,
  type CurationAction,
  type CurationPolicy,
  type CurationRule,
} from './types.js';

const oneOrMany = <T extends z.ZodTypeAny>(t: T) => z.union([t, z.array(t).min(1)]);
const action = z.enum(['apply', 'hold', 'discard']);

const ruleSchema = z
  .object({
    source: oneOrMany(z.enum(CHANGESET_SOURCES)).optional(),
    kind: oneOrMany(z.enum(CHANGESET_KINDS)).optional(),
    entityType: oneOrMany(z.string().min(1)).optional(),
    layer: oneOrMany(z.string().min(1)).optional(),
    nearDuplicateAbove: z.number().min(0).max(1).optional(),
    evidenceBelow: z.number().int().min(1).optional(),
    action,
    reason: z.string().optional(),
  })
  .strict();

const policySchema = z
  .object({
    kb: z.string().min(1),
    rules: z.array(ruleSchema),
    default: action.optional(),
  })
  .strict();

/** Parse and check a policy object (e.g. the result of a YAML parse). */
export function validatePolicy(input: unknown): CurationPolicy {
  const parsed = policySchema.safeParse(input);
  if (!parsed.success) {
    const where = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`invalid curation policy: ${where}`);
  }
  return parsed.data as CurationPolicy;
}

export interface PolicyContext {
  /**
   * Highest similarity of the changeset's new content to what the KB
   * already holds (0–1). Called at most once, and only when a rule that
   * could otherwise match has `nearDuplicateAbove`. May also name the
   * entity it matched best (`match`), so a reviewer can compare the two.
   */
  similarity?: (cs: ChangeSet) => Promise<number | SimilarityScore>;
  /**
   * How much independent evidence backs the changeset's new content (the
   * consumer decides the unit, e.g. distinct days among an insight's source
   * digests). Called at most once, and only when a rule that could otherwise
   * match has `evidenceBelow`. NaN (or no hook) = unknown: the rule is skipped.
   */
  evidence?: (cs: ChangeSet) => Promise<number> | number;
}

export interface SimilarityScore {
  score: number;
  /** Id of the existing entity the changeset matched best. */
  match?: string;
}

export interface PolicyResult {
  action: CurationAction;
  rule: number;
  reason: string;
  similarity?: number;
  similarTo?: string;
  evidence?: number;
}

const asList = <T>(v: T | T[] | undefined): T[] | undefined =>
  v === undefined ? undefined : Array.isArray(v) ? v : [v];

function entityTypesOf(cs: ChangeSet): string[] {
  const out: string[] = [];
  for (const op of cs.ops) if (op.type === 'putEntity') out.push(op.entity.entityType);
  return out;
}

function matchesStatic(rule: CurationRule, cs: ChangeSet): boolean {
  const sources = asList(rule.source);
  if (sources && !sources.includes(cs.source)) return false;
  const kinds = asList(rule.kind);
  if (kinds && !kinds.includes(cs.kind)) return false;
  const layers = asList(rule.layer);
  if (layers && (cs.layer === undefined || !layers.includes(cs.layer))) return false;
  const types = asList(rule.entityType);
  if (types && !entityTypesOf(cs).some((t) => types.includes(t))) return false;
  return true;
}

function describe(rule: CurationRule): string {
  const parts: string[] = [];
  if (rule.source !== undefined) parts.push(`source=${asList(rule.source)!.join('|')}`);
  if (rule.kind !== undefined) parts.push(`kind=${asList(rule.kind)!.join('|')}`);
  if (rule.entityType !== undefined) parts.push(`entityType=${asList(rule.entityType)!.join('|')}`);
  if (rule.layer !== undefined) parts.push(`layer=${asList(rule.layer)!.join('|')}`);
  if (rule.nearDuplicateAbove !== undefined) parts.push(`similarity>${rule.nearDuplicateAbove}`);
  if (rule.evidenceBelow !== undefined) parts.push(`evidence<${rule.evidenceBelow}`);
  return parts.length ? parts.join(' ') : 'any';
}

/** Decide what happens to a changeset under a policy. */
export async function evaluatePolicy(
  policy: CurationPolicy,
  cs: ChangeSet,
  ctx: PolicyContext = {},
): Promise<PolicyResult> {
  let similarity: number | undefined;
  let similarTo: string | undefined;
  let similarityKnown = false;
  let evidence: number | undefined;
  let evidenceKnown = false;
  const extras = () => ({
    ...(similarityKnown ? { similarity } : {}),
    ...(similarTo ? { similarTo } : {}),
    ...(evidenceKnown && Number.isFinite(evidence) ? { evidence } : {}),
  });

  for (let i = 0; i < policy.rules.length; i++) {
    const rule = policy.rules[i];
    if (!matchesStatic(rule, cs)) continue;
    if (rule.nearDuplicateAbove !== undefined) {
      if (!ctx.similarity) continue; // cannot tell — the rule does not apply
      if (!similarityKnown) {
        const got = await ctx.similarity(cs);
        if (typeof got === 'number') similarity = got;
        else {
          similarity = got.score;
          if (got.match) similarTo = got.match;
        }
        similarityKnown = true;
      }
      if (!(similarity! > rule.nearDuplicateAbove)) continue;
    }
    if (rule.evidenceBelow !== undefined) {
      if (!ctx.evidence) continue; // cannot tell — the rule does not apply
      if (!evidenceKnown) {
        evidence = await ctx.evidence(cs);
        evidenceKnown = true;
      }
      // NaN / non-finite = unknown: never "below" a threshold.
      if (!Number.isFinite(evidence) || !(evidence! < rule.evidenceBelow)) continue;
    }
    return {
      action: rule.action,
      rule: i,
      reason: rule.reason ?? `rule ${i + 1} (${describe(rule)})`,
      ...extras(),
    };
  }
  return {
    action: policy.default ?? 'hold',
    rule: -1,
    reason: `no rule matched in the ${policy.kb} policy; default`,
    ...extras(),
  };
}
