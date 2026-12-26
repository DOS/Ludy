// SPDX-License-Identifier: AGPL-3.0-only
// Checklist card for selecting which pages/accounts from a multi-account OAuth grant to connect (#9012, #9890).
// Brand-new candidates start unchecked so dozens of unwanted pages or unfunded ad accounts are never imported in one click.
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  OAUTH_MAX_ACCOUNTS_PER_GRANT,
  metaAdAccountBillingUrl,
  metaAdAccountNumericId,
  type OAuthSelectionCandidate,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { isAdOAuthProvider, isAdWriteOAuthProvider } from '../lib/ads.ts';
import { fetchOAuthSelectionAvatar } from '../lib/api.ts';
import { ChannelAvatar } from './channel-avatar.tsx';
import { ErrorText } from './ui.tsx';

export type OAuthPickerCandidate = OAuthSelectionCandidate;

export function filterOAuthCandidates(
  candidates: readonly OAuthPickerCandidate[],
  query: string,
  matchExternalId = false,
): OAuthPickerCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...candidates];
  const numericNeedle = needle.startsWith('act_') ? needle.slice(4) : needle;
  return candidates.filter((c) => {
    if (c.displayName.toLowerCase().includes(needle)) return true;
    if (!matchExternalId) return false;
    if (c.externalAccountId.toLowerCase().includes(needle)) return true;
    const digits = metaAdAccountNumericId(c.externalAccountId);
    return digits !== null && numericNeedle.length > 0 && digits.includes(numericNeedle);
  });
}

// The first part of the query key of the pictures: a refresh of the app's data after connecting leaves them out, since the
// selection they belong to is used up by then.
export const OAUTH_SELECTION_AVATAR_KEY = 'oauth-selection-avatar';

// A row's picture: the initials at once, and the platform's picture when the row comes near the screen, so a grant of dozens of
// Pages does not ask for all of them. The picture needs the Authorization header, so it is fetched, not named in an <img>.
function CandidateAvatar({ candidate, provider, slug, selectionId }: { candidate: OAuthPickerCandidate; provider: string; slug: string; selectionId: string }) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const host = hostRef.current;
    if (near || !host || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setNear(true);
        observer.disconnect();
      },
      { rootMargin: '100px' },
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, [near]);
  const picture = useQuery({
    queryKey: [OAUTH_SELECTION_AVATAR_KEY, slug, selectionId, candidate.externalAccountId],
    queryFn: () => fetchOAuthSelectionAvatar(slug, selectionId, candidate.externalAccountId),
    enabled: near,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!picture.data) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(picture.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [picture.data]);
  return (
    <span ref={hostRef} className="inline-flex shrink-0">
      <ChannelAvatar name={candidate.displayName} provider={provider} avatarDataUrl={url} size="sm" loading="lazy" />
    </span>
  );
}

export function SocialOAuthPicker({
  candidates,
  skipped = 0,
  slug,
  provider,
  selectionId,
  pending,
  error,
  stepLabel,
  skipLabel,
  cancelTo,
  onCancel,
  onSubmit,
}: {
  candidates: readonly OAuthPickerCandidate[];
  skipped?: number;
  slug: string | null;
  provider?: string;
  selectionId?: string | undefined;
  pending: boolean;
  error: string | null;
  stepLabel?: string | undefined;
  skipLabel?: string | undefined;
  cancelTo?: '/$slug/social/channels' | '/$slug/ads' | undefined;
  // In a dialog, cancelling closes it: the screen to go back to is already behind it.
  onCancel?: (() => void) | undefined;
  onSubmit: (externalAccountIds: string[]) => void;
}) {
  const t = useTranslations('social');
  const ta = useTranslations('ads');
  const tCommon = useTranslations('common');
  const isAds = provider !== undefined && isAdOAuthProvider(provider);
  const isMetaAds = provider === 'meta_ads' || provider === 'metawrite_ads';
  const isWriteAds = provider !== undefined && isAdWriteOAuthProvider(provider);

  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [allowMissingPaymentSync, setAllowMissingPaymentSync] = useState(false);

  const visible = useMemo(() => filterOAuthCandidates(candidates, search, isAds), [candidates, search, isAds]);
  const hasAnyMissingPayment = useMemo(() => candidates.some((c) => c.hasPaymentMethod === false), [candidates]);
  const visibleSelectable = useMemo(
    () => visible.filter((c) => c.hasPaymentMethod !== false),
    [visible],
  );

  const isCandidateLocked = (candidate: OAuthPickerCandidate): boolean =>
    candidate.hasPaymentMethod === false && (isWriteAds || !allowMissingPaymentSync);

  const toggle = (candidate: OAuthPickerCandidate, checked: boolean) => {
    if (isCandidateLocked(candidate)) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(candidate.externalAccountId);
      else next.delete(candidate.externalAccountId);
      return next;
    });
  };

  const toggleAllowMissingPayment = (checked: boolean) => {
    setAllowMissingPaymentSync(checked);
    if (!checked) {
      setSelected((prev) => {
        const next = new Set(prev);
        for (const c of candidates) {
          if (c.hasPaymentMethod === false) next.delete(c.externalAccountId);
        }
        return next;
      });
    }
  };

  const selectAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const c of visibleSelectable) next.add(c.externalAccountId);
      return next;
    });
  };

  const clearAll = () => {
    setSelected(new Set());
  };

  const handleConfirm = () => {
    if (selected.size === 0 || pending) return;
    const orderedIds = candidates
      .filter((c) => selected.has(c.externalAccountId) && !isCandidateLocked(c))
      .map((c) => c.externalAccountId);
    if (orderedIds.length === 0) return;
    onSubmit(orderedIds);
  };

  const hintText = isAds ? ta(isWriteAds ? 'oauth.pickerWriteHint' : 'oauth.pickerHint') : t('oauthPickerHint');
  const searchLabel = isAds ? ta('oauth.pickerSearchLabel') : t('oauthPickerSearchLabel');
  const searchPlaceholder = isAds ? ta('oauth.pickerSearchPlaceholder') : t('oauthPickerSearchPlaceholder');
  const emptyText = isAds ? ta('oauth.pickerNoMatch') : t('oauthPickerNoMatch');
  const submitText = isAds ? ta('oauth.pickerSubmit', { count: selected.size }) : t('oauthPickerSubmit', { count: selected.size });
  const cancelText = skipLabel ?? (onCancel ? tCommon('cancel') : isAds ? ta('oauth.pickerCancel') : t('oauthPickerCancel'));
  const resolvedCancelTo = cancelTo ?? (isAds ? '/$slug/ads' : '/$slug/social/channels');

  return (
    <div className="space-y-4" data-testid="oauth-account-picker">
      {stepLabel && (
        <Badge variant="secondary" data-testid="oauth-picker-step-badge">
          {stepLabel}
        </Badge>
      )}
      <p className="text-sm text-muted-foreground">{hintText}</p>
      {skipped > 0 && (
        <p className="text-xs text-muted-foreground">
          {isAds
            ? ta('oauth.skipped', { count: String(skipped), max: String(OAUTH_MAX_ACCOUNTS_PER_GRANT) })
            : t('oauthSkipped', { count: skipped, max: OAUTH_MAX_ACCOUNTS_PER_GRANT })}
        </p>
      )}
      <Input
        type="search"
        value={search}
        disabled={pending}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={searchPlaceholder}
        aria-label={searchLabel}
        data-testid="oauth-picker-search"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            disabled={pending || visibleSelectable.length === 0}
            onClick={selectAllVisible}
            data-testid="oauth-picker-select-all"
          >
            {t('oauthPickerSelectAllVisible')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            disabled={pending || selected.size === 0}
            onClick={clearAll}
            data-testid="oauth-picker-clear"
          >
            {t('oauthPickerClearAll')}
          </Button>
        </div>
        <span className="text-xs text-muted-foreground" data-testid="oauth-picker-count">
          {t('oauthPickerCount', { selected: selected.size, total: candidates.length })}
        </span>
      </div>

      {visible.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-center text-sm text-muted-foreground" data-testid="oauth-picker-empty">
          {emptyText}
        </p>
      ) : (
        <div className="max-h-80 space-y-2 overflow-y-auto pr-1" role="group" aria-label={hintText}>
          {visible.map((candidate) => {
            const isChecked = selected.has(candidate.externalAccountId);
            const missingPayment = candidate.hasPaymentMethod === false;
            const locked = isCandidateLocked(candidate);
            const billingUrl = isMetaAds && (missingPayment || candidate.billingWarning === 'payment_unsettled')
              ? metaAdAccountBillingUrl(candidate.externalAccountId)
              : null;
            const warningText = missingPayment
              ? ta('oauth.missingPaymentMethod')
              : candidate.billingWarning === 'payment_unsettled'
                ? ta('oauth.paymentUnsettled')
                : candidate.billingWarning === 'account_disabled'
                  ? ta('oauth.accountDisabled')
                  : null;

            const warningId = warningText
              ? `oauth-picker-warning-${candidate.externalAccountId.replace(/[^A-Za-z0-9_-]/g, '_')}`
              : undefined;

            return (
              <div
                key={candidate.externalAccountId}
                className={cn(
                  'min-h-11 rounded-lg border px-3 py-2 text-sm',
                  missingPayment ? 'border-warning/40 bg-warning/5' : 'border-border hover:bg-muted/50',
                )}
                data-testid={`oauth-picker-row-${candidate.externalAccountId}`}
              >
                <label
                  className={cn(
                    'flex min-h-11 items-center justify-between gap-3',
                    locked ? 'cursor-not-allowed opacity-80' : 'cursor-pointer',
                  )}
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <Checkbox
                      checked={isChecked}
                      disabled={pending || locked}
                      aria-describedby={warningId}
                      onCheckedChange={(checked) => toggle(candidate, checked === true)}
                    />
                    {candidate.hasAvatar && slug && selectionId ? (
                      <CandidateAvatar candidate={candidate} provider={provider ?? ''} slug={slug} selectionId={selectionId} />
                    ) : (
                      <ChannelAvatar name={candidate.displayName} provider={provider ?? ''} size="sm" />
                    )}
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-foreground">{candidate.displayName}</span>
                      {isMetaAds && (
                        <span className="block truncate font-mono text-xs text-muted-foreground">
                          {candidate.externalAccountId}
                        </span>
                      )}
                    </span>
                  </span>
                  {candidate.alreadyConnected && (
                    <Badge variant="secondary" className="shrink-0">
                      {t('oauthPickerAlreadyConnected')}
                    </Badge>
                  )}
                </label>
                {warningText && (
                  <div
                    id={warningId}
                    className="mt-1.5 flex flex-col gap-1 border-t border-warning/25 pt-1.5 pl-7 text-xs text-warning"
                    data-testid={`oauth-picker-warning-${candidate.externalAccountId}`}
                  >
                    <p className="flex items-start gap-1.5 font-medium">
                      <ProjectIcon name="alertTriangle" className="mt-0.5 size-3.5 shrink-0" />
                      <span>{warningText}</span>
                    </p>
                    {missingPayment && isWriteAds && (
                      <p className="text-muted-foreground">{ta('oauth.writeDisabledMissingPayment')}</p>
                    )}
                    {billingUrl && (
                      <a
                        href={billingUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-11 w-fit items-center gap-1 font-medium text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-testid={`oauth-picker-billing-link-${candidate.externalAccountId}`}
                      >
                        <span>{ta('oauth.openMetaBilling')}</span>
                        <ProjectIcon name="externalLink" className="size-3.5 shrink-0" />
                      </a>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {isMetaAds && !isWriteAds && hasAnyMissingPayment && (
        <label
          className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
          data-testid="oauth-picker-allow-missing-payment"
        >
          <Checkbox
            checked={allowMissingPaymentSync}
            disabled={pending}
            onCheckedChange={(checked) => toggleAllowMissingPayment(checked === true)}
          />
          <span>{ta('oauth.allowMissingPaymentReadSync')}</span>
        </label>
      )}

      {error && <ErrorText>{error}</ErrorText>}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        {onCancel ? (
          <Button type="button" variant="ghost" className="min-h-11" disabled={pending} onClick={onCancel} data-testid="oauth-picker-cancel">
            {cancelText}
          </Button>
        ) : slug ? (
          resolvedCancelTo === '/$slug/ads' ? (
            <Link
              to="/$slug/ads"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-md text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="oauth-picker-cancel"
            >
              {cancelText}
            </Link>
          ) : (
            <Link
              to="/$slug/social/channels"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-md text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="oauth-picker-cancel"
            >
              {cancelText}
            </Link>
          )
        ) : (
          <Link
            to="/"
            className="inline-flex min-h-11 items-center rounded-md text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="oauth-picker-cancel"
          >
            {cancelText}
          </Link>
        )}
        <Button
          type="button"
          className="min-h-11"
          loading={pending}
          disabled={selected.size === 0}
          onClick={handleConfirm}
          data-testid="oauth-picker-submit"
        >
          {submitText}
        </Button>
      </div>
    </div>
  );
}
