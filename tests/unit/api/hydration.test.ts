// awaitHydrated: graph-reading handlers wait for a progressive hydration, and
// still work on a consumer's own store type that has no hydration at all
// (OKM mounts the router on its GraphStore; 0.2.6 called store.whenHydrated()
// unconditionally and every /clusters, /stats, /export, /graph/* answered 500).
import { describe, expect, it } from 'vitest';
import { awaitHydrated } from '../../../src/api/hydration.js';

describe('awaitHydrated', () => {
  it('resolves at once for a store without whenHydrated', async () => {
    await expect(awaitHydrated({ graph: {} })).resolves.toBeUndefined();
  });

  it('waits for whenHydrated when the store has it', async () => {
    let done = false;
    const store = { whenHydrated: () => new Promise<void>((r) => setTimeout(() => { done = true; r(); }, 20)) };
    await awaitHydrated(store);
    expect(done).toBe(true);
  });

  it('passes a failed hydration on', async () => {
    await expect(awaitHydrated({ whenHydrated: () => Promise.reject(new Error('hydration failed')) })).rejects.toThrow('hydration failed');
  });
});
