// Shared by the handlers that read a store's graph directly.
/**
 * Wait until `store` has its whole graph loaded, for handlers that read the
 * graph directly. A consumer may mount the router on its own store type
 * (OKM's GraphStore duck-types GraphKMStore); one without progressive
 * hydration — no `whenHydrated` — is always whole, so there is nothing to wait for.
 */
export async function awaitHydrated(store: unknown): Promise<void> {
  const s = store as { whenHydrated?: () => Promise<void> };
  if (typeof s.whenHydrated === 'function') await s.whenHydrated();
}
