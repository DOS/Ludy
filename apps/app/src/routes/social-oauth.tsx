// Where a provider's OAuth dialog or GitHub App setup sends the browser back (/channels/oauth/:provider/callback).
// The code and state are taken out of the address bar at once, then the attempt is finished for the org it was started in.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  OAUTH_MAX_ACCOUNTS_PER_GRANT,
  isOAuthMultiAccountProvider,
  type OAUTH_AD_PROVIDERS,
  type OAUTH_CHANNEL_PROVIDERS,
  type OAuthMultiAccountProvider,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { SocialOAuthPicker, type OAuthPickerCandidate } from '../components/social-oauth-picker.tsx';
import { ErrorText, ScreenTitle, Spinner } from '../components/ui.tsx';
import { adProviderName, adReadOAuthProviders, isAdOAuthProvider, isAdWriteOAuthProvider } from '../lib/ads.ts';
import { useAdOAuthStart } from '../lib/ads-oauth.ts';
import { client, errorMessage, queryClient, setCurrentOrg } from '../lib/api.ts';
import { getConfig, type PublicConfig } from '../lib/auth.ts';
import { kernelErrorMessage } from '../lib/kernel-errors.ts';
import { effectiveModules } from '../lib/modules.ts';
import {
  takeGithubOAuthAttempt,
  takeOAuthAttemptDetails,
  type GithubOAuthAttempt,
  type OAuthAttemptOrigin,
} from '../lib/oauth.ts';
import { providerName } from '../lib/social.ts';

type OAuthProvider = (typeof OAUTH_CHANNEL_PROVIDERS)[number] | (typeof OAUTH_AD_PROVIDERS)[number];
type GithubPendingCallback = GithubOAuthAttempt & { installationId?: string };
type Callback =
  | { kind: 'finish'; slug: string; state: string; code: string; origin?: OAuthAttemptOrigin; github?: GithubPendingCallback }
  | { kind: 'cancelled'; slug: string | null; origin?: OAuthAttemptOrigin; projectId?: string }
  | { kind: 'lost' };

const GUIDED_META_ADS_OPTIONS = { origin: 'facebook_page' } as const;

type FinishResult =
  | { kind: 'channels'; connections: { displayName: string }[]; failed?: { displayName: string; code: string }[]; skipped?: number }
  | { kind: 'select'; selectionId: string; expiresAt: string; candidates: OAuthPickerCandidate[]; failed?: { displayName: string; code: string }[]; skipped: number }
  | { kind: 'github'; displayName: string; projectId: string };

function safeConfig(): PublicConfig | null {
  try {
    return getConfig();
  } catch {
    return null;
  }
}

// Read once per page load: the address bar is cleaned right after, so a reload never replays the code.
export function readCallback(provider: string): Callback {
  const params = new URLSearchParams(window.location.search);
  window.history.replaceState(null, '', window.location.pathname);
  const state = params.get('state') ?? '';
  const code =
    provider === 'tiktok_ads' || provider === 'tiktokwrite_ads'
      ? (params.get('auth_code') || params.get('code') || params.get('connection_id'))
      : (params.get('code') || params.get('auth_code') || params.get('connection_id'));

  if (provider === 'github_app') {
    const github = state ? takeGithubOAuthAttempt(state) : null;
    if (params.get('error') || params.get('setup_action') === 'request') {
      return { kind: 'cancelled', slug: github?.slug ?? null, ...(github ? { projectId: github.projectId } : {}) };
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
  if (params.get('error')) return { kind: 'cancelled', slug, ...originProp };
  if (!slug || !code) return { kind: 'lost' };
  return { kind: 'finish', slug, state, code, ...originProp };
}

export function OAuthCallbackPage() {
  const { provider } = useParams({ strict: false }) as { provider: string };
  const t = useTranslations('social');
  const ta = useTranslations('ads');
  const tg = useTranslations('projects.github');
  const root = useTranslations();
  const isGithub = provider === 'github_app';
  // An ad platform (Meta ads, #2218) is connected from the Ads screen and goes back to it; Social keeps its own words. The
  // connection that can run ads (ADR-0043, W0b) has its own words in the same place: it reads no figures, it can change campaigns.
  const ads = !isGithub && isAdOAuthProvider(provider);
  const write = !isGithub && isAdWriteOAuthProvider(provider);
  const name = isGithub ? 'GitHub' : ads ? adProviderName(provider) : providerName(provider);
  const title = isGithub ? tg('oauthTitle') : ads ? ta(write ? 'oauth.writeTitle' : 'oauth.title') : t('oauthTitle');
  const connectedText = (list: string) => (ads ? ta(write ? 'oauth.writeConnected' : 'oauth.connected', { list }) : t('oauthConnected', { list }));
  const failedText = (list: string) => (ads ? ta(write ? 'oauth.writeFailed' : 'oauth.failed', { list }) : t('oauthFailed', { list }));
  // Read in an effect, not during render: reading takes the entry out of sessionStorage and cleans the address bar.
  // The ref keeps the first read when Strict Mode runs the effect twice.
  const read = useRef<Callback | null>(null);
  const [callback, setCallback] = useState<Callback | null>(null);
  const [guidedMetaAdsDismissed, setGuidedMetaAdsDismissed] = useState(false);
  useEffect(() => {
    read.current ??= readCallback(provider);
    setCallback(read.current);
  }, [provider]);
  const started = useRef(false);
  const finish = useMutation({
    mutationFn: async (c: Extract<Callback, { kind: 'finish' }>): Promise<FinishResult> => {
      setCurrentOrg(c.slug);
      if (isGithub && c.github) {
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
        return { kind: 'select', selectionId: res.selectionId, expiresAt: res.expiresAt, candidates: res.candidates, failed: res.failed, skipped: res.skipped };
      }
      return { kind: 'channels', connections: res.connections, failed: res.failed, skipped: res.skipped };
    },
    onSuccess: (result) => {
      if (result.kind !== 'select') void queryClient.invalidateQueries();
    },
  });
  const selectAccounts = useMutation({
    mutationFn: async (input: { selectionId: string; externalAccountIds: string[] }) => {
      if (!isOAuthMultiAccountProvider(provider)) throw new Error('Provider does not support account selection');
      return client.channels.oauthSelect({
        provider: provider as OAuthMultiAccountProvider,
        selectionId: input.selectionId,
        externalAccountIds: input.externalAccountIds,
      });
    },
    onSuccess: () => void queryClient.invalidateQueries(),
  });
  useEffect(() => {
    if (callback?.kind !== 'finish' || started.current) return;
    started.current = true;
    finish.mutate(callback);
  }, [callback, finish]);

  const slug = !callback || callback.kind === 'lost' ? null : callback.slug;
  const attemptOrigin = !callback || callback.kind === 'lost' ? undefined : callback.origin;
  const isGuidedMetaAdsCallback = provider === 'meta_ads' && attemptOrigin === 'facebook_page';
  const projectId =
    finish.data?.kind === 'github'
      ? finish.data.projectId
      : callback?.kind === 'finish'
        ? callback.github?.projectId
        : callback?.kind === 'cancelled'
          ? callback.projectId
          : undefined;
  // Waiting for the first read or for the server.
  const busy = !callback || (callback.kind === 'finish' && (finish.isPending || finish.isIdle));
  const backLinkClass = 'inline-flex min-h-11 items-center rounded-md text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
  const back = slug ? (
    isGithub ? (
      projectId ? (
        <Link to="/$slug/projects/$id" params={{ slug, id: projectId }} className={backLinkClass}>
          {tg('backToProject')}
        </Link>
      ) : (
        <Link to="/$slug/projects" params={{ slug }} className={backLinkClass}>
          {tg('backToProject')}
        </Link>
      )
    ) : ads ? (
      <Link to="/$slug/ads" params={{ slug }} className={backLinkClass}>
        {ta('oauth.backToAds')}
      </Link>
    ) : (
      <Link to="/$slug/social/channels" params={{ slug }} className={backLinkClass}>
        {t('backToChannels')}
      </Link>
    )
  ) : (
    <Link to="/" className={backLinkClass}>
      {isGithub ? tg('backToProject') : ads ? ta('oauth.backToAds') : t('backToChannels')}
    </Link>
  );

  const rawFinishErrorCode = finish.error ? (finish.error as { code?: unknown }).code : null;
  const finishErrorCode = typeof rawFinishErrorCode === 'string' ? rawFinishErrorCode : null;
  const githubTakenError = isGithub && finishErrorCode === 'CHANNEL_ACCOUNT_TAKEN';
  const isGuidedMetaAdsNoAccounts = isGuidedMetaAdsCallback && finishErrorCode === 'CHANNEL_NO_ACCOUNTS';
  const isGuidedMetaAdsCancelled = isGuidedMetaAdsCallback && callback?.kind === 'cancelled';
  const showGuidedMetaAdsSoftState = isGuidedMetaAdsNoAccounts || isGuidedMetaAdsCancelled;

  const pendingSelection = !selectAccounts.data && finish.data?.kind === 'select' ? finish.data : null;
  const channelsResult = selectAccounts.data
    ? { kind: 'channels' as const, ...selectAccounts.data }
    : finish.data?.kind === 'channels'
      ? finish.data
      : null;

  // Guided Meta Ad Account connect step after Facebook Page OAuth (#9890):
  // Only shown when Ads is enabled for the org, Meta Ads read-only OAuth (`meta_ads`) is configured,
  // and the signed-in user is owner or admin. Keeps least-privilege OAuth separation (ADR-0040 / ADR-0043).
  const appConfig = safeConfig();
  const metaAdsOffered =
    appConfig !== null &&
    appConfig.modules.includes('ads') &&
    adReadOAuthProviders(appConfig).includes('meta_ads');
  const canOfferGuidedMetaAds =
    provider === 'facebook_page' &&
    slug !== null &&
    !guidedMetaAdsDismissed &&
    channelsResult !== null &&
    channelsResult.connections.length > 0 &&
    metaAdsOffered;

  const guidedMetaAdsEligibility = useQuery({
    queryKey: ['oauth-guided-meta-ads', slug],
    enabled: canOfferGuidedMetaAds,
    staleTime: 60_000,
    queryFn: async (): Promise<{ eligible: boolean }> => {
      const meFn = (client as { me?: { get?: () => Promise<{ orgs: Array<{ slug: string; role: string }> }> } }).me?.get;
      const appsFn = (client as { org?: { apps?: () => Promise<{ apps: Array<{ id: string; effective: boolean }> }> } }).org?.apps;
      if (typeof meFn !== 'function' || typeof appsFn !== 'function' || !appConfig) {
        return { eligible: false };
      }
      const [me, orgApps] = await Promise.all([meFn(), appsFn()]);
      const role = me.orgs.find((o) => o.slug === slug)?.role;
      const isManager = role === 'owner' || role === 'admin';
      const adsEnabled = effectiveModules(appConfig.modules, orgApps.apps).includes('ads');
      return { eligible: isManager && adsEnabled };
    },
  });

  const metaAdsOAuthStart = useAdOAuthStart(slug ?? '', 'meta_ads', GUIDED_META_ADS_OPTIONS);
  const checkingGuidedMetaAds = canOfferGuidedMetaAds && guidedMetaAdsEligibility.isLoading;
  const showGuidedMetaAds = canOfferGuidedMetaAds && guidedMetaAdsEligibility.data?.eligible === true;

  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4 py-6">
      <Card
        className={cn(
          'block w-full space-y-4 p-6',
          pendingSelection || showGuidedMetaAds || showGuidedMetaAdsSoftState ? 'max-w-lg' : 'max-w-md',
        )}
      >
        <ScreenTitle name={`${title}: ${name}`} />
        {isGuidedMetaAdsCallback && !pendingSelection && (
          <Badge variant="secondary" data-testid="guided-meta-ads-step-badge">
            {t('guidedMetaAdsStepTwo')}
          </Badge>
        )}
        <h1 className="text-lg font-semibold text-foreground">
          {title}: {name}
        </h1>
        {callback?.kind === 'cancelled' && !isGuidedMetaAdsCancelled && (
          <p className="text-sm text-muted-foreground">{isGithub ? tg('oauthCancelled') : t('oauthCancelled')}</p>
        )}
        {callback?.kind === 'lost' && <ErrorText>{isGithub ? tg('oauthLost') : ads ? ta('oauth.lost') : t('oauthLost')}</ErrorText>}
        {busy && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> {isGithub ? tg('oauthFinishing') : t('oauthFinishing')}
          </div>
        )}
        {finish.data?.kind === 'github' && (
          <p className="text-sm text-foreground">{tg('oauthConnected', { name: finish.data.displayName })}</p>
        )}
        {pendingSelection && (
          <>
            {(pendingSelection.failed?.length ?? 0) > 0 && (
              <ErrorText>{failedText((pendingSelection.failed ?? []).map((c) => c.displayName).join(', '))}</ErrorText>
            )}
            <SocialOAuthPicker
              candidates={pendingSelection.candidates}
              skipped={pendingSelection.skipped}
              slug={slug}
              provider={provider}
              pending={selectAccounts.isPending}
              error={selectAccounts.error ? errorMessage(selectAccounts.error) : null}
              stepLabel={isGuidedMetaAdsCallback ? t('guidedMetaAdsStepTwo') : undefined}
              skipLabel={isGuidedMetaAdsCallback ? t('guidedMetaAdsSkip') : undefined}
              cancelTo={isGuidedMetaAdsCallback ? '/$slug/social/channels' : undefined}
              onSubmit={(externalAccountIds) => selectAccounts.mutate({ selectionId: pendingSelection.selectionId, externalAccountIds })}
            />
          </>
        )}
        {channelsResult && (
          <>
            <p className="text-sm text-foreground">{connectedText(channelsResult.connections.map((c) => c.displayName).join(', '))}</p>
            {(channelsResult.failed?.length ?? 0) > 0 && <ErrorText>{failedText((channelsResult.failed ?? []).map((c) => c.displayName).join(', '))}</ErrorText>}
            {/* An account refused because its token can change campaigns while running ads is off: the person is told to remove the app, not only that it failed. */}
            {channelsResult.failed?.some((c) => c.code === 'OAUTH_WRITE_PERMISSION') && <ErrorText>{kernelErrorMessage('OAUTH_WRITE_PERMISSION', undefined, root, { server: null })}</ErrorText>}
            {channelsResult.failed?.some((c) => c.code === 'ADS_MISSING_PAYMENT_METHOD') && <ErrorText>{kernelErrorMessage('ADS_MISSING_PAYMENT_METHOD', undefined, root, { server: null })}</ErrorText>}
            {(channelsResult.skipped ?? 0) > 0 && <p className="text-sm text-muted-foreground">{ads ? ta('oauth.skipped', { count: String(channelsResult.skipped ?? 0), max: String(OAUTH_MAX_ACCOUNTS_PER_GRANT) }) : t('oauthSkipped', { count: channelsResult.skipped ?? 0, max: OAUTH_MAX_ACCOUNTS_PER_GRANT })}</p>}
          </>
        )}
        {showGuidedMetaAds && slug && (
          <section
            className="space-y-3 rounded-lg border border-border bg-muted/30 p-4"
            aria-labelledby="guided-meta-ads-heading"
            data-testid="guided-meta-ads-step"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" data-testid="guided-meta-ads-step-badge">
                {t('guidedMetaAdsStepOne')}
              </Badge>
              <h2 id="guided-meta-ads-heading" className="text-sm font-semibold text-foreground">
                {t('guidedMetaAdsTitle')}
              </h2>
            </div>
            <p className="text-xs text-muted-foreground">{t('guidedMetaAdsHint')}</p>
            {metaAdsOAuthStart.error && <ErrorText>{errorMessage(metaAdsOAuthStart.error)}</ErrorText>}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                type="button"
                className="min-h-11"
                loading={metaAdsOAuthStart.isPending}
                onClick={() => metaAdsOAuthStart.mutate()}
                data-testid="guided-meta-ads-connect"
              >
                {t('guidedMetaAdsAction')}
              </Button>
              <Link
                to="/$slug/social/channels"
                params={{ slug }}
                onClick={() => setGuidedMetaAdsDismissed(true)}
                className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="guided-meta-ads-skip"
              >
                {t('guidedMetaAdsSkip')}
              </Link>
            </div>
          </section>
        )}
        {showGuidedMetaAdsSoftState && (
          <section
            className="space-y-3 rounded-lg border border-border bg-muted/30 p-4"
            role="status"
            aria-labelledby="guided-meta-ads-notice-heading"
            data-testid="guided-meta-ads-soft-state"
          >
            <h2 id="guided-meta-ads-notice-heading" className="text-sm font-semibold text-foreground">
              {isGuidedMetaAdsNoAccounts ? t('guidedMetaAdsNoAccountsTitle') : t('guidedMetaAdsCancelledTitle')}
            </h2>
            <p className="text-sm text-muted-foreground">
              {isGuidedMetaAdsNoAccounts ? t('guidedMetaAdsNoAccountsBody') : t('guidedMetaAdsCancelledBody')}
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {slug ? (
                <>
                  <Link
                    to="/$slug/social/channels"
                    params={{ slug }}
                    className={cn(buttonVariants({ variant: 'default' }), 'min-h-11 px-4')}
                    data-testid="guided-meta-ads-back-channels"
                  >
                    {t('backToChannels')}
                  </Link>
                  <Link
                    to="/$slug/ads"
                    params={{ slug }}
                    className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid="guided-meta-ads-go-ads"
                  >
                    {ta('oauth.backToAds')}
                  </Link>
                </>
              ) : (
                <Link
                  to="/"
                  className={cn(buttonVariants({ variant: 'default' }), 'min-h-11 px-4')}
                  data-testid="guided-meta-ads-back-channels"
                >
                  {t('backToChannels')}
                </Link>
              )}
            </div>
          </section>
        )}
        {finish.error && !isGuidedMetaAdsNoAccounts && (
          <ErrorText>{githubTakenError ? tg('installationTakenError') : errorMessage(finish.error)}</ErrorText>
        )}
        {!busy && !pendingSelection && !showGuidedMetaAds && !checkingGuidedMetaAds && !showGuidedMetaAdsSoftState && back}
      </Card>
    </main>
  );
}
