// Binds the sign-out helper to the app's API and auth clients. Every "Đăng xuất" control goes through signOut().
import { client, orglessClient, orpc, queryClient } from './api.ts';
import { AUTH_STORAGE_KEY, LEGACY_AUTH_STORAGE_KEY, auth, getConfig } from './auth.ts';
import { isInPersonCeremonyIsolated } from './sign-hash.ts';
import { forgetInvite } from './invite.ts';
import {
  OAUTH_REDIRECT_SETTLE_MS,
  clearOauthLoginAttempt,
  clearOauthMfaAttempt,
  clearOauthSignedOut,
  clearOauthStepUpAttempt,
  isPostLogoutRedirectPending,
  markOauthSignedOut,
  resolvePostLogoutUrl,
  setPostLogoutRedirectPending,
  type OauthSignInConfig,
} from './oauth-login.ts';
import { clearAppRailPins } from './app-rail-pins.ts';
import { clearAllMeetingHubSavedViews } from './meeting-hub-views.ts';
import { clearAllMeetingPlaybooks } from './meeting-playbooks.ts';
import { clearRecentItems } from './palette-recents.ts';
import { wipeQueryCache } from './query-cache-idb.ts';
import { clearShellChromeCache } from './shell-cache.ts';
import { forgetPushDevice } from './push.ts';
import { clearAllCreatedDocxWarnings } from './sign-docx-notices.ts';
import { clearAllSignerContactBooks } from '../features/sign/signer-contact-import.ts';
import { forgetShare } from './social-share.ts';
import { stopAndSave } from './recording-controller.ts';
import { sessionIdFromToken } from './sessions.ts';
import { signOutWithRevoke } from './sign-out.ts';

function currentConfig(): { signIn?: 'form' | 'oauth' | undefined; oauthSignIn?: OauthSignInConfig | null | undefined } {
  try {
    return getConfig();
  } catch {
    return {};
  }
}

type LocalAuthStorage = Pick<Storage, 'getItem' | 'removeItem'>;

// Ensures local auth tokens are removed even if auth().signOut({ scope: 'local' }) resolved with { error } before
// _removeSession() (for example when the access token expired and the provider was unreachable). Returns true only when
// neither AUTH_STORAGE_KEY nor LEGACY_AUTH_STORAGE_KEY remains stored.
function ensureLocalAuthStorageCleared(storage?: LocalAuthStorage | null, isIsolated?: () => boolean): boolean {
  // Isolated in-person ceremony tabs (/-/sign?in_person=1, #4278/#4394) must never read or mutate shared workspace tokens.
  if ((isIsolated ?? isInPersonCeremonyIsolated)()) return true;
  let target: LocalAuthStorage | null;
  if (storage !== undefined) {
    target = storage;
  } else {
    try {
      target = typeof window === 'undefined' ? null : (window.localStorage ?? null);
    } catch {
      return false;
    }
  }
  if (!target) return true;
  try {
    if (target.getItem(AUTH_STORAGE_KEY) !== null) target.removeItem(AUTH_STORAGE_KEY);
    if (target.getItem(LEGACY_AUTH_STORAGE_KEY) !== null) target.removeItem(LEGACY_AUTH_STORAGE_KEY);
    return target.getItem(AUTH_STORAGE_KEY) === null && target.getItem(LEGACY_AUTH_STORAGE_KEY) === null;
  } catch {
    return false;
  }
}

// Revokes this session in Ludy, then signs this device out of Supabase Auth locally (never calling an IdP global
// logout/SLO endpoint, #12672). When AUTH_SIGN_IN=oauth has AUTH_POST_LOGOUT_URL configured and keepInvite is not set,
// clears the signed-out hold and navigates cleanly to postLogoutUrl so the user is not stranded on /login; otherwise
// sets the signed-out hold and lets main.tsx send the tab to /login.
// A pending invite token is dropped too, so a shared browser does not keep it for the next person (#134); only the
// invite page's "use another email" keeps it (keepInvite), to come back to the invite after signing in again. So is
// a page shared into a draft and not yet opened (#1235), and this browser's push subscription (#1238).
export const POST_LOGOUT_NAV_FALLBACK_MS = OAUTH_REDIRECT_SETTLE_MS;

export async function signOut(
  options: {
    keepInvite?: boolean;
    assign?: (url: string) => void;
    storage?: LocalAuthStorage | null;
    isIsolated?: () => boolean;
    fallbackMs?: number;
  } = {},
): Promise<void> {
  // A recording in the app is stopped and saved first, like its Stop button (#3197): the microphone never runs on past the sign-out,
  // and the upload still has the session it needs. If the upload fails the copy stays on the device and is offered again.
  await stopAndSave({ quiet: true });
  if (!options.keepInvite) forgetInvite();
  const isolated = (options.isIsolated ?? isInPersonCeremonyIsolated)();
  // Isolated in-person ceremony tabs (/-/sign?in_person=1, #4278/#4394) stay isolated and never redirect externally.
  const postLogoutUrl = isolated ? null : resolvePostLogoutUrl(currentConfig(), options);
  if (postLogoutUrl) {
    // Prevent the SIGNED_OUT auth listener from navigating to /login before the post-logout redirect runs (#12672).
    setPostLogoutRedirectPending(true);
    clearOauthSignedOut();
  } else {
    setPostLogoutRedirectPending(false);
    markOauthSignedOut();
  }
  clearOauthLoginAttempt();
  clearOauthMfaAttempt();
  // The step-up round trip of this tab (#7255) belongs to the session that started it, never to the next person's.
  clearOauthStepUpAttempt();
  forgetShare();
  clearRecentItems();
  clearAppRailPins();
  clearAllMeetingHubSavedViews();
  clearAllMeetingPlaybooks();
  clearShellChromeCache(undefined, { skipQueryCacheWipe: true });
  if (!isolated) {
    void wipeQueryCache({ reason: 'logout', queryClient });
  }
  clearAllCreatedDocxWarnings();
  clearAllSignerContactBooks();
  await forgetPushDevice((endpoint) => client.notifications.push.unsubscribe({ endpoint }));
  try {
    await signOutWithRevoke({
      // The kernel's user id (me.get), not Supabase Auth's: a revoke names the Ludy user (issue #184).
      currentSession: async () => {
        const { data } = await auth().getSession();
        const sessionId = sessionIdFromToken(data.session?.access_token);
        if (!data.session || !sessionId) return null;
        // Fresh, never cached: another tab may have signed in as someone else in the last few seconds (#196).
        const me = await queryClient.fetchQuery({ ...orpc.me.get.queryOptions(), staleTime: 0 });
        return { userId: me.userId, sessionId };
      },
      // Without the org header on every page: an org that refused this session cannot swallow its revoke (#247).
      revoke: (input, signal) => orglessClient.sessions.revoke(input, { signal }),
      // Local logout only (#12672): never call an IdP global logout/SLO endpoint.
      signOut: () => auth().signOut({ scope: 'local' }),
    });
  } catch (error) {
    if (postLogoutUrl) {
      setPostLogoutRedirectPending(false);
      markOauthSignedOut();
    }
    throw error;
  }
  const storageCleared = ensureLocalAuthStorageCleared(options.storage, () => isolated);
  // Final wipe after signOutWithRevoke's fresh me.get fetch so nothing re-persists before unload (#13280).
  if (!isolated) {
    await wipeQueryCache({ reason: 'logout', queryClient, broadcast: false });
  }
  if (postLogoutUrl) {
    if (!storageCleared) {
      setPostLogoutRedirectPending(false);
      markOauthSignedOut();
      return;
    }
    queryClient.clear();
    const navigate = options.assign ?? ((url: string) => window.location.replace(url));
    const releasePendingGuard = () => {
      setPostLogoutRedirectPending(false);
      markOauthSignedOut();
    };
    try {
      navigate(postLogoutUrl);
    } catch {
      releasePendingGuard();
      return;
    }
    // If navigation did not unload within OAUTH_REDIRECT_SETTLE_MS (for example the user chose "Stay" on a
    // beforeunload prompt), release the guard without leaving the page hidden or issuing a competing redirect.
    const fallbackMs = options.fallbackMs ?? POST_LOGOUT_NAV_FALLBACK_MS;
    if (fallbackMs > 0) {
      setTimeout(() => {
        if (isPostLogoutRedirectPending()) releasePendingGuard();
      }, fallbackMs);
    }
  }
}
