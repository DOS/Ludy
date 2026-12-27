// SPDX-License-Identifier: AGPL-3.0-only
// Boot and session-guard helpers ensuring /-/sign ceremony tabs never eagerly instantiate
// a workspace AuthClient before publicSignApi.view(token) determines in-person status.
import { queryClient } from './api.ts';
import { AUTH_STORAGE_KEY, accessToken, auth, getConfig, settleCallback } from './auth.ts';
import { clearAppRailPins } from './app-rail-pins.ts';
import { clearRecentItems } from './palette-recents.ts';
import { clearCustomerPortalLinks } from './customer-portal-session.ts';
import { clearAllMeetingHubSavedViews } from './meeting-hub-views.ts';
import { clearAllMeetingPlaybooks } from './meeting-playbooks.ts';
import { reconcileQueryCacheSession, wipeQueryCache } from './query-cache-idb.ts';
import { clearShellChromeCache } from './shell-cache.ts';
import { forgetPushDevice } from './push.ts';
import { stopAndSave } from './recording-controller.ts';
import { clearAllCreatedDocxWarnings } from './sign-docx-notices.ts';
import { clearAllSignerContactBooks } from '../features/sign/signer-contact-import.ts';
import { isInPersonCeremonyIsolated, isSignCeremonyPathname } from './sign-hash.ts';
import { forgetShare } from './social-share.ts';

let signedOutListenerAttached = false;
let storageSignedOutListenerAttached = false;
let signedOutNavigate: (() => unknown) | null = null;
const ceremonySignedOutListeners = new Set<() => void>();

export function subscribeCeremonySignedOut(cb: () => void): () => void {
  ceremonySignedOutListeners.add(cb);
  return () => {
    ceremonySignedOutListeners.delete(cb);
  };
}

function notifyCeremonySignedOut(): void {
  for (const cb of ceremonySignedOutListeners) {
    try {
      cb();
    } catch {
      // Ignore individual subscriber cleanup errors during sign-out teardown.
    }
  }
}

let sessionSwitchReloading = false;

/**
 * Clears all per-user local browser storage and active local recordings without touching server sessions,
 * shared by both explicit sign-out and silent cross-tab account switch teardown (#13315).
 */
export function clearLocalUserSessionState(): void {
  forgetShare();
  clearCustomerPortalLinks();
  clearRecentItems();
  clearAppRailPins();
  clearAllMeetingHubSavedViews();
  clearAllMeetingPlaybooks();
  clearShellChromeCache();
  clearAllCreatedDocxWarnings();
  clearAllSignerContactBooks();
  // The session is gone or switched: stop any active local recording so uploads cannot go out under the wrong account (#3197).
  void stopAndSave({ quiet: true });
}

/**
 * Handles a silent cross-tab account switch (e.g. Account B signed in on another tab without SIGNED_OUT):
 * clears all per-user local browser storage and reloads the tab once so mounted React component state
 * (such as CoworkerChatDrawer local state and active SSE streams) is torn down completely (#13315).
 */
export function handleCrossTabSessionSwitch(): void {
  clearLocalUserSessionState();
  if (sessionSwitchReloading) return;
  sessionSwitchReloading = true;
  if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
    window.location.reload();
  }
}

function defaultSignedOutCleanup(): void {
  notifyCeremonySignedOut();
  // Signed out here, in another tab or by expiry: a share waiting in this tab is not the next person's.
  clearLocalUserSessionState();
  // Nor are this browser's push notices (#1238); the session is gone, so only the browser's subscription ends.
  void forgetPushDevice();
  void wipeQueryCache({ reason: 'logout', queryClient });
}

export function ensureCeremonyStorageSignedOutListener(
  deps: {
    isIsolated?: () => boolean;
    onSignedOutCleanup?: () => void;
    addStorageListener?: (cb: (event: StorageEvent) => void) => unknown;
  } = {},
): boolean {
  const isIsolated = deps.isIsolated ?? isInPersonCeremonyIsolated;
  if (isIsolated()) return false;
  if (storageSignedOutListenerAttached) return false;
  const subscribe =
    deps.addStorageListener ??
    (typeof window !== 'undefined' && typeof window.addEventListener === 'function'
      ? (cb: (event: StorageEvent) => void) => window.addEventListener('storage', cb)
      : null);
  if (!subscribe) return false;
  const cleanup = deps.onSignedOutCleanup ?? defaultSignedOutCleanup;
  subscribe((event: StorageEvent) => {
    if (isIsolated()) return;
    if (event.key === null || (event.key === AUTH_STORAGE_KEY && event.newValue === null)) {
      if (deps.onSignedOutCleanup) notifyCeremonySignedOut();
      cleanup();
    }
  });
  storageSignedOutListenerAttached = true;
  return true;
}

export function ensureSignedOutListener(
  deps: {
    navigateToLogin?: () => unknown;
    subscribeAuthState?: (cb: (event: string) => void) => unknown;
    isIsolated?: () => boolean;
    onSignedOutCleanup?: () => void;
  } = {},
): boolean {
  const isIsolated = deps.isIsolated ?? isInPersonCeremonyIsolated;
  if (isIsolated()) return false;
  if (deps.navigateToLogin) {
    signedOutNavigate = deps.navigateToLogin;
  }
  if (signedOutListenerAttached) return false;
  if (!deps.subscribeAuthState && !getConfig().authUrl) return false;

  const subscribe = deps.subscribeAuthState ?? ((cb) => auth().onAuthStateChange(cb));
  const cleanup = deps.onSignedOutCleanup ?? defaultSignedOutCleanup;

  subscribe((event: string) => {
    if (event === 'SIGNED_OUT' && !isIsolated()) {
      cleanup();
      if (signedOutNavigate) {
        void signedOutNavigate();
      }
      return;
    }
    // Cross-tab account switch (e.g. SIGNED_IN / TOKEN_REFRESHED for Account B without SIGNED_OUT):
    // immediately cancel and clear Account A's in-memory queries, local user stores, and mounted UI state (#13315).
    if (!isIsolated() && reconcileQueryCacheSession({ queryClient })) {
      handleCrossTabSessionSwitch();
    }
  });
  signedOutListenerAttached = true;
  return true;
}

export async function bootWorkspaceAuthSession(
  deps: {
    pathname?: string;
    runSettleCallback?: () => Promise<void>;
    prepareNavigation?: () => Promise<(() => unknown) | void>;
    attachListener?: (navigateToLogin?: () => unknown) => unknown;
    attachCeremonyStorageListener?: () => unknown;
  } = {},
): Promise<boolean> {
  const pathname = deps.pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  if (isSignCeremonyPathname(pathname)) {
    (deps.attachCeremonyStorageListener ?? ensureCeremonyStorageSignedOutListener)();
    return false;
  }
  await (deps.runSettleCallback ?? settleCallback)();
  const navigateToLogin = deps.prepareNavigation ? await deps.prepareNavigation() : undefined;
  const attach = deps.attachListener ?? ((nav) => ensureSignedOutListener(nav ? { navigateToLogin: nav } : {}));
  attach(navigateToLogin ?? undefined);
  return true;
}

export async function enforceSessionGuard(
  deps: {
    isIsolated?: () => boolean;
    getAccessToken?: () => Promise<string | null>;
    onAuthenticated?: () => unknown;
    onRedirectToLogin: () => never;
  },
): Promise<void> {
  const isIsolated = deps.isIsolated ?? isInPersonCeremonyIsolated;
  const getToken = deps.getAccessToken ?? accessToken;

  if (isIsolated() || !(await getToken()) || isIsolated()) {
    deps.onRedirectToLogin();
  }
  (deps.onAuthenticated ?? ensureSignedOutListener)();
}
