import './share-boot.ts';
import './zod-jitless.ts';
import { IconDefaults } from '@ludy/ui/components/icon-defaults';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BootFailed } from './components/boot-failed.tsx';
import { ServerUnreachable } from './components/server-unreachable.tsx';
import { brandName, setBrandName } from './i18n/brand.ts';
import { I18nProvider } from './i18n/provider.tsx';
import { ensureLocaleChunksLoaded, ensureLocaleLoaded, isLocaleLoaded, startLocaleSync } from './i18n/runtime.ts';
import { startThemeSync } from './lib/theme-runtime.ts';
import { getCurrentOrg, queryClient } from './lib/api.ts';
import { bootApp } from './lib/app-boot.ts';
import { captureHostedCallback, discardHostedLogin, loadConfig } from './lib/auth.ts';
import { bootWorkspaceAuthSession, clearLocalUserSessionState, handleCrossTabSessionSwitch } from './lib/ceremony-boot.ts';
import { registerChunkReloadListener } from './lib/chunk-reload.ts';
import { handlePostLogoutPageShow, isPostLogoutRedirectPending } from './lib/oauth-login.ts';
import {
  attachQueryCachePersister,
  hydrateQueryCacheForBoot,
  startQueryCacheSync,
  sweepExpiredQueryCacheEntries,
  verifyBootHydratedSession,
  wipeQueryCache,
} from './lib/query-cache-idb.ts';
import './styles.css';

// The hosted login's one-time code leaves the address bar before anything can fail or read it (lib/auth.ts).
captureHostedCallback();
// Silently reload once per 30s if a lazy JS chunk fails to load after a deploy (#14198).
registerChunkReloadListener();
const root = createRoot(document.getElementById('root') as HTMLElement);
startLocaleSync();
startThemeSync();
// Prevent bfcache restore after a post-logout redirect from showing the previous signed-out view (#12672).
window.addEventListener('pageshow', (event) => {
  if (handlePostLogoutPageShow(event)) {
    void wipeQueryCache({ reason: 'logout', queryClient });
  }
});

async function start() {
  let bootHydratedFingerprint: string | null = null;
  let queryCacheLifecycleStarted = false;
  const ensureQueryCacheLifecycle = () => {
    if (queryCacheLifecycleStarted) return;
    queryCacheLifecycleStarted = true;
    attachQueryCachePersister({
      queryClient,
      getActiveOrgSlug: getCurrentOrg,
      onSessionSwitch: handleCrossTabSessionSwitch,
    });
    startQueryCacheSync({
      queryClient,
      getActiveOrgSlug: getCurrentOrg,
      onRemoteWipe: (message) => {
        if (message.reason === 'user_switch') {
          handleCrossTabSessionSwitch();
          return;
        }
        if (message.reason === 'logout' || message.reason === 'session_expired') {
          void clearLocalUserSessionState();
        }
      },
      onSessionSwitch: handleCrossTabSessionSwitch,
    });
    // One-shot idle sweep of expired IndexedDB records across all org scopes (#13280).
    const runExpiredSweep = () => {
      void sweepExpiredQueryCacheEntries().catch(() => {});
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(runExpiredSweep, { timeout: 5_000 });
    } else {
      setTimeout(runExpiredSweep, 1_000);
    }
  };

  await bootApp({
    loadConfig,
    ensureLocaleLoaded,
    hydrateQueryCache: async () => {
      const result = await hydrateQueryCacheForBoot({
        queryClient,
        pathname: window.location.pathname,
      });
      bootHydratedFingerprint = result.userFingerprint;
    },
    verifyHydratedSession: async () => {
      await verifyBootHydratedSession({
        queryClient,
        hydratedUserFingerprint: bootHydratedFingerprint,
      });
      ensureQueryCacheLifecycle();
    },
    setBrandName,
    onBrandReady: () => {
      // The product name (issue #1040) fills every message from the first render on; index.html says "Ludy" until then.
      document.title = brandName();
    },
    discardHostedLogin,
    renderServerUnreachable: () => {
      root.render(
        <IconDefaults>
          <I18nProvider>
            <ServerUnreachable />
          </I18nProvider>
        </IconDefaults>,
      );
    },
    bootWorkspaceAuthSession,
    importRouter: () => import('./router.tsx'),
    navigateToLogin: (router) => {
      if (isPostLogoutRedirectPending()) return;
      void router.navigate({ to: '/login' });
    },
    renderRouter: (router) => {
      root.render(
        <StrictMode>
          <IconDefaults>
            <I18nProvider>
              <QueryClientProvider client={queryClient}>
                <RouterProvider router={router} />
              </QueryClientProvider>
            </I18nProvider>
          </IconDefaults>
        </StrictMode>,
      );
      // Warm the heavy kernelErrors catalog on idle after first render (outside initial boot budget) so coded API
      // errors in toasts and form state have localized messages immediately (#12172).
      const warmKernelErrors = () => {
        void ensureLocaleChunksLoaded(['kernel-errors']).catch(() => {});
      };
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(warmKernelErrors, { timeout: 2_000 });
      } else {
        setTimeout(warmKernelErrors, 150);
      }
    },
    renderBootFailed: () => {
      if (!isLocaleLoaded()) {
        root.render(
          <IconDefaults>
            <main className="flex min-h-full items-center justify-center bg-background px-4">
              <div className="max-w-md text-center">
                <h1 className="text-lg font-semibold text-foreground">Unable to load application</h1>
                <div className="mt-6 flex justify-center">
                  <button
                    type="button"
                    className="inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    onClick={() => window.location.reload()}
                  >
                    Reload
                  </button>
                </div>
              </div>
            </main>
          </IconDefaults>,
        );
        return;
      }
      root.render(
        <IconDefaults>
          <I18nProvider>
            <BootFailed />
          </I18nProvider>
        </IconDefaults>,
      );
    },
  });
}

void start();
