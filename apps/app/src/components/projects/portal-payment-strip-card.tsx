// SPDX-License-Identifier: AGPL-3.0-only
// Public Client Portal Payment Strip & Offline VietQR Card (Wave 35A Slice 2, #10870).
// Renders opt-in milestone payment status, decimal.js-formatted MoneyText amounts,
// memoized pure-SVG VietQR via safeQrSvgPath (zero raw HTML), clipboard copy controls
// with aria-live confirmation, and optional safe https:// payment links.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { money } from '@ludy/l10n-vn';
import {
  vietnamToday,
  type ProjectPortalPublicPaymentBankAccount,
  type ProjectPortalPublicPaymentMilestone,
  type ProjectPortalPublicPaymentStrip,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { CodeText, MoneyText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { copyText } from '../../lib/minutes-link.ts';
import { canonicalPortalCopyAmount, safePortalHttpsUrl } from '../../lib/project-portal.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';

export interface PortalPaymentStripCardProps {
  paymentStrip: ProjectPortalPublicPaymentStrip;
  copyImpl?: ((value: string) => Promise<boolean>) | undefined;
}

function billingStatusVariant(
  status: ProjectPortalPublicPaymentMilestone['billingStatus'],
): 'success' | 'warning' | 'default' | 'outline' {
  if (status === 'collected') return 'success';
  if (status === 'partially_collected') return 'warning';
  if (status === 'invoiced') return 'default';
  return 'outline';
}

function defaultCopyToClipboard(value: string): Promise<boolean> {
  return copyText(value, {
    clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
  });
}

function PortalPaymentMilestoneCard({
  milestone,
  bankAccount,
  copiedKey,
  onCopy,
}: {
  milestone: ProjectPortalPublicPaymentMilestone;
  bankAccount: ProjectPortalPublicPaymentBankAccount | null;
  copiedKey: string | null;
  onCopy: (key: string, value: string, kind: 'account' | 'memo' | 'amount') => Promise<void>;
}) {
  const t = useTranslations('projects.portal.public.paymentStrip');
  const f = useFormat();

  const qrPayload =
    (milestone.paymentIntent?.status === 'pending' ? milestone.paymentIntent.qrData?.trim() : null) ||
    milestone.vietQrPayload?.trim() ||
    null;
  const qr = useMemo(() => (qrPayload ? safeQrSvgPath(qrPayload) : null), [qrPayload]);

  const remainingPositive = useMemo(() => {
    try {
      const dec = money(milestone.remainingAmount);
      return dec.isFinite() && dec.greaterThan(0);
    } catch {
      return false;
    }
  }, [milestone.remainingAmount]);

  const copyAmountValue = useMemo(
    () => canonicalPortalCopyAmount(milestone.remainingAmount, milestone.currency),
    [milestone.remainingAmount, milestone.currency],
  );

  const safePayUrl = safePortalHttpsUrl(milestone.paymentIntent?.paymentUrl ?? milestone.paymentUrl);
  const displayAccountNumber = milestone.paymentIntent?.virtualAccountNumber ?? bankAccount?.accountNumber ?? null;
  const isVirtualAccount = Boolean(milestone.paymentIntent?.virtualAccountNumber);
  const displayBankLabel = useMemo(() => {
    const intentBankCode = milestone.paymentIntent?.bankCode?.trim();
    if (isVirtualAccount && intentBankCode) return intentBankCode;
    if (bankAccount?.bankName && bankAccount.bankCode) {
      return `${bankAccount.bankName} (${bankAccount.bankCode})`;
    }
    return bankAccount?.bankName ?? bankAccount?.bankCode ?? intentBankCode ?? null;
  }, [bankAccount, isVirtualAccount, milestone.paymentIntent?.bankCode]);

  const accountCopyKey = `account:${milestone.milestoneId}`;
  const memoCopyKey = `memo:${milestone.milestoneId}`;
  const amountCopyKey = `amount:${milestone.milestoneId}`;
  const showTransferControls = milestone.billingStatus !== 'collected';

  return (
    <Card data-testid={`portal-payment-milestone-${milestone.milestoneId}`}>
      <CardContent className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="break-words text-sm font-semibold text-foreground">{milestone.name}</h3>
              <Badge
                variant={billingStatusVariant(milestone.billingStatus)}
                data-testid={`portal-payment-status-${milestone.milestoneId}`}
              >
                {t(`statuses.${milestone.billingStatus}`)}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {milestone.dueOn && <span>{t('dueOn', { date: f.date(milestone.dueOn) })}</span>}
              {milestone.invoiceRef && (
                <span>{t('invoiceRef', { ref: milestone.invoiceRef })}</span>
              )}
              {milestone.paymentIntent?.expiresAt && showTransferControls && (() => {
                const parsed = new Date(milestone.paymentIntent.expiresAt);
                if (Number.isNaN(parsed.getTime())) return null;
                return (
                  <span>
                    {t('intentExpiresOn', {
                      date: f.date(vietnamToday(parsed)),
                    })}
                  </span>
                );
              })()}
            </div>
          </div>
          <div className="text-right">
            <p className="text-xs text-muted-foreground">{t('remainingLabel')}</p>
            <MoneyText
              className="text-base font-semibold text-foreground"
              data-testid={`portal-payment-remaining-${milestone.milestoneId}`}
            >
              {f.money(milestone.remainingAmount, milestone.currency)}
            </MoneyText>
          </div>
        </div>

        <div className="grid gap-2 rounded-lg border border-border bg-muted/25 p-3 text-xs sm:grid-cols-3">
          <div>
            <p className="text-muted-foreground">{t('billedLabel')}</p>
            <MoneyText className="font-medium text-foreground">
              {f.money(milestone.billedAmount, milestone.currency)}
            </MoneyText>
          </div>
          <div>
            <p className="text-muted-foreground">{t('collectedLabel')}</p>
            <MoneyText className="font-medium text-foreground">
              {f.money(milestone.collectedAmount, milestone.currency)}
            </MoneyText>
          </div>
          <div>
            <p className="text-muted-foreground">{t('remainingLabel')}</p>
            <MoneyText className="font-medium text-foreground">
              {f.money(milestone.remainingAmount, milestone.currency)}
            </MoneyText>
          </div>
        </div>

        {showTransferControls && (
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
            {qr?.ok && (
              <div className="w-fit shrink-0 rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
                <svg
                  viewBox={qr.viewBox}
                  className="h-36 w-36"
                  role="img"
                  aria-label={t('qrAlt', { name: milestone.name })}
                  shapeRendering="crispEdges"
                  data-testid={`portal-payment-qr-${milestone.milestoneId}`}
                >
                  <path d={qr.d} fill="currentColor" />
                </svg>
              </div>
            )}

            <div className="min-w-0 flex-1 space-y-2.5">
              {displayBankLabel && (
                <p className="text-xs text-muted-foreground">
                  {t('bankLabel')}:{' '}
                  <span className="font-medium text-foreground">{displayBankLabel}</span>
                </p>
              )}

              {displayAccountNumber && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2">
                  <div className="min-w-0">
                    <p className="text-xs text-muted-foreground">
                      {isVirtualAccount ? t('virtualAccountLabel') : t('accountLabel')}
                    </p>
                    <CodeText
                      className="break-all text-sm font-medium text-foreground"
                      data-testid={`portal-payment-account-${milestone.milestoneId}`}
                    >
                      {displayAccountNumber}
                    </CodeText>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    data-testid={`portal-payment-copy-account-${milestone.milestoneId}`}
                    onClick={() => void onCopy(accountCopyKey, displayAccountNumber, 'account')}
                  >
                    <ProjectIcon name={copiedKey === accountCopyKey ? 'check' : 'template'} className="mr-1.5 size-4" />
                    {copiedKey === accountCopyKey ? t('copied') : t('copyAccount')}
                  </Button>
                </div>
              )}

              {milestone.vietQrMemo && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2">
                  <div className="min-w-0">
                    <p className="text-xs text-muted-foreground">{t('memoLabel')}</p>
                    <CodeText
                      className="break-all text-sm font-medium text-foreground"
                      data-testid={`portal-payment-memo-${milestone.milestoneId}`}
                    >
                      {milestone.vietQrMemo}
                    </CodeText>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    data-testid={`portal-payment-copy-memo-${milestone.milestoneId}`}
                    onClick={() => void onCopy(memoCopyKey, milestone.vietQrMemo ?? '', 'memo')}
                  >
                    <ProjectIcon name={copiedKey === memoCopyKey ? 'check' : 'template'} className="mr-1.5 size-4" />
                    {copiedKey === memoCopyKey ? t('copied') : t('copyMemo')}
                  </Button>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {remainingPositive && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    data-testid={`portal-payment-copy-amount-${milestone.milestoneId}`}
                    onClick={() => void onCopy(amountCopyKey, copyAmountValue, 'amount')}
                  >
                    <ProjectIcon name={copiedKey === amountCopyKey ? 'check' : 'template'} className="mr-1.5 size-4" />
                    {copiedKey === amountCopyKey ? t('copied') : t('copyAmount')}
                  </Button>
                )}

                {safePayUrl && (
                  <a
                    href={safePayUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerPolicy="no-referrer"
                    className={buttonVariants({ size: 'sm', variant: 'default', className: 'min-h-11 gap-1.5' })}
                    data-testid={`portal-payment-online-link-${milestone.milestoneId}`}
                  >
                    <span>{t('payOnlineBtn')}</span>
                    <ProjectIcon name="externalLink" className="size-4" />
                  </a>
                )}
              </div>

              {!qr?.ok && !safePayUrl && (
                <p className="text-xs text-muted-foreground" data-testid={`portal-payment-qr-unavailable-${milestone.milestoneId}`}>
                  {t('qrUnavailable')}
                </p>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function PortalPaymentStripCard({
  paymentStrip,
  copyImpl = defaultCopyToClipboard,
}: PortalPaymentStripCardProps) {
  const t = useTranslations('projects.portal.public.paymentStrip');
  const f = useFormat();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async (key: string, value: string, kind: 'account' | 'memo' | 'amount') => {
    if (!value) return;
    const ok = await copyImpl(value);
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    if (ok) {
      setCopiedKey(key);
      setLiveAnnouncement(
        kind === 'account'
          ? t('copiedAnnounceAccount')
          : kind === 'memo'
            ? t('copiedAnnounceMemo')
            : t('copiedAnnounceAmount'),
      );
      resetTimerRef.current = setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, 2500);
    } else {
      setLiveAnnouncement(t('copyFailed'));
    }
  };

  return (
    <section
      className="space-y-3"
      aria-label={t('sectionTitle')}
      data-testid="portal-payment-strip-section"
    >
      <div className="space-y-0.5">
        <h2 className="text-xs font-semibold text-muted-foreground">{t('sectionTitle')}</h2>
        <p className="text-xs text-muted-foreground">{t('sectionHint')}</p>
      </div>

      <p
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="portal-payment-copy-live"
      >
        {liveAnnouncement}
      </p>

      <div
        className="grid gap-3 rounded-lg border border-border bg-card p-4 sm:grid-cols-3"
        data-testid="portal-payment-strip-summary"
      >
        <div className="space-y-0.5">
          <p className="text-xs text-muted-foreground">{t('summaryBilled')}</p>
          <MoneyText className="text-sm font-semibold text-foreground">
            {f.money(paymentStrip.totalBilledAmount, paymentStrip.currency)}
          </MoneyText>
        </div>
        <div className="space-y-0.5">
          <p className="text-xs text-muted-foreground">{t('summaryCollected')}</p>
          <MoneyText className="text-sm font-semibold text-foreground">
            {f.money(paymentStrip.totalCollectedAmount, paymentStrip.currency)}
          </MoneyText>
        </div>
        <div className="space-y-0.5">
          <p className="text-xs text-muted-foreground">{t('summaryRemaining')}</p>
          <MoneyText className="text-sm font-semibold text-foreground">
            {f.money(paymentStrip.totalRemainingAmount, paymentStrip.currency)}
          </MoneyText>
        </div>
      </div>

      {paymentStrip.milestones.length === 0 ? (
        <p className="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground" data-testid="portal-payment-strip-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="space-y-3">
          {paymentStrip.milestones.map((milestone) => (
            <PortalPaymentMilestoneCard
              key={milestone.milestoneId}
              milestone={milestone}
              bankAccount={paymentStrip.bankAccount}
              copiedKey={copiedKey}
              onCopy={handleCopy}
            />
          ))}
        </div>
      )}
    </section>
  );
}
