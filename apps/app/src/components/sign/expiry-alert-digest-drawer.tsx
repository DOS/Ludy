// SPDX-License-Identifier: AGPL-3.0-only
// Wave 49B (Slice 165, #12811): Completed Contract Expiry & Renewal Alert Digest Drawer (30/60/90 Days).
// 100% deterministic / AI-off: groups expiring completed contracts by ICT 30/60/90-day buckets,
// lets SME owners copy a ready-made VI/EN internal Zalo/Email digest (excluding confidential
// hr_contract & meeting_minutes details by default), and provides direct links to each contract's
// detail and renewal/addendum actions.
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import {
  EXPIRY_ALERT_BUCKETS,
  buildExpiryAlertDigest,
  buildExpiryAlertDigestText,
  formatExpiryCurrencyTotals,
  formatExpiryYmdDisplay,
  type ExpiryAlertBucketFilter,
  type ExpiryAlertBucketKey,
  type ExpiryAlertDigestItem,
  type ExpiryAlertDigestLocale,
} from '../../features/sign/expiry-alert-digest.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { formatOverdueMoney } from '../../lib/sign-overdue-followup.ts';
import { toast } from '../../lib/toast.ts';
import { RenewalQuickActions } from './renewal-quick-actions.tsx';

export {
  EXPIRY_ALERT_BUCKETS,
  EXPIRY_ALERT_TIME_ZONE,
  buildExpiryAlertDigest,
  buildExpiryAlertDigestText,
  classifyExpiryAlertBucket,
  diffIctYmdDays,
  formatExpiryCurrencyTotals,
  formatExpiryYmdDisplay,
  resolveIctTodayYmd,
  sanitizeExpiryDigestText,
  sumExpiryItemsByCurrency,
  type BuildExpiryAlertDigestOptions,
  type ExpiryAlertBucketFilter,
  type ExpiryAlertBucketKey,
  type ExpiryAlertBucketSummary,
  type ExpiryAlertCurrencyTotal,
  type ExpiryAlertDigest,
  type ExpiryAlertDigestItem,
  type ExpiryAlertDigestLocale,
  type FormatExpiryAlertDigestTextOptions,
} from '../../features/sign/expiry-alert-digest.ts';

export interface ExpiryAlertDigestDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly renewals?: readonly SignObligationRenewalListItem[] | null | undefined;
  readonly todayYmd?: string | undefined;
  readonly slug?: string | undefined;
  readonly orgName?: string | null | undefined;
  readonly truncated?: boolean | undefined;
  readonly initialBucket?: ExpiryAlertBucketFilter | undefined;
  readonly canCreateFollowupFor?: ((item: SignObligationRenewalListItem['envelope']) => boolean) | undefined;
  readonly onRenew?: ((entry: SignObligationRenewalListItem) => void) | undefined;
  readonly onAddendum?: ((entry: SignObligationRenewalListItem) => void) | undefined;
  /** Optional test hook for deterministic clipboard verification. */
  readonly onCopyTextOverride?: ((text: string) => Promise<boolean>) | undefined;
}

function bucketBadgeVariant(bucket: ExpiryAlertBucketKey): 'destructive' | 'warning' | 'secondary' {
  if (bucket === 'urgent_30') return 'destructive';
  if (bucket === 'upcoming_60') return 'warning';
  return 'secondary';
}

export function ExpiryAlertDigestDrawer({
  open,
  onOpenChange,
  renewals,
  todayYmd,
  slug,
  orgName,
  truncated = false,
  initialBucket = 'all',
  canCreateFollowupFor,
  onRenew,
  onAddendum,
  onCopyTextOverride,
}: ExpiryAlertDigestDrawerProps) {
  const t = useTranslations('sign.expiryAlertDigest');
  const common = useTranslations('common');
  const rawLocale = useLocale();
  const uiLocale: ExpiryAlertDigestLocale = rawLocale === 'en' ? 'en' : 'vi';

  const [activeBucket, setActiveBucket] = useState<ExpiryAlertBucketFilter>(initialBucket);
  const [digestLocale, setDigestLocale] = useState<ExpiryAlertDigestLocale>(uiLocale);
  const [copied, setCopied] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDigestLocale(uiLocale);
  }, [uiLocale]);

  useEffect(() => {
    setCopied(false);
  }, [open, activeBucket, digestLocale]);

  const digest = useMemo(
    () => buildExpiryAlertDigest(renewals, { todayYmd }),
    [renewals, todayYmd],
  );

  const renewalByEnvelopeId = useMemo(() => {
    const map = new Map<string, SignObligationRenewalListItem>();
    for (const entry of renewals ?? []) {
      const id = entry.envelope.id.trim();
      if (id && !map.has(id)) {
        map.set(id, entry);
      }
    }
    return map;
  }, [renewals]);

  const digestText = useMemo(
    () =>
      buildExpiryAlertDigestText(digest, {
        locale: digestLocale,
        bucket: activeBucket,
        includeConfidential: false,
        orgName,
        truncated,
      }),
    [digest, digestLocale, activeBucket, orgName, truncated],
  );

  const visibleBuckets = useMemo<readonly ExpiryAlertBucketKey[]>(
    () => (activeBucket === 'all' ? EXPIRY_ALERT_BUCKETS : [activeBucket]),
    [activeBucket],
  );

  const visibleItemCount = useMemo(
    () => visibleBuckets.reduce((sum, key) => sum + digest.buckets[key].count, 0),
    [visibleBuckets, digest],
  );

  const copyFn = onCopyTextOverride ?? copyTextToClipboard;

  const handleCopyDigest = async () => {
    if (!digestText) return;
    const ok = await copyFn(digestText);
    if (!mountedRef.current) return;
    if (ok) {
      setCopied(true);
      toast(t('copySuccessToast'));
    } else {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const bucketTitle = (key: ExpiryAlertBucketKey): string => {
    if (key === 'urgent_30') return t('bucket30Title');
    if (key === 'upcoming_60') return t('bucket60Title');
    return t('bucket90Title');
  };

  const bucketTabLabel = (key: ExpiryAlertBucketFilter): string => {
    if (key === 'all') return t('tabAll', { count: String(digest.totalCount) });
    if (key === 'urgent_30') return t('tab30', { count: String(digest.buckets.urgent_30.count) });
    if (key === 'upcoming_60') return t('tab60', { count: String(digest.buckets.upcoming_60.count) });
    return t('tab90', { count: String(digest.buckets.plan_90.count) });
  };

  const daysRemainingLabel = (item: ExpiryAlertDigestItem): string => {
    if (item.daysUntilExpiry === 0) return t('expiresToday');
    return t('daysLeftBadge', { days: String(item.daysUntilExpiry) });
  };

  const noneTotalText = t('noAmount');

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        closeLabel={common('close')}
        className="w-full sm:max-w-2xl"
        data-testid="sign-expiry-alert-digest-drawer"
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <SheetTitle className="[overflow-wrap:anywhere]">{t('drawerTitle')}</SheetTitle>
            <Badge variant="outline">{t('aiOffBadge')}</Badge>
          </div>
          <SheetDescription className="[overflow-wrap:anywhere]">
            {t('drawerDescription')}
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" data-testid="sign-expiry-digest-kpis">
            {EXPIRY_ALERT_BUCKETS.map((key) => {
              const summary = digest.buckets[key];
              return (
                <div
                  key={key}
                  data-testid={`sign-expiry-digest-kpi-${key}`}
                  className="min-w-0 rounded-lg border border-border bg-muted/40 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">
                      {bucketTitle(key)}
                    </span>
                    <Badge variant={bucketBadgeVariant(key)} className="tabular-nums">
                      {summary.count}
                    </Badge>
                  </div>
                  <p className="mt-1.5 font-mono text-xs font-medium tabular-nums text-foreground [overflow-wrap:anywhere]">
                    {formatExpiryCurrencyTotals(summary.totalsByCurrency, uiLocale, noneTotalText)}
                  </p>
                </div>
              );
            })}
          </div>

          <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                role="group"
                aria-label={t('bucketFilterAria')}
                data-testid="sign-expiry-digest-tabs"
                className="flex flex-wrap items-center gap-1.5"
              >
                {(['all', ...EXPIRY_ALERT_BUCKETS] as const).map((tabKey) => (
                  <Button
                    key={tabKey}
                    type="button"
                    size="sm"
                    variant={activeBucket === tabKey ? 'default' : 'outline'}
                    className="min-h-11 text-xs"
                    aria-pressed={activeBucket === tabKey}
                    data-testid={`sign-expiry-digest-tab-${tabKey}`}
                    onClick={() => setActiveBucket(tabKey)}
                  >
                    {bucketTabLabel(tabKey)}
                  </Button>
                ))}
              </div>

              <div
                role="group"
                aria-label={t('digestLocaleAria')}
                data-testid="sign-expiry-digest-locale-toggle"
                className="flex items-center gap-1"
              >
                <Button
                  type="button"
                  size="sm"
                  variant={digestLocale === 'vi' ? 'secondary' : 'ghost'}
                  className="min-h-11 px-3 text-xs"
                  aria-pressed={digestLocale === 'vi'}
                  data-testid="sign-expiry-digest-locale-vi"
                  onClick={() => setDigestLocale('vi')}
                >
                  {t('localeVi')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={digestLocale === 'en' ? 'secondary' : 'ghost'}
                  className="min-h-11 px-3 text-xs"
                  aria-pressed={digestLocale === 'en'}
                  data-testid="sign-expiry-digest-locale-en"
                  onClick={() => setDigestLocale('en')}
                >
                  {t('localeEn')}
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t('ictAnchorNote', { date: formatExpiryYmdDisplay(digest.todayYmd, uiLocale) })}
              </p>
              <Button
                type="button"
                size="sm"
                variant="default"
                className="min-h-11 text-xs"
                disabled={!digestText}
                data-testid="sign-expiry-digest-copy-btn"
                onClick={() => void handleCopyDigest()}
              >
                {copied ? t('copiedDigestButton') : t('copyDigestButton')}
              </Button>
            </div>
          </div>

          <p
            data-testid="sign-expiry-digest-confidential-default"
            className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
          >
            {t('confidentialDefaultNote')}
          </p>

          {digest.confidentialCount > 0 ? (
            <Alert data-testid="sign-expiry-digest-confidential-alert">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {t('confidentialExcludedNote', { count: String(digest.confidentialCount) })}
              </AlertDescription>
            </Alert>
          ) : null}

          {truncated ? (
            <Alert data-testid="sign-expiry-digest-truncated-alert">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {t('truncatedNote')}
              </AlertDescription>
            </Alert>
          ) : null}

          {visibleItemCount === 0 ? (
            <div
              data-testid="sign-expiry-digest-empty"
              className="rounded-lg border border-border bg-card px-4 py-8 text-center"
            >
              <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                {activeBucket === 'all' ? t('emptyAllTitle') : t('emptyBucketTitle')}
              </p>
              <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t('emptyHint')}
              </p>
            </div>
          ) : (
            <div className="space-y-4" data-testid="sign-expiry-digest-sections">
              {visibleBuckets.map((bucketKey) => {
                const summary = digest.buckets[bucketKey];
                if (summary.count === 0) return null;
                const headingId = `sign-expiry-digest-heading-${bucketKey}`;

                return (
                  <section
                    key={bucketKey}
                    aria-labelledby={headingId}
                    data-testid={`sign-expiry-digest-section-${bucketKey}`}
                    className="min-w-0 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 id={headingId} className="text-sm font-semibold text-foreground">
                          {bucketTitle(bucketKey)}
                        </h3>
                        <Badge variant={bucketBadgeVariant(bucketKey)} className="tabular-nums">
                          {t('bucketCountLabel', { count: String(summary.count) })}
                        </Badge>
                      </div>
                      <span className="font-mono text-xs tabular-nums text-muted-foreground">
                        {formatExpiryCurrencyTotals(summary.totalsByCurrency, uiLocale, noneTotalText)}
                      </span>
                    </div>

                    <div className="space-y-2">
                      {summary.items.map((item) => {
                        const renewalEntry = renewalByEnvelopeId.get(item.envelopeId);
                        const allowFollowup =
                          renewalEntry &&
                          (onRenew || onAddendum) &&
                          (!canCreateFollowupFor || canCreateFollowupFor(renewalEntry.envelope));

                        return (
                          <Card
                            key={item.envelopeId}
                            data-testid={`sign-expiry-digest-item-${item.envelopeId}`}
                            className="min-w-0"
                          >
                            <CardContent className="space-y-2.5 p-3.5">
                              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge variant={bucketBadgeVariant(item.bucket)} className="tabular-nums">
                                      {daysRemainingLabel(item)}
                                    </Badge>
                                    <span className="text-xs font-medium tabular-nums text-foreground">
                                      {t('expiresOnLabel', {
                                        date: formatExpiryYmdDisplay(item.expiryDate, uiLocale),
                                      })}
                                    </span>
                                    {item.autoRenew ? (
                                      <Badge variant="outline">{t('autoRenewBadge')}</Badge>
                                    ) : null}
                                    {item.isConfidential ? (
                                      <Badge variant="outline">{t('confidentialBadge')}</Badge>
                                    ) : null}
                                  </div>

                                  {slug ? (
                                    <Link
                                      to="/$slug/sign/envelopes/$id"
                                      params={{ slug, id: item.envelopeId }}
                                      data-testid={`sign-expiry-digest-link-${item.envelopeId}`}
                                      className="inline-flex min-h-11 items-center text-sm font-semibold text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring [overflow-wrap:anywhere]"
                                    >
                                      {item.title}
                                    </Link>
                                  ) : (
                                    <p className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                                      {item.title}
                                    </p>
                                  )}

                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                    {item.counterpartyName ? (
                                      <span className="[overflow-wrap:anywhere]">
                                        {t('counterpartyLabel', { name: item.counterpartyName })}
                                      </span>
                                    ) : null}
                                    {item.renewalNoticeDate ? (
                                      <span className="tabular-nums">
                                        {t('noticeByLabel', {
                                          date: formatExpiryYmdDisplay(item.renewalNoticeDate, uiLocale),
                                        })}
                                      </span>
                                    ) : null}
                                  </div>
                                </div>

                                <div className="shrink-0 sm:text-right">
                                  <span className="font-mono text-sm font-medium tabular-nums text-foreground">
                                    {item.contractValue !== null
                                      ? formatOverdueMoney(item.contractValue, item.currency, uiLocale)
                                      : noneTotalText}
                                  </span>
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-2">
                                {slug ? (
                                  <Link
                                    to="/$slug/sign/envelopes/$id"
                                    params={{ slug, id: item.envelopeId }}
                                    data-testid={`sign-expiry-digest-open-${item.envelopeId}`}
                                    className="inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                                  >
                                    {t('openContractButton')}
                                  </Link>
                                ) : null}
                                {allowFollowup && renewalEntry ? (
                                  <RenewalQuickActions
                                    entry={renewalEntry}
                                    onRenew={onRenew}
                                    onAddendum={onAddendum}
                                    renewTestId={`sign-expiry-digest-renew-${item.envelopeId}`}
                                    addendumTestId={`sign-expiry-digest-addendum-${item.envelopeId}`}
                                  />
                                ) : null}
                              </div>
                            </CardContent>
                          </Card>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          )}

          {digestText ? (
            <div className="space-y-1.5" data-testid="sign-expiry-digest-preview-wrapper">
              <p className="text-xs font-medium text-foreground">{t('previewHeading')}</p>
              <pre
                data-testid="sign-expiry-digest-preview"
                className="whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 font-sans text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]"
              >
                {digestText}
              </pre>
            </div>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
