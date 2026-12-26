// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 17 Package BJ / Slice 72 (#8326): renewal and recurring fee calendar on the Receivables tab.
// Groups renewals, VietQR deposits and installments by month or quarter with per-currency totals,
// 1-tap copy of Zalo/SMS reminders (a person sends them), a deterministic plan to copy, and an
// optional Vy summary. The Vy part renders only when the container passes `vy`, so the calendar
// (and the receivables view) works fully with AI off and without a query client.
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  COWORKER_ROSTER,
  type SignInstallmentPortfolioItem,
  type SignObligationRenewalListItem,
  type SignRadarDepositItem,
  type SignRenewalBriefResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { AiActionButton } from '../ai-action-button.tsx';
import { Empty, ErrorText, TableSkeleton } from '../ui.tsx';
import type { AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import type { OverdueBankProfile } from '../../lib/sign-overdue-followup.ts';
import { formatOverdueMoney, formatYmdDisplay } from '../../lib/sign-overdue-followup.ts';
import {
  RENEWAL_CALENDAR_SOURCE_LIMIT,
  buildRenewalCalendar,
  buildRenewalPlanText,
  buildRenewalSmsReminder,
  buildRenewalZaloReminder,
  formatCalendarGroupLabel,
  formatCurrencyTotals,
  type RenewalCalendarLocale,
  type RenewalCalendarMode,
  type RenewalCalendarRow,
} from '../../lib/sign-renewal-calendar.ts';
import {
  downloadRenewalCalendarIcs,
  downloadRenewalRegisterCsv,
  summarizeRenewalExportScope,
} from '../../lib/sign-renewal-export.ts';
import { buildExpiryAlertDigest } from '../../features/sign/expiry-alert-digest.ts';
import { toast } from '../../lib/toast.ts';
import { ExpiryAlertDigestDrawer } from './expiry-alert-digest-drawer.tsx';
import { RenewalQuickActions } from './renewal-quick-actions.tsx';

/** Rows shown per period before "show more". */
export const RENEWAL_CALENDAR_ROWS_PER_GROUP = 6;
/** Periods shown before "show more periods". */
export const RENEWAL_CALENDAR_GROUPS_SHOWN = 6;

export interface SignRenewalCalendarVy {
  aiStatus: AiAvailabilityStatus;
  pending: boolean;
  result: SignRenewalBriefResult | null;
  onRequest: () => void;
}

export interface SignRenewalCalendarProps {
  slug?: string | undefined;
  renewals?: readonly SignObligationRenewalListItem[] | null | undefined;
  deposits?: readonly SignRadarDepositItem[] | null | undefined;
  installments?: readonly SignInstallmentPortfolioItem[] | null | undefined;
  bankProfile?: OverdueBankProfile | null | undefined;
  todayYmd: string;
  isLoading?: boolean | undefined;
  isError?: boolean | undefined;
  errorText?: string | undefined;
  /** The renewals list failed while installments loaded: the calendar still shows the payments. */
  renewalsError?: boolean | undefined;
  /** The installment list failed while renewals loaded: the calendar still shows renewals and deposits (#8400). */
  installmentsError?: boolean | undefined;
  /** A loader hit its row limit, so later rows may be missing: said on screen and in the copied plan. */
  truncated?: boolean | undefined;
  initialMode?: RenewalCalendarMode | undefined;
  vy?: SignRenewalCalendarVy | undefined;
  canCreateFollowupFor?: ((item: SignObligationRenewalListItem['envelope']) => boolean) | undefined;
  onRenew?: ((entry: SignObligationRenewalListItem) => void) | undefined;
  onAddendum?: ((entry: SignObligationRenewalListItem) => void) | undefined;
}

async function copyTextSafe(text: string, successMessage: string, errorMessage: string): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      toast(errorMessage, 'error');
      return;
    }
    await navigator.clipboard.writeText(text);
    toast(successMessage, 'success');
  } catch {
    toast(errorMessage, 'error');
  }
}

function kindBadgeVariant(row: RenewalCalendarRow): 'warning' | 'secondary' | 'outline' {
  if (row.kind === 'renewal') return 'warning';
  if (row.kind === 'deposit') return 'outline';
  return 'secondary';
}

export function SignRenewalCalendar({
  slug,
  renewals,
  deposits,
  installments,
  bankProfile,
  todayYmd,
  isLoading = false,
  isError = false,
  errorText,
  renewalsError = false,
  installmentsError = false,
  truncated = false,
  initialMode = 'month',
  vy,
  canCreateFollowupFor,
  onRenew,
  onAddendum,
}: SignRenewalCalendarProps) {
  const t = useTranslations('sign.renewalCalendar');
  const tDigest = useTranslations('sign.expiryAlertDigest');
  const localeRaw = useLocale();
  const locale: RenewalCalendarLocale = localeRaw === 'en' ? 'en' : 'vi';
  const [mode, setMode] = useState<RenewalCalendarMode>(initialMode);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [showAllGroups, setShowAllGroups] = useState(false);
  const [expiryDigestOpen, setExpiryDigestOpen] = useState(false);

  const calendar = useMemo(
    () => buildRenewalCalendar({ renewals, deposits, installments, todayYmd, mode }),
    [renewals, deposits, installments, todayYmd, mode],
  );

  const renewalByEnvelopeId = useMemo(() => {
    const map = new Map<string, SignObligationRenewalListItem>();
    for (const entry of renewals ?? []) {
      map.set(entry.envelope.id, entry);
    }
    return map;
  }, [renewals]);

  const exportScope = useMemo(() => summarizeRenewalExportScope(renewals, todayYmd), [renewals, todayYmd]);
  const expiryDigestCount = useMemo(
    () => buildExpiryAlertDigest(renewals, { todayYmd }).totalCount,
    [renewals, todayYmd],
  );
  const renewalsAtSourceCap = (renewals?.length ?? 0) >= RENEWAL_CALENDAR_SOURCE_LIMIT;

  const handleExportCsv = () => {
    const res = downloadRenewalRegisterCsv(renewals, { locale, todayYmd });
    if (res.ok) {
      toast(
        renewalsAtSourceCap
          ? t('exportCsvTruncatedSuccess', { limit: String(RENEWAL_CALENDAR_SOURCE_LIMIT) })
          : t('exportCsvSuccess'),
        'success',
      );
    } else {
      toast(t('exportError'), 'error');
    }
  };

  const handleExportIcs = () => {
    const res = downloadRenewalCalendarIcs(renewals, { locale, todayYmd });
    if (res.ok) {
      toast(
        renewalsAtSourceCap
          ? t('exportIcsTruncatedSuccess', { limit: String(RENEWAL_CALENDAR_SOURCE_LIMIT) })
          : t('exportIcsSuccess'),
        'success',
      );
    } else {
      toast(t('exportError'), 'error');
    }
  };

  const planText = useMemo(
    () =>
      buildRenewalPlanText(calendar, locale, {
        renewalsMissing: renewalsError,
        installmentsMissing: installmentsError,
        truncated,
      }),
    [calendar, locale, renewalsError, installmentsError, truncated],
  );
  const visibleGroups = showAllGroups
    ? calendar.groups
    : calendar.groups.slice(0, RENEWAL_CALENDAR_GROUPS_SHOWN);
  const hiddenGroupCount = calendar.groups.length - visibleGroups.length;
  const noneText = t('totalNone');

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const kindLabel = (row: RenewalCalendarRow): string => {
    if (row.kind === 'renewal') {
      return row.dateKind === 'notice' ? t('kindRenewalNotice') : t('kindRenewalExpiry');
    }
    return row.kind === 'deposit' ? t('kindDeposit') : t('kindInstallment');
  };

  const relativeLabel = (row: RenewalCalendarRow): string => {
    if (row.daysUntil === 0) return t('dueToday');
    if (row.daysUntil > 0) return t('daysLeft', { days: row.daysUntil });
    return t('daysPast', { days: -row.daysUntil });
  };

  const rowTitle = (row: RenewalCalendarRow): string =>
    row.label ? `${row.envelopeTitle} (${row.label})` : row.envelopeTitle;

  const modeOptions: ReadonlyArray<{ key: RenewalCalendarMode; label: string }> = [
    { key: 'month', label: t('modeMonth') },
    { key: 'quarter', label: t('modeQuarter') },
  ];

  const coworkerName = COWORKER_ROSTER.gm;
  const vyLines = vy?.result?.lines ?? [];
  const vyNote =
    vy?.result?.source === 'ai'
      ? t('vyDraftNote')
      : vy?.result?.ai === 'off'
        ? t('vyOffNote')
        : t('vyFallbackNote');

  return (
    <Card data-testid="sign-renewal-calendar" className="min-w-0">
      <CardHeader className="flex flex-col gap-2 pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-sm font-semibold">
              <h2 className="text-sm font-semibold">{t('heading')}</h2>
            </CardTitle>
            <Badge variant="outline" data-testid="sign-renewal-calendar-plan-scope">
              {t('visiblePlanScopeBadge')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('description')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('modeGroupLabel')}
            data-testid="sign-renewal-calendar-mode"
            className="flex items-center gap-1 rounded-md border border-border p-0.5"
          >
            {modeOptions.map((option) => (
              <Button
                key={option.key}
                type="button"
                size="sm"
                variant={mode === option.key ? 'secondary' : 'ghost'}
                className="min-h-11 px-3 text-xs"
                aria-pressed={mode === option.key}
                data-testid={`sign-renewal-calendar-mode-${option.key}`}
                onClick={() => {
                  setMode(option.key);
                  setExpandedGroups(new Set());
                  setShowAllGroups(false);
                }}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 text-xs"
            data-testid="sign-renewal-calendar-expiry-digest-btn"
            disabled={isLoading || isError || renewalsError}
            onClick={() => setExpiryDigestOpen(true)}
          >
            {expiryDigestCount > 0
              ? tDigest('openButtonWithCount', { count: String(expiryDigestCount) })
              : tDigest('openButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 text-xs"
            data-testid="sign-renewal-calendar-copy-plan"
            disabled={isLoading || isError || calendar.groups.length === 0}
            onClick={() => void copyTextSafe(planText, t('copyPlanSuccess'), t('copyError'))}
          >
            {t('copyPlanButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 text-xs"
            data-testid="sign-renewal-calendar-export-csv"
            disabled={isLoading || isError || exportScope.exportableCount === 0}
            onClick={handleExportCsv}
          >
            {t('exportCsvButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 text-xs"
            data-testid="sign-renewal-calendar-export-ics"
            disabled={isLoading || isError || exportScope.icsEventCount === 0}
            onClick={handleExportIcs}
          >
            {t('exportIcsButton')}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="min-w-0 space-y-3">
        {isLoading ? (
          <div data-testid="sign-renewal-calendar-loading">
            <TableSkeleton columns={3} rows={3} />
          </div>
        ) : isError ? (
          <ErrorText>
            <span data-testid="sign-renewal-calendar-error">{errorText ?? t('loadError')}</span>
          </ErrorText>
        ) : (
          <>
            {renewalsError ? (
              <Alert data-testid="sign-renewal-calendar-renewals-error">
                <AlertDescription className="text-xs">{t('renewalsPartialError')}</AlertDescription>
              </Alert>
            ) : null}
            {installmentsError ? (
              <Alert data-testid="sign-renewal-calendar-installments-error">
                <AlertDescription className="text-xs">{t('installmentsPartialError')}</AlertDescription>
              </Alert>
            ) : null}
            {truncated ? (
              <Alert data-testid="sign-renewal-calendar-truncated">
                <AlertDescription className="text-xs">{t('truncatedNote')}</AlertDescription>
              </Alert>
            ) : null}

            {calendar.groups.length === 0 ? (
              <div data-testid="sign-renewal-calendar-empty">
                <Empty compact title={t('emptyTitle')} hint={t('emptyHint')} />
              </div>
            ) : (
              <div className="space-y-3">
                {visibleGroups.map((group) => {
                  const expanded = expandedGroups.has(group.key);
                  const rows = expanded
                    ? group.rows
                    : group.rows.slice(0, RENEWAL_CALENDAR_ROWS_PER_GROUP);
                  const hiddenRows = group.rows.length - rows.length;
                  const groupLabel = formatCalendarGroupLabel(group, mode, locale);
                  const headingId = `sign-renewal-calendar-group-${group.key}`;
                  return (
                    <section
                      key={group.key}
                      aria-labelledby={headingId}
                      data-testid={`sign-renewal-calendar-group-${group.key}`}
                      className="min-w-0 rounded-md border border-border"
                    >
                      <div className="flex flex-col gap-1 border-b border-border bg-muted/30 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 id={headingId} className="text-sm font-semibold text-foreground">
                            {groupLabel}
                          </h3>
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {t('groupCounts', {
                              renewals: group.renewalCount,
                              payments: group.paymentCount,
                            })}
                          </span>
                        </div>
                        <div className="flex flex-col gap-0.5 text-xs sm:items-end">
                          <span
                            className="font-mono font-medium tabular-nums text-foreground"
                            data-testid={`sign-renewal-calendar-due-total-${group.key}`}
                          >
                            {t('dueTotalLabel', {
                              total: formatCurrencyTotals(group.dueTotals, locale, noneText),
                            })}
                          </span>
                          {group.awaitingCheckCount > 0 ? (
                            <span
                              className="font-mono tabular-nums text-muted-foreground"
                              data-testid={`sign-renewal-calendar-awaiting-total-${group.key}`}
                            >
                              {t('awaitingCheckTotalLabel', {
                                total: formatCurrencyTotals(group.awaitingCheckTotals, locale, noneText),
                              })}
                            </span>
                          ) : null}
                          <span
                            className="font-mono tabular-nums text-muted-foreground"
                            data-testid={`sign-renewal-calendar-renewal-total-${group.key}`}
                          >
                            {t('renewalValueLabel', {
                              total: formatCurrencyTotals(group.renewalValueTotals, locale, noneText),
                            })}
                          </span>
                        </div>
                      </div>

                      {group.missingAmountCount > 0 || group.negativeAmountCount > 0 ? (
                        <div className="space-y-0.5 px-3 pt-2 text-xs text-muted-foreground">
                          {group.missingAmountCount > 0 ? (
                            <p data-testid={`sign-renewal-calendar-missing-${group.key}`}>
                              {t('missingAmountNote', { count: group.missingAmountCount })}
                            </p>
                          ) : null}
                          {group.negativeAmountCount > 0 ? (
                            <p data-testid={`sign-renewal-calendar-negative-${group.key}`}>
                              {t('negativeAmountNote', { count: group.negativeAmountCount })}
                            </p>
                          ) : null}
                        </div>
                      ) : null}

                      <ul className="divide-y divide-border px-3">
                        {rows.map((row) => (
                          <li
                            key={row.id}
                            data-testid={`sign-renewal-calendar-row-${row.id}`}
                            className="flex min-w-0 flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-xs font-medium tabular-nums text-foreground">
                                  {formatYmdDisplay(row.date)}
                                </span>
                                <Badge variant={kindBadgeVariant(row)}>{kindLabel(row)}</Badge>
                                {row.kind === 'renewal' && row.autoRenew ? (
                                  <Badge variant="outline">{t('autoRenewBadge')}</Badge>
                                ) : null}
                                {row.awaitingCheck ? (
                                  <Badge variant="outline">{t('awaitingCheckBadge')}</Badge>
                                ) : null}
                                {row.awaitingAccountingMatch ? (
                                  <span
                                    className="text-xs text-muted-foreground"
                                    data-testid={`sign-renewal-calendar-accounting-match-${row.id}`}
                                  >
                                    {t('awaitingAccountingMatchLabel')}
                                  </span>
                                ) : null}
                                <span className="text-xs tabular-nums text-muted-foreground">
                                  {relativeLabel(row)}
                                </span>
                              </div>
                              {slug ? (
                                <Link
                                  to="/$slug/sign/envelopes/$id"
                                  params={{ slug, id: row.envelopeId }}
                                  aria-label={t('openContractLabel', { title: row.envelopeTitle })}
                                  className="inline-flex min-h-11 items-center break-words text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                                >
                                  {row.envelopeTitle}
                                </Link>
                              ) : (
                                <p className="break-words text-sm font-medium text-foreground">{row.envelopeTitle}</p>
                              )}
                              {row.counterpartyName || row.label ? (
                                <p className="break-words text-xs text-muted-foreground">
                                  {[row.counterpartyName, row.label].filter(Boolean).join(' · ')}
                                </p>
                              ) : null}
                              {row.awaitingCheck ? (
                                <p
                                  className="break-words text-xs text-muted-foreground"
                                  data-testid={`sign-renewal-calendar-awaiting-${row.id}`}
                                >
                                  {t('awaitingCheckHint')}
                                </p>
                              ) : null}
                            </div>
                            <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">
                              {row.amount === null ? (
                                <span className="text-xs text-muted-foreground">{t('noAmount')}</span>
                              ) : (
                                <span className="whitespace-nowrap font-mono text-sm font-medium tabular-nums text-foreground">
                                  {formatOverdueMoney(row.amount, row.currency, locale)}
                                </span>
                              )}
                              {row.awaitingCheck ? null : (
                                <>
                                  {row.kind === 'renewal' && (onRenew || onAddendum)
                                    ? (() => {
                                        const renewalEntry = renewalByEnvelopeId.get(row.envelopeId);
                                        if (
                                          !renewalEntry ||
                                          (canCreateFollowupFor && !canCreateFollowupFor(renewalEntry.envelope))
                                        ) {
                                          return null;
                                        }
                                        return (
                                          <RenewalQuickActions
                                            entry={renewalEntry}
                                            onRenew={onRenew}
                                            onAddendum={onAddendum}
                                          />
                                        );
                                      })()
                                    : null}
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    className="min-h-11 text-xs"
                                    data-testid={`sign-renewal-calendar-copy-zalo-${row.id}`}
                                    aria-label={t('copyZaloRowLabel', { title: rowTitle(row) })}
                                    onClick={() =>
                                      void copyTextSafe(
                                        buildRenewalZaloReminder(row, bankProfile, locale),
                                        t('copyZaloSuccess'),
                                        t('copyError'),
                                      )
                                    }
                                  >
                                    {t('copyZaloButton')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="min-h-11 text-xs"
                                    data-testid={`sign-renewal-calendar-copy-sms-${row.id}`}
                                    aria-label={t('copySmsRowLabel', { title: rowTitle(row) })}
                                    onClick={() =>
                                      void copyTextSafe(
                                        buildRenewalSmsReminder(row, bankProfile, locale),
                                        t('copySmsSuccess'),
                                        t('copyError'),
                                      )
                                    }
                                  >
                                    {t('copySmsButton')}
                                  </Button>
                                </>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>

                      {group.rows.length > RENEWAL_CALENDAR_ROWS_PER_GROUP ? (
                        <div className="border-t border-border px-3 py-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11 text-xs"
                            aria-expanded={expanded}
                            data-testid={`sign-renewal-calendar-more-${group.key}`}
                            onClick={() => toggleGroup(group.key)}
                          >
                            {expanded
                              ? t('showLessRows')
                              : t('showMoreRows', { count: String(hiddenRows) })}
                          </Button>
                        </div>
                      ) : null}
                    </section>
                  );
                })}

                {calendar.groups.length > RENEWAL_CALENDAR_GROUPS_SHOWN ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 text-xs"
                    aria-expanded={showAllGroups}
                    data-testid="sign-renewal-calendar-more-groups"
                    onClick={() => setShowAllGroups((prev) => !prev)}
                  >
                    {showAllGroups
                      ? t('showFewerGroups')
                      : t('showMoreGroups', { count: hiddenGroupCount })}
                  </Button>
                ) : null}
              </div>
            )}

            {calendar.earlierCount > 0 || calendar.undatedCount > 0 ? (
              <div className="space-y-0.5 text-xs text-muted-foreground">
                {calendar.earlierCount > 0 ? (
                  <p data-testid="sign-renewal-calendar-earlier-note">
                    {t('earlierNote', { count: calendar.earlierCount })}
                  </p>
                ) : null}
                {calendar.undatedCount > 0 ? (
                  <p data-testid="sign-renewal-calendar-undated-note">
                    {t('undatedNote', { count: calendar.undatedCount })}
                  </p>
                ) : null}
              </div>
            ) : null}

            <p className="text-xs text-muted-foreground">{t('copyOnlyHint')}</p>
            <div className="space-y-0.5 text-xs text-muted-foreground">
              <p data-testid="sign-renewal-calendar-export-confidential-default">
                {t('exportConfidentialDefaultNote')}
              </p>
              {exportScope.excludedConfidentialCount > 0 ? (
                <p data-testid="sign-renewal-calendar-export-confidential-excluded">
                  {t('exportConfidentialExcludedNote', { count: exportScope.excludedConfidentialCount })}
                </p>
              ) : null}
              {renewalsAtSourceCap ? (
                <p data-testid="sign-renewal-calendar-export-truncated-note">
                  {t('exportTruncatedNote', { limit: String(RENEWAL_CALENDAR_SOURCE_LIMIT) })}
                </p>
              ) : null}
            </div>

            {vy ? (
              <div
                data-testid="sign-renewal-calendar-vy"
                className="space-y-2 rounded-md border border-border bg-muted/20 p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <AiActionButton
                    type="button"
                    size="sm"
                    variant="secondary"
                    aiModule="sign"
                    className="min-h-11 text-xs"
                    loading={vy.pending}
                    disabled={vy.pending}
                    data-testid="sign-renewal-calendar-vy-btn"
                    onClick={vy.onRequest}
                  >
                    {t('vyButton', { name: coworkerName })}
                  </AiActionButton>
                  <Badge variant="outline" data-testid="sign-renewal-calendar-vy-scope-badge">
                    {t('vyOrgScopeBadge')}
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground" data-testid="sign-renewal-calendar-vy-scope">
                  {t('vyScopeNote', { name: coworkerName })}
                </p>
                {vy.aiStatus === 'off' ? (
                  <p className="text-xs text-muted-foreground" data-testid="sign-renewal-calendar-vy-off">
                    {t('vyAiOffHint')}
                  </p>
                ) : null}
                <div aria-live="polite">
                  {vyLines.length > 0 ? (
                    <div className="space-y-1.5" data-testid="sign-renewal-calendar-vy-result">
                      <p className="text-xs font-medium text-foreground">
                        {t('vyResultTitle', { name: coworkerName })}
                      </p>
                      <ul className="list-disc space-y-0.5 pl-5 text-xs text-foreground">
                        {vyLines.map((line, index) => (
                          <li key={`${String(index)}-${line}`} className="break-words">
                            {line}
                          </li>
                        ))}
                      </ul>
                      <p className="text-xs text-muted-foreground" data-testid="sign-renewal-calendar-vy-note">
                        {vyNote}
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 text-xs"
                        data-testid="sign-renewal-calendar-vy-copy"
                        onClick={() =>
                          void copyTextSafe(
                            [
                              t('vyResultTitle', { name: coworkerName }),
                              t('vyScopeNote', { name: coworkerName }),
                              ...vyLines.map((line) => `- ${line}`),
                            ].join('\n'),
                            t('copyVySuccess', { name: coworkerName }),
                            t('copyError'),
                          )
                        }
                      >
                        {t('copyVyButton')}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
      {expiryDigestOpen ? (
        <ExpiryAlertDigestDrawer
          open={expiryDigestOpen}
          onOpenChange={setExpiryDigestOpen}
          renewals={renewals}
          todayYmd={todayYmd}
          slug={slug}
          truncated={renewalsAtSourceCap}
          canCreateFollowupFor={canCreateFollowupFor}
          onRenew={
            onRenew
              ? (entry) => {
                  setExpiryDigestOpen(false);
                  onRenew(entry);
                }
              : undefined
          }
          onAddendum={
            onAddendum
              ? (entry) => {
                  setExpiryDigestOpen(false);
                  onAddendum(entry);
                }
              : undefined
          }
        />
      ) : null}
    </Card>
  );
}
