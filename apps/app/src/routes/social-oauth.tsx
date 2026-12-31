// Where a provider's OAuth dialog or GitHub App setup sends the browser back (/channels/oauth/:provider/callback).
// The code and state are taken out of the address bar at once, then the attempt is finished for the org it was started in. This page
// only shows that it is working: the result opens in a dialog over the org's Channels or Ads screen (#12694,
// components/social-oauth-result.tsx), or on the project for GitHub. An attempt whose org is not known stays here.
import { useMutation } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { OAUTH_AD_PROVIDERS, OAUTH_CHANNEL_PROVIDERS } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { OAuthCallbackErrorCard } from '../components/social-oauth-error-card.tsx';
import { ErrorText, Logo, ScreenTitle, Spinner } from '../components/ui.tsx';
import { adProviderName, isAdOAuthProvider, isAdWriteOAuthProvider } from '../lib/ads.ts';
import { client, errorMessage, orglessClient, queryClient, setCurrentOrg } from '../lib/api.ts';
import {
  classifyOAuthCallbackError,
  isOAuthUserCancellation,
  isValidOAuthState,
  putOAuthHandoff,
  takeGithubOAuthAttempt,
  takeOAuthAttemptDetails,
  type GithubOAuthAttempt,
  type OAuthAttemptOrigin,
  type OAuthCallbackError,
  type OAuthOutcome,
} from '../lib/oauth.ts';
import { providerName } from '../lib/social.ts';
import { toast } from '../lib/toast.ts';

type OAuthProvider = (typeof OAUTH_CHANNEL_PROVIDERS)[number] | (typeof OAUTH_AD_PROVIDERS)[number];
type GithubPendingCallback = GithubOAuthAttempt & { installationId?: string };
type Callback =
  | { kind: 'finish'; slug: string; state: string; code: string; origin?: OAuthAttemptOrigin; github?: GithubPendingCallback }
  | { kind: 'recover'; state: string; code: string }
  | { kind: 'cancelled'; slug: string | null; origin?: OAuthAttemptOrigin; projectId?: string; orgAccount?: boolean }
  | { kind: 'oauth_error'; slug: string | null; origin?: OAuthAttemptOrigin; projectId?: string; orgAccount?: boolean; callbackError: OAuthCallbackError }
  | { kind: 'lost' };
type FinishCallback = Extract<Callback, { kind: 'finish' }>;
type RecoverCallback = Extract<Callback, { kind: 'recover' }>;

type FinishResult = { kind: 'github'; displayName: string; projectId: string | null } | { kind: 'outcome'; outcome: OAuthOutcome };

// Read once per page load: the address bar is cleaned right after, so a reload never replays the code.
export function readCallback(provider: string): Callback {
  const params = new URLSearchParams(window.location.search);
  window.history.replaceState(null, '', window.location.pathname);
  const state = params.get('state') ?? '';
  const code =
    provider === 'tiktok_ads' || provider === 'tiktokwrite_ads'
      ? (params.get('auth_code') || params.get('code') || params.get('connection_id'))
      : (params.get('code') || params.get('auth_code') || params.get('connection_id'));
  const callbackError = classifyOAuthCallbackError(params);

  if (provider === 'github_app') {
    const github = state ? takeGithubOAuthAttempt(state) : null;
    if (params.get('setup_action') === 'request') {
      return { kind: 'cancelled', slug: github?.slug ?? null, ...(github?.projectId ? { projectId: github.projectId } : {}), ...(github && github.projectId === null ? { orgAccount: true } : {}) };
    }
    if (callbackError) {
      if (isOAuthUserCancellation(params, callbackError)) {
        return { kind: 'cancelled', slug: github?.slug ?? null, ...(github?.projectId ? { projectId: github.projectId } : {}), ...(github && github.projectId === null ? { orgAccount: true } : {}) };
      }
      return { kind: 'oauth_error', slug: github?.slug ?? null, ...(github?.projectId ? { projectId: github.projectId } : {}), ...(github && github.projectId === null ? { orgAccount: true } : {}), callbackError };
    }
    if (!github || !code) return { kind: 'lost' };
    const rawInstallationId = params.get('installation_id')?.trim();
    const installationId = rawInstallationId && /^[1-9][0-9]{0,19}$/.test(rawInstallationId) ? rawInstallationId : undefined;
    return {
      kind: 'finish',
      slug: github.slug,
      state,
      code,
      github: { ...github, ...(installationId ? { installationId } : {}) },
    };
  }

  const attempt = state ? takeOAuthAttemptDetails(state) : null;
  const slug = attempt?.slug ?? null;
  const originProp = attempt?.origin ? { origin: attempt.origin } : {};
  if (callbackError) {
    if (isOAuthUserCancellation(params, callbackError)) {
      return { kind: 'cancelled', slug, ...originProp };
    }
    return { kind: 'oauth_error', slug, ...originProp, callbackError };
  }
  if (!code) return { kind: 'lost' };
  if (!slug) {
    // Same-origin cross-tab fallback (#13286): if sessionStorage is empty on the final origin
    // but a well-formed OAuth state arrived, ask the authenticated server to recover the orgSlug.
    return isValidOAuthState(state) ? { kind: 'recover', state, code } : { kind: 'lost' };
  }
  return { kind: 'finish', slug, state, code, ...originProp };
}

export function OAuthCallbackPage() {
  const { provider } = useParams({ strict: false }) as { provider: string };
  const navigate = useNavigate();
  const t = useTranslations('social');
  const ta = useTranslations('ads');
  const tg = useTranslations('projects.github');
  const isGithub = provider === 'github_app';
  // An ad platform (Meta ads, #2218) is connected from the Ads screen and goes back to it; Social keeps its own words. The
  // connection that can run ads (ADR-0043, W0b) has its own words in the same place: it reads no figures, it can change campaigns.
  const ads = !isGithub && isAdOAuthProvider(provider);
  const write = !isGithub && isAdWriteOAuthProvider(provider);
  const name = isGithub ? 'GitHub' : ads ? adProviderName(provider) : providerName(provider);
  const title = isGithub ? tg('oauthTitle') : ads ? ta(write ? 'oauth.writeTitle' : 'oauth.title') : t('oauthTitle');
  // Read in an effect, not during render: reading takes the entry out of sessionStorage and cleans the address bar.
  // The ref keeps the first read when Strict Mode runs the effect twice.
  const read = useRef<Callback | null>(null);
  const [callback, setCallback] = useState<Callback | null>(null);
  useEffect(() => {
    read.current ??= readCallback(provider);
    setCallback(read.current);
  }, [provider]);

  // The result goes to the screen the attempt was started from. The callback address is replaced, so Back never returns to it.
  const handOver = useCallback(
    (slug: string, origin: OAuthAttemptOrigin | undefined, outcome: OAuthOutcome) => {
      putOAuthHandoff({ slug, surface: ads ? 'ads' : 'channels', provider, origin, outcome });
      if (ads) void navigate({ to: '/$slug/ads', params: { slug }, replace: true });
      else void navigate({ to: '/$slug/social/channels', params: { slug }, replace: true });
    },
    [ads, navigate, provider],
  );

  const started = useRef(false);
  const finish = useMutation({
    mutationFn: async (c: FinishCallback): Promise<FinishResult> => {
      setCurrentOrg(c.slug);
      if (isGithub && c.github && c.github.projectId === null) {
        const res = await client.projects.github.accountConnectApp({
          state: c.state,
          code: c.code,
          ...(c.github.installationId ? { installationId: c.github.installationId } : {}),
          idempotencyKey: crypto.randomUUID(),
        });
        return { kind: 'github', displayName: res.displayName, projectId: null };
      }
      if (isGithub && c.github?.projectId) {
        const res = await client.projects.github.connectApp({
          projectId: c.github.projectId,
          state: c.state,
          code: c.code,
          ...(c.github.installationId ? { installationId: c.github.installationId } : {}),
          ...(c.github.taskKeyPrefix ? { taskKeyPrefix: c.github.taskKeyPrefix, backfillTaskNumbers: c.github.backfillTaskNumbers } : {}),
          idempotencyKey: crypto.randomUUID(),
        });
        return {
          kind: 'github',
          displayName: res.binding.connectionDisplayName,
          projectId: res.binding.projectId,
        };
      }
      // The oauth providers are a fixed list in the contract; the server refuses any other.
      const res = await client.channels.oauthFinish({ provider: provider as OAuthProvider, state: c.state, code: c.code });
      if (res.status === 'select') {
        return { kind: 'outcome', outcome: { kind: 'select', selectionId: res.selectionId, candidates: res.candidates, failed: res.failed, skipped: res.skipped } };
      }
      return { kind: 'outcome', outcome: { kind: 'connected', connections: res.connections, failed: res.failed, skipped: res.skipped } };
    },
    onSuccess: (result, c) => {
      if (result.kind === 'github') {
        void queryClient.invalidateQueries();
        if (result.projectId === null) {
          toast(tg('oauthAccountConnected', { name: result.displayName }));
          void navigate({ to: '/$slug/settings/integrations', params: { slug: c.slug }, replace: true });
          return;
        }
        toast(tg('oauthConnected', { name: result.displayName }));
        void navigate({ to: '/$slug/projects/$id', params: { slug: c.slug, id: result.projectId }, replace: true });
        return;
      }
      if (result.outcome.kind === 'connected') void queryClient.invalidateQueries();
      handOver(c.slug, c.origin, result.outcome);
    },
    onError: (error, c) => {
      if (!isGithub) handOver(c.slug, c.origin, { kind: 'error', error });
    },
  });
  const recover = useMutation({
    mutationFn: async (c: RecoverCallback): Promise<string | null> => {
      const res = await orglessClient.channels.oauthResolveAttempt({
        provider: provider as OAuthProvider,
        state: c.state,
      });
      return res.orgSlug;
    },
    onSuccess: (orgSlug, c) => {
      if (!orgSlug) {
        setCallback({ kind: 'lost' });
        return;
      }
      const next: FinishCallback = { kind: 'finish', slug: orgSlug, state: c.state, code: c.code };
      setCallback(next);
      finish.mutate(next);
    },
    onError: () => {
      setCallback({ kind: 'lost' });
    },
  });
  useEffect(() => {
    if (!callback || started.current) return;
    if (callback.kind === 'finish') {
      started.current = true;
      finish.mutate(callback);
    } else if (callback.kind === 'recover') {
      started.current = true;
      recover.mutate(callback);
    } else if (callback.kind === 'cancelled' && callback.slug !== null && !isGithub) {
      started.current = true;
      handOver(callback.slug, callback.origin, { kind: 'cancelled' });
    } else if (callback.kind === 'oauth_error' && callback.slug !== null && !isGithub) {
      started.current = true;
      handOver(callback.slug, callback.origin, { kind: 'oauth_error', callbackError: callback.callbackError });
    }
  }, [callback, finish, handOver, isGithub, recover]);

  const slug = !callback || callback.kind === 'lost' || callback.kind === 'recover' ? null : callback.slug;
  const projectId =
    callback?.kind === 'finish'
      ? callback.github?.projectId
      : callback?.kind === 'cancelled' || callback?.kind === 'oauth_error'
        ? callback.projectId
        : undefined;
  const orgAccount =
    callback?.kind === 'finish'
      ? callback.github?.projectId === null
      : (callback?.kind === 'cancelled' || callback?.kind === 'oauth_error') && callback.orgAccount === true;
  // What stays on this page: an attempt this browser does not know, a cancelled or failed callback without its org, and GitHub's refusals.
  const lost = callback?.kind === 'lost';
  const cancelled = callback?.kind === 'cancelled' && (isGithub || callback.slug === null);
  const inlineCallbackError = callback?.kind === 'oauth_error' && (isGithub || callback.slug === null) ? callback.callbackError : null;
  const githubError = isGithub ? finish.error : null;
  const githubTaken = (githubError as { code?: unknown } | null)?.code === 'CHANNEL_ACCOUNT_TAKEN';
  const backLinkClass = 'inline-flex min-h-11 items-center rounded-md text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
  const back =
    isGithub && slug && projectId ? (
      <Link to="/$slug/projects/$id" params={{ slug, id: projectId }} className={backLinkClass}>
        {tg('backToProject')}
      </Link>
    ) : isGithub && slug && orgAccount ? (
      <Link to="/$slug/settings/integrations" params={{ slug }} className={backLinkClass}>
        {tg('backToIntegrations')}
      </Link>
    ) : isGithub && slug ? (
      <Link to="/$slug/projects" params={{ slug }} className={backLinkClass}>
        {tg('backToProject')}
      </Link>
    ) : (
      <Link to="/" className={backLinkClass}>
        {isGithub ? tg('backToProject') : ads ? ta('oauth.backToAds') : t('backToChannels')}
      </Link>
    );

  return (
    <main className="flex min-h-dvh w-full items-center justify-center bg-background px-4 py-6">
      <Card className="mx-auto block w-full max-w-md space-y-4 p-6" data-testid="oauth-callback-card">
        <ScreenTitle name={`${title}: ${name}`} />
        <Logo />
        <h1 className="text-lg font-semibold text-foreground">
          {title}: {name}
        </h1>
        {lost || cancelled || inlineCallbackError || githubError ? (
          <>
            {cancelled && <p className="text-sm text-muted-foreground">{isGithub ? tg('oauthCancelled') : t('oauthCancelled')}</p>}
            {inlineCallbackError && <OAuthCallbackErrorCard provider={provider} error={inlineCallbackError} />}
            {lost && <ErrorText>{isGithub ? tg('oauthLost') : ads ? ta('oauth.lost') : t('oauthLost')}</ErrorText>}
            {githubError && <ErrorText>{githubTaken ? tg('installationTakenError') : errorMessage(githubError)}</ErrorText>}
            {back}
          </>
        ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="oauth-callback-loading">
            <Spinner /> {isGithub ? tg('oauthFinishing') : t('oauthFinishing')}
          </div>
        )}
      </Card>
    </main>
  );
}
