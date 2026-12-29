// SPDX-License-Identifier: AGPL-3.0-only
// Where a meeting platform's OAuth dialog sends the browser back (/meetings/oauth/:provider/callback, meetings integrations C3, #3175). The code and state are taken out of the address bar at once,
// then the attempt is finished for the org it was started in. The same shape as the calendar's page (calendar-oauth.tsx): the screen that started the attempt remembered its org under the state.
import { useMutation } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { zMeetingPlatformConnectProvider, type MeetingPlatformConnectProvider } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { ErrorText, ScreenTitle, Spinner } from '../components/ui.tsx';
import { clientForOrg, errorMessage, orglessClient, orpc, queryClient } from '../lib/api.ts';
import { needsAdminConsent, takeAdminLink } from '../lib/calendar-oauth.ts';
import { MEETINGS_TEAMS_GUIDE } from '../lib/meeting-platform.ts';
import { isValidOAuthState, takeOAuthAttempt } from '../lib/oauth.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const SAFE_ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const BIDI_OR_CONTROL_RE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;
const MAX_ADMIN_CONSENT_LINK_LENGTH = 4096;
const ADMIN_CONSENT_REQUIRED_CODE = 'OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED';

export function parseSafeOrgSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!SAFE_ORG_SLUG_RE.test(raw)) return null;
  return raw;
}

// Scrubs BiDi/control/surrogate characters and validates that an admin-consent link is a clean https: URL without embedded credentials.
export function sanitizeAdminConsentLink(link: string | null | undefined): string | null {
  if (typeof link !== 'string' || link.length === 0 || link.length > MAX_ADMIN_CONSENT_LINK_LENGTH * 2) return null;
  const scrubbed = link.replace(BIDI_OR_CONTROL_RE, '').trim();
  if (scrubbed === '' || scrubbed.length > MAX_ADMIN_CONSENT_LINK_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(scrubbed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname === '' || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  const canonical = parsed.toString();
  return canonical.length <= MAX_ADMIN_CONSENT_LINK_LENGTH ? canonical : null;
}

function safeProp(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

export function isAdminConsentRequiredError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (safeProp(error, 'code') === ADMIN_CONSENT_REQUIRED_CODE) return true;
  const data = safeProp(error, 'data');
  if (safeProp(data, 'code') === ADMIN_CONSENT_REQUIRED_CODE) return true;
  const cause = safeProp(error, 'cause');
  if (safeProp(cause, 'code') === ADMIN_CONSENT_REQUIRED_CODE) return true;
  const causeData = safeProp(cause, 'data');
  return safeProp(causeData, 'code') === ADMIN_CONSENT_REQUIRED_CODE;
}

type FinishCallback = {
  kind: 'finish';
  runKey: string;
  provider: MeetingPlatformConnectProvider;
  slug: string;
  state: string;
  code: string;
  adminLink: string | null;
};

type RecoverCallback = {
  kind: 'recover';
  runKey: string;
  provider: MeetingPlatformConnectProvider;
  state: string;
  code: string;
  adminLink: string | null;
};

type Callback =
  | FinishCallback
  | RecoverCallback
  | { kind: 'cancelled'; runKey: string; slug: string | null; adminConsent: boolean; adminLink: string | null }
  | { kind: 'lost'; runKey: string };

type FinishResult =
  | { runKey: string; kind: 'success'; data: { displayName: string } }
  | { runKey: string; kind: 'error'; error: unknown };

// Read once per active route instance and provider: the address bar is cleaned right after, so a reload never replays the code.
function readCallback(knownProvider: MeetingPlatformConnectProvider | null, provider: string, runKey: string): Callback {
  const params = new URLSearchParams(window.location.search);
  try {
    window.history.replaceState(null, '', window.location.pathname);
  } catch {
    // Restricted history environments (e.g., sandboxed frames) must not abort the OAuth callback.
  }
  // An address with a platform name this app does not connect finishes nothing: the same words as a lost attempt, and nothing is taken out of the browser's storage.
  if (knownProvider === null) return { kind: 'lost', runKey };
  const state = params.get('state') ?? '';
  const slug = parseSafeOrgSlug(state ? takeOAuthAttempt(state) : null);
  // Kept for either way an administrator's consent can turn up: Microsoft's redirect with an error, or its refusal of the code a moment later.
  const adminLink = sanitizeAdminConsentLink(state ? takeAdminLink(state) : null);
  if (params.get('error')) {
    // A refusal a Microsoft tenant's administrator has to lift is told apart from the member's own "no".
    const adminConsent = needsAdminConsent(provider, params);
    return { kind: 'cancelled', runKey, slug, adminConsent, adminLink: adminConsent ? adminLink : null };
  }
  const code = params.get('code');
  if (!code) return { kind: 'lost', runKey };
  if (!slug) {
    return isValidOAuthState(state)
      ? { kind: 'recover', runKey, provider: knownProvider, state, code, adminLink }
      : { kind: 'lost', runKey };
  }
  return { kind: 'finish', runKey, provider: knownProvider, slug, state, code, adminLink };
}

// What to do when the member's Microsoft 365 administrator has not allowed the app: said plainly (Ludy cannot do it), the address to hand over when it is known, and the guide for the administrator.
export function AdminConsent({ link }: { link: string | null }) {
  const t = useTranslations('meetings.platform.oauth');
  const safeLink = sanitizeAdminConsentLink(link);
  return (
    <div className="space-y-2 text-sm text-foreground" data-testid="meeting-platform-admin-consent">
      <p>{t('adminConsent')}</p>
      {safeLink && (
        <>
          <p className="text-xs text-muted-foreground">{t('adminConsentLink')}</p>
          <code className="block break-all rounded bg-muted p-2 text-xs" data-testid="meeting-platform-admin-link">
            {safeLink}
          </code>
        </>
      )}
      <a
        href={MEETINGS_TEAMS_GUIDE}
        target="_blank"
        rel="noopener noreferrer"
        className={`text-xs font-medium text-primary hover:underline ${PHONE_TARGET}`}
        data-testid="meeting-platform-guide"
      >
        {t('guide')}
      </a>
    </div>
  );
}

export function MeetingPlatformOAuthCallbackPage() {
  const { provider: rawProvider } = useParams({ strict: false }) as { provider?: string };
  const provider = typeof rawProvider === 'string' ? rawProvider : '';
  const t = useTranslations('meetings.platform.oauth');
  const instanceId = useId();
  const [trackedProvider, setTrackedProvider] = useState(provider);
  const [transitionEpoch, setTransitionEpoch] = useState(0);
  const [callback, setCallback] = useState<Callback | null>(null);
  const [finishResult, setFinishResult] = useState<FinishResult | null>(null);

  if (trackedProvider !== provider) {
    setTrackedProvider(provider);
    setTransitionEpoch((n) => n + 1);
    setCallback(null);
    setFinishResult(null);
  }

  // Key one-shot read/start guards to this route instance, transition epoch, and active provider so StrictMode double-invokes stay idempotent while SPA provider transitions start cleanly.
  const routeKey = `${instanceId}\0${transitionEpoch}\0${provider}`;

  // The platforms with a connect dialog are a fixed list in the contract; an address with any other name finishes nothing.
  const parsedProvider = zMeetingPlatformConnectProvider.safeParse(provider);
  const knownProvider = parsedProvider.success ? parsedProvider.data : null;

  const mountedRef = useRef(true);
  const activeRunKeyRef = useRef(routeKey);
  activeRunKeyRef.current = routeKey;
  const readRef = useRef<{ key: string; callback: Callback } | null>(null);
  const startedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Read in an effect, not during render: reading takes the entry out of sessionStorage and cleans the address bar.
  useEffect(() => {
    if (readRef.current?.key !== routeKey) {
      readRef.current = {
        key: routeKey,
        callback: readCallback(knownProvider, provider, routeKey),
      };
    }
    setCallback(readRef.current.callback);
  }, [knownProvider, provider, routeKey]);

  const finish = useMutation({
    mutationFn: (c: FinishCallback) => {
      const safeSlug = parseSafeOrgSlug(c.slug);
      if (!safeSlug) throw new Error('invalid org slug');
      return clientForOrg(safeSlug).meetingPlatform.connectFinish({
        provider: c.provider,
        state: c.state,
        code: c.code,
      });
    },
    onSuccess: (data, vars) => {
      if (!mountedRef.current || activeRunKeyRef.current !== vars.runKey) return;
      setFinishResult({ runKey: vars.runKey, kind: 'success', data });
      void queryClient.invalidateQueries({ queryKey: orpc.meetingPlatform.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.calendar.key() });
    },
    onError: (error, vars) => {
      if (!mountedRef.current || activeRunKeyRef.current !== vars.runKey) return;
      setFinishResult({ runKey: vars.runKey, kind: 'error', error });
    },
  });

  const mutateFinishRef = useRef(finish.mutate);
  mutateFinishRef.current = finish.mutate;

  const recover = useMutation({
    mutationFn: (c: RecoverCallback) =>
      orglessClient.channels.oauthResolveAttempt({
        provider: c.provider,
        state: c.state,
      }),
    onSuccess: (res, vars) => {
      if (!mountedRef.current || activeRunKeyRef.current !== vars.runKey) return;
      const safeSlug = parseSafeOrgSlug(res.orgSlug);
      if (!safeSlug) {
        setCallback({ kind: 'lost', runKey: vars.runKey });
        return;
      }
      const next: FinishCallback = {
        kind: 'finish',
        runKey: vars.runKey,
        provider: vars.provider,
        slug: safeSlug,
        state: vars.state,
        code: vars.code,
        adminLink: vars.adminLink,
      };
      setCallback(next);
      mutateFinishRef.current(next);
    },
    onError: (_error, vars) => {
      if (!mountedRef.current || activeRunKeyRef.current !== vars.runKey) return;
      setCallback({ kind: 'lost', runKey: vars.runKey });
    },
  });

  const mutateRecoverRef = useRef(recover.mutate);
  mutateRecoverRef.current = recover.mutate;

  useEffect(() => {
    if (!callback || callback.runKey !== routeKey) return;
    if (callback.kind !== 'finish' && callback.kind !== 'recover') return;
    if (startedKeyRef.current === routeKey) return;
    startedKeyRef.current = routeKey;
    if (callback.kind === 'finish') mutateFinishRef.current(callback);
    else mutateRecoverRef.current(callback);
  }, [callback, routeKey]);

  const activeCallback = callback?.runKey === routeKey ? callback : null;
  const activeResult = finishResult?.runKey === routeKey ? finishResult : null;
  const slug = parseSafeOrgSlug(
    !activeCallback || activeCallback.kind === 'lost' || activeCallback.kind === 'recover' ? null : activeCallback.slug,
  );
  // Waiting for the first read or for the server.
  const busy =
    !activeCallback ||
    activeCallback.kind === 'recover' ||
    (activeCallback.kind === 'finish' && activeResult === null);
  const back = slug ? (
    <Link to="/$slug/settings/security" params={{ slug }} hash="meeting-platforms" className={`text-sm font-medium text-primary hover:underline ${PHONE_TARGET}`}>
      {t('back')}
    </Link>
  ) : (
    <Link to="/" className={`text-sm font-medium text-primary hover:underline ${PHONE_TARGET}`}>
      {t('back')}
    </Link>
  );

  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <Card className="block w-full max-w-md space-y-4 p-6">
        <ScreenTitle name={t('title')} />
        <h1 className="text-lg font-semibold text-foreground">{t('title')}</h1>
        {activeCallback?.kind === 'cancelled' && !activeCallback.adminConsent && <p className="text-sm text-muted-foreground">{t('cancelled')}</p>}
        {activeCallback?.kind === 'cancelled' && activeCallback.adminConsent && <AdminConsent link={activeCallback.adminLink} />}
        {activeCallback?.kind === 'lost' && <ErrorText>{t('lost')}</ErrorText>}
        {busy && (
          <div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="meeting-platform-oauth-loading">
            <Spinner /> {t('finishing')}
          </div>
        )}
        {activeResult?.kind === 'success' && (
          <p role="status" aria-live="polite" className="text-sm text-foreground" data-testid="meeting-platform-oauth-connected">
            {t('connected', { name: activeResult.data.displayName })}
          </p>
        )}
        {activeResult?.kind === 'error' && <ErrorText>{errorMessage(activeResult.error)}</ErrorText>}
        {activeResult?.kind === 'error' && isAdminConsentRequiredError(activeResult.error) && (
          <AdminConsent link={activeCallback?.kind === 'finish' ? activeCallback.adminLink : null} />
        )}
        {!busy && back}
      </Card>
    </main>
  );
}
