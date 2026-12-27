// SPDX-License-Identifier: AGPL-3.0-only
// Resilient app startup orchestration: guards against unhandled auth-session or dynamic-import
// rejections leaving <div id="root"></div> blank, with a one-shot reload on stale-chunk errors.

export const BOOT_CHUNK_RELOAD_KEY = 'ludy-boot-chunk-reload';
export const BOOT_CHUNK_RELOAD_TTL_MS = 30_000;

const CHUNK_LOAD_ERROR_PATTERNS = [
  'failed to fetch dynamically imported module',
  'importing a module script failed',
  'error loading dynamically imported module',
  'chunkloaderror',
  'loading chunk',
] as const;

export function isChunkLoadError(error: unknown): boolean {
  const parts: string[] = [];
  if (typeof error === 'string') {
    parts.push(error);
  } else if (error instanceof Error) {
    if (error.name) parts.push(error.name);
    if (error.message) parts.push(error.message);
  } else if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    if (typeof record['name'] === 'string') parts.push(record['name']);
    if (typeof record['message'] === 'string') parts.push(record['message']);
  }
  if (parts.length === 0) return false;
  const combined = parts.join(' ').toLowerCase();
  return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => combined.includes(pattern));
}

export interface TryChunkReloadOnceDeps {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null | undefined;
  now?: (() => number) | undefined;
  reload?: (() => void) | undefined;
}

function defaultSessionStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function tryChunkReloadOnce(deps: TryChunkReloadOnceDeps = {}): boolean {
  const now = (deps.now ?? Date.now)();
  const storage = deps.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) {
    return false;
  }
  try {
    const raw = storage.getItem(BOOT_CHUNK_RELOAD_KEY);
    if (raw !== null) {
      const lastReload = Number(raw);
      const elapsed = now - lastReload;
      if (Number.isFinite(lastReload) && elapsed >= 0 && elapsed < BOOT_CHUNK_RELOAD_TTL_MS) {
        return false;
      }
    }
    storage.setItem(BOOT_CHUNK_RELOAD_KEY, String(now));
  } catch {
    // Private browsing or blocked storage: skip reload to avoid an unbounded reload loop.
    return false;
  }
  const reload =
    deps.reload ??
    (() => {
      if (typeof window !== 'undefined') window.location.reload();
    });
  reload();
  return true;
}

export interface BootAppDeps<TRouter> {
  loadConfig: () => Promise<{ brandName?: string | undefined }>;
  ensureLocaleLoaded?: (() => Promise<unknown>) | undefined;
  hydrateQueryCache?: (() => Promise<unknown>) | undefined;
  verifyHydratedSession?: (() => Promise<void>) | undefined;
  setBrandName: (name: unknown) => void;
  onBrandReady?: (() => void) | undefined;
  discardHostedLogin: () => void;
  renderServerUnreachable: () => void;
  bootWorkspaceAuthSession: (opts: { prepareNavigation: () => Promise<() => void> }) => Promise<unknown>;
  importRouter: () => Promise<{ router: TRouter }>;
  navigateToLogin: (router: TRouter) => void;
  renderRouter: (router: TRouter) => void;
  renderBootFailed: (error: unknown) => void;
  tryChunkReload?: (() => boolean) | undefined;
}

export async function bootApp<TRouter>(deps: BootAppDeps<TRouter>): Promise<void> {
  // Fetch the active locale catalog and hydrate allowlisted IndexedDB query cache in parallel with /api/config
  // so initial render never waits on a serial waterfall (#8173, #13280).
  const localePromise = deps.ensureLocaleLoaded ? deps.ensureLocaleLoaded() : Promise.resolve();
  // Attach a no-op rejection handler so an early chunk failure never triggers an unhandled rejection while loadConfig() settles.
  localePromise.catch(() => {});
  const queryCachePromise = deps.hydrateQueryCache ? deps.hydrateQueryCache().catch(() => {}) : Promise.resolve();
  let config: { brandName?: string | undefined };
  try {
    config = await deps.loadConfig();
  } catch {
    deps.discardHostedLogin();
    try {
      await localePromise;
      deps.renderServerUnreachable();
    } catch (localeError) {
      const tryReload = deps.tryChunkReload ?? (() => tryChunkReloadOnce());
      if (isChunkLoadError(localeError) && tryReload()) {
        return;
      }
      deps.renderBootFailed(localeError);
    }
    return;
  }
  deps.setBrandName(config.brandName);
  deps.onBrandReady?.();

  try {
    let loadedRouterPromise: Promise<TRouter> | null = null;
    const loadRouter = (): Promise<TRouter> => {
      if (loadedRouterPromise === null) {
        loadedRouterPromise = deps.importRouter().then((mod) => mod.router);
        // Attach a no-op handler so an early chunk failure never triggers an unhandled rejection while auth settles.
        loadedRouterPromise.catch(() => {});
      }
      return loadedRouterPromise;
    };

    // Start importing the router chunk in parallel with locale + workspace auth boot + IDB query hydration (#11741, #13280).
    const routerPromise = loadRouter();
    await Promise.all([
      localePromise,
      queryCachePromise,
      deps.bootWorkspaceAuthSession({
        prepareNavigation: async () => {
          const router = await loadRouter();
          return () => deps.navigateToLogin(router);
        },
      }),
    ]);
    if (deps.verifyHydratedSession) {
      await deps.verifyHydratedSession().catch(() => {});
    }
    const router = await routerPromise;
    deps.renderRouter(router);
  } catch (error) {
    const tryReload = deps.tryChunkReload ?? (() => tryChunkReloadOnce());
    if (isChunkLoadError(error) && tryReload()) {
      return;
    }
    deps.renderBootFailed(error);
  }
}
