// SPDX-License-Identifier: AGPL-3.0-only
// Resilient app startup orchestration: guards against unhandled auth-session or dynamic-import
// rejections leaving <div id="root"></div> blank, with a one-shot reload on stale-chunk errors.
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  isChunkLoadError,
  isChunkReloadPending,
  tryChunkReloadOnce,
} from './chunk-reload.ts';

export {
  CHUNK_RELOAD_COOLDOWN_MS as BOOT_CHUNK_RELOAD_TTL_MS,
  CHUNK_RELOAD_STORAGE_KEY as BOOT_CHUNK_RELOAD_KEY,
  isChunkLoadError,
  tryChunkReloadOnce,
};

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
      if (isChunkReloadPending()) return;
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
    if (isChunkReloadPending()) return;
    const tryReload = deps.tryChunkReload ?? (() => tryChunkReloadOnce());
    if (isChunkLoadError(error) && tryReload()) {
      return;
    }
    deps.renderBootFailed(error);
  }
}
