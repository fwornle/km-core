// /api/v1/changesets — submit, list and review changesets.
//
// Registered only when the consumer passes `opts.curation` (a CurationGate).
// Read routes stay in readOnly mode; submit/accept/reject do not.
//
// no-console-log: no diagnostics here; router.ts maps throws to
// {success:false,error}.

import type { ChangeSetStatus, ChangeSetInput } from '../../changesets/types.js';
import type { RouteDescriptor, KmCoreRouterOptions } from '../router.js';

/** A bulk-accept batch id: what accept-bulk generates, and what a client may name. */
const BATCH_RE = /^bulk-[A-Za-z0-9_-]{1,96}$/;

const STATUSES: ChangeSetStatus[] = [
  'proposed', 'applied', 'held', 'accepted', 'rejected', 'discarded', 'failed', 'reverted',
];

const revertOpts = (body: Record<string, unknown> | undefined) => ({ hold: body?.hold === true, force: body?.force === true });
const noteOf = (body: Record<string, unknown> | undefined) => (typeof body?.note === 'string' ? body.note : undefined);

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

  // A producer's settings (e.g. what accepting a source-alignment finding
  // does), written by its viewer's config button. Before /changesets/:id.
  routes.push({
    method: 'get',
    path: '/changesets/settings/:source',
    handler: async (req, res) => {
      const doc = await gate.getSettings(String(req.params.source));
      res.json({ success: true, data: doc ?? null });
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
    method: 'put',
    path: '/changesets/settings/:source',
    handler: async (req, res) => {
      const settings = req.body?.settings;
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        res.status(400).json({ success: false, error: 'settings {} required' });
        return;
      }
      try {
        const doc = await gate.setSettings(String(req.params.source), settings as Record<string, unknown>, reviewer(req));
        res.json({ success: true, data: doc });
      } catch (err) {
        res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  // What carrying out an accepted source-edit did (the applier runs outside the KB).
  routes.push({
    method: 'post',
    path: '/changesets/:id/outcome',
    handler: async (req, res) => {
      const id = String(req.params.id);
      if (!(await gate.get(id))) {
        res.status(404).json({ success: false, error: `changeset ${id} not found` });
        return;
      }
      const b = (req.body ?? {}) as Record<string, unknown>;
      try {
        const cs = await gate.recordOutcome(id, {
          edit: Number(b.edit),
          action: String(b.action ?? ''),
          status: b.status as 'done' | 'failed' | 'skipped',
          ...(typeof b.ref === 'string' ? { ref: b.ref } : {}),
          ...(typeof b.error === 'string' ? { error: b.error } : {}),
          by: reviewer(req),
        });
        res.json({ success: true, data: cs });
      } catch (err) {
        res.status(409).json({ success: false, error: err instanceof Error ? err.message : String(err) });
      }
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
      // One id for the whole accept, so it can be evaluated and reverted as one.
      // A client that sends one selection in several requests (to show
      // progress) names the batch itself, so all its parts stay one batch.
      const given = typeof req.body?.batch === 'string' && BATCH_RE.test(req.body.batch) ? req.body.batch as string : null;
      if (req.body?.batch !== undefined && !given) {
        res.status(400).json({ success: false, error: `batch must match ${BATCH_RE}` });
        return;
      }
      const batch = given ?? `bulk-${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`;
      const stamped = ids.length > 1 || given !== null;
      const results = [];
      for (const id of ids) {
        try {
          const cs = await gate.accept(id, by, req.body?.note, stamped ? batch : undefined);
          results.push({ id, status: cs.status, ...(cs.error ? { error: cs.error } : {}) });
        } catch (err) {
          results.push({ id, status: 'error', error: err instanceof Error ? err.message : String(err) });
        }
      }
      res.json({ success: true, data: results, ...(stamped ? { batch } : {}) });
    },
  });

  // Undo (P4 evaluation gate): one changeset, a whole group (one workflow run)
  // or a bulk-accept batch. `hold: true` puts them back in the review queue.
  routes.push({
    method: 'post',
    path: '/changesets/revert-group',
    handler: async (req, res) => {
      const groupId = typeof req.body?.groupId === 'string' ? req.body.groupId : '';
      const batch = typeof req.body?.batch === 'string' ? req.body.batch : '';
      if (!groupId && !batch) {
        res.status(400).json({ success: false, error: 'groupId or batch required' });
        return;
      }
      const data = groupId
        ? await gate.revertGroup(groupId, reviewer(req), noteOf(req.body), revertOpts(req.body))
        : await gate.revertBatch(batch, reviewer(req), noteOf(req.body), revertOpts(req.body));
      res.status(data.failed ? 409 : 200).json({ success: !data.failed, data, ...(data.failed ? { error: data.failed.error } : {}) });
    },
  });

  routes.push({
    method: 'post',
    path: '/changesets/:id/revert',
    handler: async (req, res) => {
      const id = String(req.params.id);
      if (!(await gate.get(id))) {
        res.status(404).json({ success: false, error: `changeset ${id} not found` });
        return;
      }
      try {
        const cs = await gate.revert(id, reviewer(req), noteOf(req.body), revertOpts(req.body));
        res.json({ success: true, data: cs });
      } catch (err) {
        res.status(409).json({ success: false, error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  // withdraw (0.2.5): the producer takes back a held proposal → discarded, not rejected.
  for (const verb of ['accept', 'reject', 'withdraw'] as const) {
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
          : verb === 'reject'
            ? await gate.reject(id, reviewer(req), req.body?.note)
            : await gate.withdraw(id, reviewer(req), req.body?.note);
        res.status(cs.status === 'failed' ? 422 : 200).json({ success: cs.status !== 'failed', data: cs, ...(cs.error ? { error: cs.error } : {}) });
      },
    });
  }

  return routes;
}
