// Binds the sign-out helper to the app's API and auth clients. Every "Đăng xuất" control goes through signOut().
import { client, orglessClient, orpc, queryClient } from './api.ts';
import { auth } from './auth.ts';
import { forgetInvite } from './invite.ts';
import { clearOauthLoginAttempt, clearOauthMfaAttempt, clearOauthStepUpAttempt, markOauthSignedOut } from './oauth-login.ts';
import { clearAppRailPins } from './app-rail-pins.ts';
import { clearAllMeetingHubSavedViews } from './meeting-hub-views.ts';
import { clearAllMeetingPlaybooks } from './meeting-playbooks.ts';
import { clearRecentItems } from './palette-recents.ts';
import { clearShellChromeCache } from './shell-cache.ts';
import { forgetPushDevice } from './push.ts';
import { clearAllCreatedDocxWarnings } from './sign-docx-notices.ts';
import { forgetShare } from './social-share.ts';
import { stopAndSave } from './recording-controller.ts';
import { sessionIdFromToken } from './sessions.ts';
import { signOutWithRevoke } from './sign-out.ts';

// Revokes this session in Ludy, then signs this device out of Supabase Auth (auth-js tells the other tabs, and
// main.tsx sends every tab to /login). Scope is local: signing out everywhere is the sessions screen's job.
// A pending invite token is dropped too, so a shared browser does not keep it for the next person (#134); only the
// invite page's "use another email" keeps it (keepInvite), to come back to the invite after signing in again. So is
// a page shared into a draft and not yet opened (#1235), and this browser's push subscription (#1238).
export async function signOut(options: { keepInvite?: boolean } = {}): Promise<void> {
  // A recording in the app is stopped and saved first, like its Stop button (#3197): the microphone never runs on past the sign-out,
  // and the upload still has the session it needs. If the upload fails the copy stays on the device and is offered again.
  await stopAndSave({ quiet: true });
  if (!options.keepInvite) forgetInvite();
  markOauthSignedOut();
  clearOauthLoginAttempt();
  clearOauthMfaAttempt();
  // The step-up round trip of this tab (#7255) belongs to the session that started it, never to the next person's.
  clearOauthStepUpAttempt();
  forgetShare();
  clearRecentItems();
  clearAppRailPins();
  clearAllMeetingHubSavedViews();
  clearAllMeetingPlaybooks();
  clearShellChromeCache();
  clearAllCreatedDocxWarnings();
  await forgetPushDevice((endpoint) => client.notifications.push.unsubscribe({ endpoint }));
  return signOutWithRevoke({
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
    signOut: () => auth().signOut({ scope: 'local' }),
  });
}
