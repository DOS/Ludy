// SPDX-License-Identifier: AGPL-3.0-only
// 5-line CFO Flash Report snapshot card (Wave 33-2, Refs #13539, #13401).
// Displays deterministic decimal-string amounts in the org book currency via formatMoney / <MoneyText>,
// explicit missing-data states when sources are missing, an optional metered AI advisory note with
// deterministic fallback badges per aiState (<CoworkerAttribution>, ZERO "Hỏi Ly" chat buttons per
// DESIGN.md 1.1), and an accessible copy-to-clipboard plain text button with sibling role="status".
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { FinanceCfoFlashDraftOut } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import {
  buildCfoFlashCopyText,
  cfoHardBlockerCountFromLine5,
  closingDossierRiskBadgeVariant,
  formatPeriodOptionLabel,
  nextAnnouncementMessage,
  normalizeCfoRiskBand,
} from '../../lib/cfo-dossier.ts';
import { copyText } from '../../lib/document-request-link.ts';
import { formatMoney } from '../../lib/format.ts';
import { orpc } from '../../lib/api.ts';
import { closeMonths, defaultCloseMonth } from '../../lib/month-close.ts';
import { shortSha256 } from '../../lib/month-end-hub.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../../lib/stream-hook.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { CardSkeleton, LoadError, MoneyText } from '../ui.tsx';

function CopyIcon({ copied }: { copied: boolean }) {
  if (copied) {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        className="size-4 shrink-0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="size-4 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="5.5" y="5.5" width="7" height="8" rx="1.25" />
      <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v6.5A1.5 1.5 0 0 0 4 12h1.5" />
    </svg>
  );
}

function aiBadgeKey(aiState: FinanceCfoFlashDraftOut['aiState']): string {
  switch (aiState) {
    case 'used':
      return 'ai.badgeUsed';
    case 'off':
      return 'ai.badgeOff';
    case 'busy':
      return 'ai.badgeBusy';
    case 'budget':
      return 'ai.badgeBudget';
    case 'failed':
      return 'ai.badgeFailed';
    default:
      return 'ai.badgeFallback';
  }
}

export interface CfoFlashReportCardContentProps {
  draft: FinanceCfoFlashDraftOut;
  period: string;
  periods: readonly string[];
  onPeriodChange: (period: string) => void;
  fallbackCurrency?: string | undefined;
  copyStatus?: 'idle' | 'copied' | 'failed' | undefined;
  copyAnnouncement?: string | undefined;
  onCopy?: (() => void) | undefined;
  className?: string | undefined;
}

export function CfoFlashReportCardContent({
  draft,
  period,
  periods,
  onPeriodChange,
  fallbackCurrency,
  copyStatus = 'idle',
  copyAnnouncement = '',
  onCopy,
  className,
}: CfoFlashReportCardContentProps) {
  const t = useTranslations('financeCfoFlash');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const periodSelectId = useId();
  const headingId = useId();

  const currency = (draft.currency || fallbackCurrency || 'VND').trim().toUpperCase() || 'VND';
  const fmt = (raw: string) => formatMoney(raw, locale, currency);
  const missingLabel = t('missingData');
  const line5 = draft.lines[4] ?? '';
  const riskBand = normalizeCfoRiskBand(line5);
  const hardBlockers = cfoHardBlockerCountFromLine5(line5);
  const aiUsed = draft.aiState === 'used' && !draft.aiFallback;
  const riskLabel =
    riskBand === 'low_risk'
      ? t('risk.low_risk')
      : riskBand === 'needs_review'
        ? t('risk.needs_review')
        : riskBand === 'high_risk'
          ? t('risk.high_risk')
          : riskBand === 'no_data'
            ? t('risk.no_data')
            : missingLabel;

  const copyBtnLabel =
    copyStatus === 'copied'
      ? t('copy.copied')
      : copyStatus === 'failed'
        ? t('copy.failed')
        : t('copy.button');

  return (
    <article
      aria-labelledby={headingId}
      className={cn('min-w-0', className)}
      data-testid="cfo-flash-report-card"
    >
      <Card padding="md" className="min-w-0 gap-4 sm:p-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={headingId} className="text-base font-semibold text-foreground">
                {t('title')}
              </h2>
              <Badge variant="proposal" data-testid="cfo-flash-draft-badge">
                {t('draftBadge')}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{t('subtitle', { currency })}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor={periodSelectId}
              className="text-xs font-medium whitespace-nowrap text-subtle-foreground"
            >
              {t('periodLabel')}
            </label>
            <NativeSelect
              id={periodSelectId}
              value={period}
              onChange={(e) => onPeriodChange(e.target.value)}
              className="w-32 text-xs [&_select]:min-h-11"
              data-testid="cfo-flash-period-select"
            >
              {periods.map((item) => (
                <NativeSelectOption key={item} value={item}>
                  {formatPeriodOptionLabel(item)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </header>

        <ol className="divide-y divide-border rounded-lg border border-border bg-background/60">
          <li
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3.5 py-2.5 text-sm"
            data-testid="cfo-flash-line-1"
          >
            <span className="text-muted-foreground">
              1. {t('lines.revenue', { period: draft.period })}
            </span>
            {draft.normalizedAmounts.revenue !== null ? (
              <MoneyText className="font-medium text-foreground">
                {fmt(draft.normalizedAmounts.revenue)}
              </MoneyText>
            ) : (
              <span className="text-xs text-muted-foreground" data-testid="cfo-flash-missing-revenue">
                {missingLabel}
              </span>
            )}
          </li>

          <li
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3.5 py-2.5 text-sm"
            data-testid="cfo-flash-line-2"
          >
            <span className="text-muted-foreground">2. {t('lines.estimatedProfit')}</span>
            {draft.normalizedAmounts.estimatedProfit !== null ? (
              <MoneyText className="font-medium text-foreground">
                {fmt(draft.normalizedAmounts.estimatedProfit)}
              </MoneyText>
            ) : (
              <span className="text-xs text-muted-foreground" data-testid="cfo-flash-missing-profit">
                {missingLabel}
              </span>
            )}
          </li>

          <li
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3.5 py-2.5 text-sm"
            data-testid="cfo-flash-line-3"
          >
            <span className="text-muted-foreground">3. {t('lines.cashBalance')}</span>
            {draft.normalizedAmounts.cashBalance !== null ? (
              <MoneyText className="font-medium text-foreground">
                {fmt(draft.normalizedAmounts.cashBalance)}
              </MoneyText>
            ) : (
              <span className="text-xs text-muted-foreground" data-testid="cfo-flash-missing-cash">
                {missingLabel}
              </span>
            )}
          </li>

          <li
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3.5 py-2.5 text-sm"
            data-testid="cfo-flash-line-4"
          >
            <span className="text-muted-foreground">4. {t('lines.debt')}</span>
            {draft.normalizedAmounts.receivables === null &&
            draft.normalizedAmounts.payables === null ? (
              <span className="text-xs text-muted-foreground" data-testid="cfo-flash-missing-debt">
                {missingLabel}
              </span>
            ) : (
              <span className="flex flex-wrap items-baseline justify-end gap-x-3 gap-y-0.5 text-right text-xs sm:text-sm">
                <span>
                  <span className="text-muted-foreground">{t('lines.receivablesShort')}: </span>
                  {draft.normalizedAmounts.receivables !== null ? (
                    <MoneyText className="font-medium text-foreground">
                      {fmt(draft.normalizedAmounts.receivables)}
                    </MoneyText>
                  ) : (
                    <span className="text-muted-foreground">{missingLabel}</span>
                  )}
                </span>
                <span>
                  <span className="text-muted-foreground">{t('lines.payablesShort')}: </span>
                  {draft.normalizedAmounts.payables !== null ? (
                    <MoneyText className="font-medium text-foreground">
                      {fmt(draft.normalizedAmounts.payables)}
                    </MoneyText>
                  ) : (
                    <span className="text-muted-foreground">{missingLabel}</span>
                  )}
                </span>
                {draft.normalizedAmounts.netWorkingDebt !== null && (
                  <span>
                    <span className="text-muted-foreground">{t('lines.netShort')}: </span>
                    <MoneyText className="font-medium text-foreground">
                      {fmt(draft.normalizedAmounts.netWorkingDebt)}
                    </MoneyText>
                  </span>
                )}
              </span>
            )}
          </li>

          <li
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3.5 py-2.5 text-sm"
            data-testid="cfo-flash-line-5"
          >
            <span className="text-muted-foreground">5. {t('lines.taxAndAudit')}</span>
            <span className="flex flex-wrap items-center justify-end gap-2">
              {draft.normalizedAmounts.taxPayable !== null ? (
                <MoneyText className="font-medium text-foreground">
                  {fmt(draft.normalizedAmounts.taxPayable)}
                </MoneyText>
              ) : (
                <span className="text-xs text-muted-foreground" data-testid="cfo-flash-missing-tax">
                  {missingLabel}
                </span>
              )}
              <Badge
                variant={closingDossierRiskBadgeVariant(riskBand)}
                data-testid="cfo-flash-risk-badge"
              >
                {riskLabel}
              </Badge>
              {hardBlockers > 0 && (
                <Badge variant="destructive" data-testid="cfo-flash-hard-blockers">
                  {t('risk.hardBlockers', { count: String(hardBlockers) })}
                </Badge>
              )}
            </span>
          </li>
        </ol>

        {draft.aiNote && (
          <ProposalSurface
            as="section"
            proposed={aiUsed}
            className="space-y-2 p-3.5"
            data-testid="cfo-flash-ai-note"
            data-ai-state={draft.aiState}
          >
            <CoworkerAttribution
              coworker="finance"
              titleAs="span"
              badgeLabel={t(aiBadgeKey(draft.aiState) as 'ai.badgeUsed')}
              badgeVariant={aiUsed ? 'proposal' : 'secondary'}
              badgeTestId="cfo-flash-ai-badge"
            />
            <p className="text-xs leading-relaxed text-foreground sm:text-sm">{draft.aiNote}</p>
          </ProposalSurface>
        )}

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3">
          <div className="min-w-0 space-y-0.5 text-xs text-muted-foreground">
            <p>{t('approvalNotice')}</p>
            <p className="font-mono" data-testid="cfo-flash-sha256">
              SHA-256: {shortSha256(draft.payloadSha256)}
            </p>
          </div>

          <div className="relative flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 gap-2 px-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t('copy.ariaLabel', { period: draft.period })}
              data-copied={copyStatus === 'copied' ? '' : undefined}
              data-failed={copyStatus === 'failed' ? '' : undefined}
              onClick={onCopy}
              data-testid="cfo-flash-copy-btn"
            >
              <CopyIcon copied={copyStatus === 'copied'} />
              <span>{copyBtnLabel}</span>
            </Button>
            <span
              role="status"
              aria-live="polite"
              data-testid="cfo-flash-copy-status"
              className={cn(
                'text-xs transition-opacity motion-reduce:transition-none',
                copyStatus === 'failed' ? 'text-destructive' : 'text-success',
                copyAnnouncement ? 'opacity-100' : 'opacity-0',
              )}
            >
              {copyAnnouncement}
            </span>
          </div>
        </footer>
      </Card>
    </article>
  );
}

export function CfoFlashReportCard({
  legalEntityId,
  ready = true,
  defaultCurrency = 'VND',
  initialPeriod,
  className,
}: {
  legalEntityId?: string | undefined;
  ready?: boolean;
  defaultCurrency?: string;
  initialPeriod?: string | undefined;
  className?: string | undefined;
}) {
  const t = useTranslations('financeCfoFlash');
  const headingId = useId();
  const periodSelectId = useId();
  const today = useMemo(() => new Date(), []);
  const periods = useMemo(() => closeMonths(today), [today]);
  const [period, setPeriod] = useState<string>(() => initialPeriod ?? defaultCloseMonth(today));
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copyAnnouncement, setCopyAnnouncement] = useState('');
  const lastMessageRef = useRef('');
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const input = {
    period,
    ...(legalEntityId ? { legalEntityId } : {}),
    includeAiNote: true,
  };

  const live = useStreamLive();
  const query = useQuery({
    ...orpc.financeCfoFlash.draft.queryOptions({ input }),
    enabled: ready,
    staleTime: 60_000,
    refetchInterval: pollEvery(live, SAFETY_POLL_MS),
  });

  const handleCopy = async () => {
    if (!query.data) return;
    const text = buildCfoFlashCopyText(query.data);
    const ok = await copyText(text, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
    });
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    const baseMsg = ok ? t('copy.copied') : t('copy.failed');
    const nextMsg = nextAnnouncementMessage(baseMsg, lastMessageRef.current);
    lastMessageRef.current = baseMsg;
    setCopyStatus(ok ? 'copied' : 'failed');
    setCopyAnnouncement(nextMsg);
    resetTimerRef.current = setTimeout(() => {
      setCopyStatus('idle');
      setCopyAnnouncement('');
    }, 2200);
  };

  if (query.isError || !query.data) {
    return (
      <article
        aria-labelledby={headingId}
        className={cn('min-w-0', className)}
        data-testid="cfo-flash-report-card"
      >
        <Card padding="md" className="min-w-0 gap-4 sm:p-5">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id={headingId} className="text-base font-semibold text-foreground">
                  {t('title')}
                </h2>
                <Badge variant="proposal" data-testid="cfo-flash-draft-badge">
                  {t('draftBadge')}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('subtitle', { currency: defaultCurrency })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label
                htmlFor={periodSelectId}
                className="text-xs font-medium whitespace-nowrap text-subtle-foreground"
              >
                {t('periodLabel')}
              </label>
              <NativeSelect
                id={periodSelectId}
                value={period}
                onChange={(e) => setPeriod(e.target.value)}
                className="w-32 text-xs [&_select]:min-h-11"
                data-testid="cfo-flash-period-select"
              >
                {periods.map((item) => (
                  <NativeSelectOption key={item} value={item}>
                    {formatPeriodOptionLabel(item)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </header>
          {query.isError ? (
            <LoadError
              error={query.error}
              refetch={query.refetch}
              isFetching={query.isFetching}
            />
          ) : (
            <CardSkeleton className="min-h-[180px]" />
          )}
        </Card>
      </article>
    );
  }

  return (
    <CfoFlashReportCardContent
      draft={query.data}
      period={period}
      periods={periods}
      onPeriodChange={setPeriod}
      fallbackCurrency={defaultCurrency}
      copyStatus={copyStatus}
      copyAnnouncement={copyAnnouncement}
      onCopy={() => {
        void handleCopy();
      }}
      {...(className !== undefined ? { className } : {})}
    />
  );
}
