// /api/v1/changesets — submit, list and review changesets.
//
// Registered only when the consumer passes `opts.curation` (a CurationGate).
// Read routes stay in readOnly mode; submit/accept/reject do not.
//
// no-console-log: no diagnostics here; router.ts maps throws to
// {success:false,error}.

import type { ChangeSetStatus, ChangeSetInput } from '../../changesets/types.js';
import type { RouteDescriptor, KmCoreRouterOptions } from '../router.js';

const STATUSES: ChangeSetStatus[] = [
  'proposed', 'applied', 'held', 'accepted', 'rejected', 'discarded', 'failed',
];

function reviewer(req: { body?: Record<string, unknown>; headers?: Record<string, unknown> }): string {
  const fromBody = typeof req.body?.by === 'string' ? req.body.by.trim() : '';
  const fromHeader = typeof req.headers?.['x-reviewer'] === 'string' ? String(req.headers['x-reviewer']).trim() : '';
  return fromBody || fromHeader || 'unknown';
}

export function changesetRoutes(opts: KmCoreRouterOptions = {}): RouteDescriptor[] {
  const gate = opts.curation;
  if (!gate) return [];
  const routes: RouteDescriptor[] = [];

  routes.push({
    method: 'get',
    path: '/changesets',
    handler: async (req, res) => {
      const raw = typeof req.query?.status === 'string' ? req.query.status : undefined;
      const status = raw
        ? (raw.split(',').filter((s: string) => STATUSES.includes(s as ChangeSetStatus)) as ChangeSetStatus[])
        : undefined;
      const limit = Number.parseInt(String(req.query?.limit ?? ''), 10);
      const data = await gate.list({
        status,
        source: typeof req.query?.source === 'string' ? req.query.source : undefined,
        groupId: typeof req.query?.groupId === 'string' ? req.query.groupId : undefined,
        limit: Number.isFinite(limit) && limit > 0 ? limit : 200,
      });
      res.json({ success: true, data });
    },
  });

  routes.push({
    method: 'get',
    path: '/changesets/summary',
    handler: async (_req, res) => {
      res.json({ success: true, data: { kb: gate.currentPolicy.kb, ...(await gate.counts()) } });
    },
  });

  routes.push({
    method: 'get',
    path: '/changesets/:id',
    handler: async (req, res) => {
      const cs = await gate.get(String(req.params.id));
      if (!cs) {
        res.status(404).json({ success: false, error: `changeset ${String(req.params.id)} not found` });
        return;
      }
      res.json({ success: true, data: cs });
    },
  });

  if (opts.readOnly === true) return routes;

  routes.push({
    method: 'post',
    path: '/changesets',
    handler: async (req, res) => {
      const cs = await gate.submit(req.body as ChangeSetInput);
      res.status(cs.status === 'failed' ? 422 : 201).json({ success: cs.status !== 'failed', data: cs, ...(cs.error ? { error: cs.error } : {}) });
    },
  });

  routes.push({
    method: 'post',
    path: '/changesets/accept-bulk',
    handler: async (req, res) => {
      const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(String) : [];
      if (ids.length === 0) {
        res.status(400).json({ success: false, error: 'ids[] required' });
        return;
      }
      const by = reviewer(req);
      const results = [];
      for (const id of ids) {
        try {
          const cs = await gate.accept(id, by, req.body?.note);
          results.push({ id, status: cs.status, ...(cs.error ? { error: cs.error } : {}) });
        } catch (err) {
          results.push({ id, status: 'error', error: err instanceof Error ? err.message : String(err) });
        }
      }
      res.json({ success: true, data: results });
    },
  });

  for (const verb of ['accept', 'reject'] as const) {
    routes.push({
      method: 'post',
      path: `/changesets/:id/${verb}`,
      handler: async (req, res) => {
        const id = String(req.params.id);
        const existing = await gate.get(id);
        if (!existing) {
          res.status(404).json({ success: false, error: `changeset ${id} not found` });
          return;
        }
        if (existing.status !== 'held') {
          res.status(409).json({ success: false, error: `changeset ${id} is ${existing.status}, not held` });
          return;
        }
        const cs = verb === 'accept'
          ? await gate.accept(id, reviewer(req), req.body?.note)
          : await gate.reject(id, reviewer(req), req.body?.note);
        res.status(cs.status === 'failed' ? 422 : 200).json({ success: cs.status !== 'failed', data: cs, ...(cs.error ? { error: cs.error } : {}) });
      },
    });
  }

  return routes;
}
