// SPDX-License-Identifier: AGPL-3.0-only
// The end of an OAuth connection (#12694), in a dialog over the Channels or Ads screen it was started from: picking the Pages or ad
// accounts of a grant that covers several, what was connected, the optional Meta Ads step after a Facebook Page (#9890), and a refusal
// or a cancelled sign-in. The callback address (routes/social-oauth.tsx) finishes the attempt and hands the result over in memory.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { OAUTH_MAX_ACCOUNTS_PER_GRANT, isOAuthMultiAccountProvider } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { cn } from '@ludy/ui/lib/utils';
import { adProviderName, adReadOAuthProviders, isAdOAuthProvider, isAdWriteOAuthProvider } from '../lib/ads.ts';
import { useAdOAuthStart } from '../lib/ads-oauth.ts';
import { client, errorMessage, queryClient } from '../lib/api.ts';
import { getConfig, type PublicConfig } from '../lib/auth.ts';
import { kernelErrorMessage } from '../lib/kernel-errors.ts';
import { effectiveModules } from '../lib/modules.ts';
import { clearOAuthHandoff, peekOAuthHandoff, type OAuthHandoff, type OAuthSurface } from '../lib/oauth.ts';
import { providerName } from '../lib/social.ts';
import { OAuthCallbackErrorCard } from './social-oauth-error-card.tsx';
import { OAUTH_SELECTION_AVATAR_KEY, SocialOAuthPicker } from './social-oauth-picker.tsx';
import { ErrorText } from './ui.tsx';

const GUIDED_META_ADS_OPTIONS = { origin: 'facebook_page' } as const;

function safeConfig(): PublicConfig | null {
  try {
    return getConfig();
  } catch {
    return null;
  }
}

// Shows the result handed to this screen, once; nothing when there is none.
export function SocialOAuthResultDialog({ slug, surface }: { slug: string; surface: OAuthSurface }) {
  const [handoff] = useState(() => peekOAuthHandoff(slug, surface));
  const [open, setOpen] = useState(handoff !== null);
  useEffect(() => {
    if (handoff) clearOAuthHandoff(handoff);
  }, [handoff]);
  if (!handoff || handoff.slug !== slug) return null;
  return <OAuthResult handoff={handoff} open={open} onClose={() => setOpen(false)} />;
}

function OAuthResult({ handoff, open, onClose }: { handoff: OAuthHandoff; open: boolean; onClose: () => void }) {
  const { slug, provider, origin, outcome } = handoff;
  const t = useTranslations('social');
  const ta = useTranslations('ads');
  const root = useTranslations();
  const navigate = useNavigate();
  // An ad platform (Meta ads, #2218) has its own words; so does the connection that can run ads (ADR-0043, W0b): it reads no figures,
  // it can change campaigns.
  const ads = isAdOAuthProvider(provider);
  const write = isAdWriteOAuthProvider(provider);
  const name = ads ? adProviderName(provider) : providerName(provider);
  const title = `${ads ? ta(write ? 'oauth.writeTitle' : 'oauth.title') : t('oauthTitle')}: ${name}`;
  const connectedText = (list: string) => (ads ? ta(write ? 'oauth.writeConnected' : 'oauth.connected', { list }) : t('oauthConnected', { list }));
  const failedText = (list: string) => (ads ? ta(write ? 'oauth.writeFailed' : 'oauth.failed', { list }) : t('oauthFailed', { list }));

  const selectAccounts = useMutation({
    mutationFn: async (input: { selectionId: string; externalAccountIds: string[] }) => {
      if (!isOAuthMultiAccountProvider(provider)) throw new Error('Provider does not support account selection');
      return client.channels.oauthSelect({ provider, selectionId: input.selectionId, externalAccountIds: input.externalAccountIds });
    },
    // The list behind the dialog shows the new accounts at once.
    onSuccess: () => void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== OAUTH_SELECTION_AVATAR_KEY }),
  });

  const pendingSelection = outcome.kind === 'select' && !selectAccounts.data ? outcome : null;
  const result = selectAccounts.data ?? (outcome.kind === 'connected' ? outcome : null);
  const errorCode = outcome.kind === 'error' ? (outcome.error as { code?: unknown } | null)?.code : null;
  const isGuidedMetaAds = provider === 'meta_ads' && origin === 'facebook_page';
  const guidedNoAccounts = isGuidedMetaAds && errorCode === 'CHANNEL_NO_ACCOUNTS';
  const guidedSoftState = guidedNoAccounts || (isGuidedMetaAds && outcome.kind === 'cancelled');

  // The button that had the focus goes away with the picker: the focus moves to what was connected, inside the dialog.
  const resultRef = useRef<HTMLDivElement | null>(null);
  const picked = selectAccounts.data !== undefined;
  useEffect(() => {
    if (picked) resultRef.current?.focus();
  }, [picked]);

  // Guided Meta Ad Account connect step after Facebook Page OAuth (#9890):
  // Only shown when Ads is enabled for the org, Meta Ads read-only OAuth (`meta_ads`) is configured,
  // and the signed-in user is owner or admin. Keeps least-privilege OAuth separation (ADR-0040 / ADR-0043).
  const appConfig = safeConfig();
  const canOfferGuidedMetaAds =
    provider === 'facebook_page' &&
    result !== null &&
    result.connections.length > 0 &&
    appConfig !== null &&
    appConfig.modules.includes('ads') &&
    adReadOAuthProviders(appConfig).includes('meta_ads');
  const guidedMetaAdsEligibility = useQuery({
    queryKey: ['oauth-guided-meta-ads', slug],
    enabled: canOfferGuidedMetaAds,
    staleTime: 60_000,
    queryFn: async (): Promise<{ eligible: boolean }> => {
      if (!appConfig) return { eligible: false };
      const [me, orgApps] = await Promise.all([client.me.get(), client.org.apps()]);
      const role = me.orgs.find((o) => o.slug === slug)?.role;
      const isManager = role === 'owner' || role === 'admin';
      return { eligible: isManager && effectiveModules(appConfig.modules, orgApps.apps).includes('ads') };
    },
  });
  const metaAdsOAuthStart = useAdOAuthStart(slug, 'meta_ads', GUIDED_META_ADS_OPTIONS);
  const checkingGuidedMetaAds = canOfferGuidedMetaAds && guidedMetaAdsEligibility.isLoading;
  const showGuidedMetaAds = canOfferGuidedMetaAds && guidedMetaAdsEligibility.data?.eligible === true;

  return (
    <Dialog
      open={open}
      // A stray click on the dimmed page would lose the grant's selection: Escape, Cancel and the close button still close it.
      disablePointerDismissal
      onOpenChange={(next, details) => {
        if (next) return;
        // Leaving for Meta's sign-in counts too: closing now would not stop it.
        if (selectAccounts.isPending || metaAdsOAuthStart.isPending) {
          details.cancel();
          return;
        }
        onClose();
      }}
    >
      <DialogContent closeLabel={root('common.close')} className="sm:max-w-lg" data-testid="oauth-result-dialog">
        <DialogHeader>
          {isGuidedMetaAds && !pendingSelection && (
            <Badge variant="secondary" data-testid="guided-meta-ads-step-badge">
              {t('guidedMetaAdsStep')}
            </Badge>
          )}
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {outcome.kind === 'cancelled' && !guidedSoftState && <p className="text-sm text-muted-foreground">{t('oauthCancelled')}</p>}
        {outcome.kind === 'oauth_error' && <OAuthCallbackErrorCard provider={provider} error={outcome.callbackError} />}
        {outcome.kind === 'error' && !guidedSoftState && <ErrorText>{errorMessage(outcome.error)}</ErrorText>}
        {pendingSelection && (
          <>
            {pendingSelection.failed.length > 0 && <ErrorText>{failedText(pendingSelection.failed.map((c) => c.displayName).join(', '))}</ErrorText>}
            <SocialOAuthPicker
              candidates={pendingSelection.candidates}
              skipped={pendingSelection.skipped}
              slug={slug}
              provider={provider}
              selectionId={pendingSelection.selectionId}
              pending={selectAccounts.isPending}
              error={selectAccounts.error ? errorMessage(selectAccounts.error) : null}
              stepLabel={isGuidedMetaAds ? t('guidedMetaAdsStep') : undefined}
              skipLabel={isGuidedMetaAds ? t('guidedMetaAdsSkip') : undefined}
              // The guided step began on the Channels screen, so skipping it goes back there.
              onCancel={isGuidedMetaAds ? () => void navigate({ to: '/$slug/social/channels', params: { slug } }) : onClose}
              onSubmit={(externalAccountIds) => selectAccounts.mutate({ selectionId: pendingSelection.selectionId, externalAccountIds })}
            />
          </>
        )}
        {result && (
          <div ref={resultRef} tabIndex={-1} className="space-y-2 outline-none" data-testid="oauth-result-summary">
            {result.connections.length > 0 && (
              <p role="status" className="text-sm text-foreground">
                {connectedText(result.connections.map((c) => c.displayName).join(', '))}
              </p>
            )}
            {result.failed.length > 0 && <ErrorText>{failedText(result.failed.map((c) => c.displayName).join(', '))}</ErrorText>}
            {/* An account refused because its token can change campaigns while running ads is off: the person is told to remove the app, not only that it failed. */}
            {result.failed.some((c) => c.code === 'OAUTH_WRITE_PERMISSION') && <ErrorText>{kernelErrorMessage('OAUTH_WRITE_PERMISSION', undefined, root, { server: null })}</ErrorText>}
            {result.failed.some((c) => c.code === 'ADS_MISSING_PAYMENT_METHOD') && <ErrorText>{kernelErrorMessage('ADS_MISSING_PAYMENT_METHOD', undefined, root, { server: null })}</ErrorText>}
            {result.skipped > 0 && (
              <p className="text-sm text-muted-foreground">
                {ads
                  ? ta('oauth.skipped', { count: String(result.skipped), max: String(OAUTH_MAX_ACCOUNTS_PER_GRANT) })
                  : t('oauthSkipped', { count: result.skipped, max: OAUTH_MAX_ACCOUNTS_PER_GRANT })}
              </p>
            )}
          </div>
        )}
        {showGuidedMetaAds && (
          <section className="space-y-3 rounded-lg border border-border bg-muted/30 p-4" aria-labelledby="guided-meta-ads-heading" data-testid="guided-meta-ads-step">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" data-testid="guided-meta-ads-step-badge">
                {t('guidedMetaAdsStep')}
              </Badge>
              <h3 id="guided-meta-ads-heading" className="text-sm font-semibold text-foreground">
                {t('guidedMetaAdsTitle')}
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">{t('guidedMetaAdsHint')}</p>
            {metaAdsOAuthStart.error && <ErrorText>{errorMessage(metaAdsOAuthStart.error)}</ErrorText>}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button type="button" className="min-h-11" loading={metaAdsOAuthStart.isPending} onClick={() => metaAdsOAuthStart.mutate()} data-testid="guided-meta-ads-connect">
                {t('guidedMetaAdsAction')}
              </Button>
              <Button type="button" variant="ghost" className="min-h-11" disabled={metaAdsOAuthStart.isPending} onClick={onClose} data-testid="guided-meta-ads-skip">
                {t('guidedMetaAdsSkip')}
              </Button>
            </div>
          </section>
        )}
        {guidedSoftState && (
          <section
            className="space-y-3 rounded-lg border border-border bg-muted/30 p-4"
            role="status"
            aria-labelledby="guided-meta-ads-notice-heading"
            data-testid="guided-meta-ads-soft-state"
          >
            <h3 id="guided-meta-ads-notice-heading" className="text-sm font-semibold text-foreground">
              {guidedNoAccounts ? t('guidedMetaAdsNoAccountsTitle') : t('guidedMetaAdsCancelledTitle')}
            </h3>
            <p className="text-sm text-muted-foreground">{guidedNoAccounts ? t('guidedMetaAdsNoAccountsBody') : t('guidedMetaAdsCancelledBody')}</p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Link to="/$slug/social/channels" params={{ slug }} className={cn(buttonVariants({ variant: 'default' }), 'min-h-11 px-4')} data-testid="guided-meta-ads-back-channels">
                {t('backToChannels')}
              </Link>
              <Button type="button" variant="ghost" className="min-h-11" onClick={onClose} data-testid="guided-meta-ads-go-ads">
                {ta('oauth.backToAds')}
              </Button>
            </div>
          </section>
        )}
        {!pendingSelection && !showGuidedMetaAds && !checkingGuidedMetaAds && !guidedSoftState && (
          <DialogFooter>
            <Button type="button" className="min-h-11" onClick={onClose} data-testid="oauth-result-close">
              {root('common.close')}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
