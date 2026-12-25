// SPDX-License-Identifier: AGPL-3.0-only
// Wave 51A (Slice 174, #12914): Quarterly Accountant Pack Preview Card & 1-click Printable A4
// Index Sheet / HTML Download wired into MonthlyContractRegisterDrawer.
// 100% deterministic / AI-off; responsive Desktop 1440px + Mobile 375px; min-h-11 touch targets.
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import type { MonthlyRegisterHashInfo, MonthlyRegisterPeriod } from '../../features/sign/monthly-contract-register.ts';
import {
  buildQuarterlyPackIndexHtml,
  buildQuarterlyPackSummary,
  quarterlyPackHtmlFilename,
  resolveQuarterFromRegisterPeriod,
  type QuarterlyPackLocale,
  type QuarterlyPackValueMeta,
  type QuarterlyPackValuesStatus,
} from '../../features/sign/quarterly-pack-index.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage } from '../../lib/api.ts';
import type { SignEnvelopeSummary, SignObligationRenewalListItem } from '../../lib/sign-api.ts';
import {
  BULK_ROSTER_PRINT_REVOKE_MS,
  openBulkRosterPrintableSheet,
} from '../../lib/sign-bulk-roster.ts';
import { toast } from '../../lib/toast.ts';

export interface QuarterlyPackPreviewCardProps {
  readonly envelopes: readonly SignEnvelopeSummary[];
  readonly period: MonthlyRegisterPeriod;
  readonly locale: QuarterlyPackLocale;
  readonly orgName?: string | null | undefined;
  readonly orgTaxCode?: string | null | undefined;
  readonly orgTaxCodeUnknown?: boolean | undefined;
  readonly hashMap?: Readonly<Record<string, MonthlyRegisterHashInfo>> | undefined;
  readonly renewals?: readonly SignObligationRenewalListItem[] | undefined;
  readonly valueByEnvelopeId?: Readonly<Record<string, QuarterlyPackValueMeta>> | undefined;
  readonly mstByEnvelopeId?: Readonly<Record<string, string | null | undefined>> | undefined;
  readonly uncheckedMstIds?: readonly string[] | undefined;
  readonly truncated?: boolean | undefined;
  readonly valuesStatus?: QuarterlyPackValuesStatus | undefined;
  readonly mstLoading?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly onEnsureHashesVerified?:
    | (() => Promise<Readonly<Record<string, MonthlyRegisterHashInfo>> | null>)
    | undefined;
}

const MISSING_MST_PREVIEW_LIMIT = 3;

function triggerHtmlDownload(filename: string, html: string): void {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

export function QuarterlyPackPreviewCard({
  envelopes,
  period,
  locale,
  orgName,
  orgTaxCode,
  orgTaxCodeUnknown = false,
  hashMap,
  renewals,
  valueByEnvelopeId,
  mstByEnvelopeId,
  uncheckedMstIds,
  truncated = false,
  valuesStatus = 'ready',
  mstLoading = false,
  disabled = false,
  onEnsureHashesVerified,
}: QuarterlyPackPreviewCardProps) {
  const t = useTranslations('sign.quarterlyPack');
  const f = useFormat();
  const [busyAction, setBusyAction] = useState<'print' | 'download' | null>(null);

  const quarterRef = useMemo(() => resolveQuarterFromRegisterPeriod(period), [period]);

  const summary = useMemo(
    () =>
      buildQuarterlyPackSummary({
        envelopes,
        year: quarterRef.year,
        quarter: quarterRef.quarter,
        locale,
        hashMap,
        renewals,
        valueByEnvelopeId,
        mstByEnvelopeId,
        uncheckedMstIds,
        orgTaxCode,
        orgTaxCodeUnknown,
      }),
    [
      envelopes,
      quarterRef.year,
      quarterRef.quarter,
      locale,
      hashMap,
      renewals,
      valueByEnvelopeId,
      mstByEnvelopeId,
      uncheckedMstIds,
      orgTaxCode,
      orgTaxCodeUnknown,
    ],
  );

  const actionsDisabled =
    disabled ||
    busyAction !== null ||
    valuesStatus === 'loading' ||
    mstLoading ||
    summary.totalDocuments === 0;
  const missingPreviewRows = summary.missingMstRows.slice(0, MISSING_MST_PREVIEW_LIMIT);
  const missingOverflow = Math.max(0, summary.missingMstCount - missingPreviewRows.length);

  const buildResolvedHtml = async (): Promise<{
    html: string;
    filename: string;
    missingMstCount: number;
    uncheckedMstCount: number;
    unverifiedCount: number;
  } | null> => {
    let resolvedHashMap = hashMap;
    if (onEnsureHashesVerified) {
      const verified = await onEnsureHashesVerified();
      if (verified === null) return null;
      resolvedHashMap = verified;
    }
    const resolvedSummary =
      resolvedHashMap === hashMap
        ? summary
        : buildQuarterlyPackSummary({
            envelopes,
            year: quarterRef.year,
            quarter: quarterRef.quarter,
            locale,
            hashMap: resolvedHashMap,
            renewals,
            valueByEnvelopeId,
            mstByEnvelopeId,
            uncheckedMstIds,
            orgTaxCode,
            orgTaxCodeUnknown,
          });
    const html = buildQuarterlyPackIndexHtml({
      summary: resolvedSummary,
      locale,
      orgName,
      generatedAtLabel: f.dateTime(new Date().toISOString()),
      truncated,
      valuesStatus,
    });
    const filename = quarterlyPackHtmlFilename(resolvedSummary.period.key, undefined, truncated);
    const unverifiedCount = Math.max(
      0,
      resolvedSummary.totalDocuments - resolvedSummary.verifiedHashCount,
    );
    return {
      html,
      filename,
      missingMstCount: resolvedSummary.missingMstCount,
      uncheckedMstCount: resolvedSummary.uncheckedMstCount,
      unverifiedCount,
    };
  };

  const notifyExportResult = (
    kind: 'print' | 'download' | 'fallback',
    payload: { missingMstCount: number; uncheckedMstCount: number; unverifiedCount: number },
  ) => {
    if (payload.unverifiedCount > 0) {
      toast(
        kind === 'print'
          ? t('printUnverifiedToast', { count: String(payload.unverifiedCount) })
          : t('downloadUnverifiedToast', { count: String(payload.unverifiedCount) }),
        'error',
      );
      return;
    }
    if (payload.missingMstCount > 0) {
      toast(
        kind === 'print'
          ? t('printMissingMstToast', { count: String(payload.missingMstCount) })
          : t('downloadMissingMstToast', { count: String(payload.missingMstCount) }),
        'error',
      );
      return;
    }
    if (payload.uncheckedMstCount > 0) {
      toast(
        kind === 'print'
          ? t('printUncheckedMstToast', { count: String(payload.uncheckedMstCount) })
          : t('downloadUncheckedMstToast', { count: String(payload.uncheckedMstCount) }),
        'error',
      );
      return;
    }
    if (truncated || valuesStatus === 'partial' || valuesStatus === 'error') {
      toast(
        kind === 'print' ? t('printPartialToast') : t('downloadPartialToast'),
        'error',
      );
      return;
    }
    if (kind === 'print') {
      toast(t('printOpenedToast'), 'success');
    } else if (kind === 'fallback') {
      toast(t('printFallbackToast'), 'success');
    } else {
      toast(t('downloadSuccessToast'), 'success');
    }
  };

  const handlePrintA4 = async () => {
    if (actionsDisabled) return;
    // Open a blank tab synchronously during the click gesture to keep popup activation.
    const preOpenedWin =
      typeof window !== 'undefined' && typeof window.open === 'function'
        ? window.open('', '_blank')
        : null;
    if (preOpenedWin) {
      try {
        preOpenedWin.opener = null;
      } catch {
        // Ignore if opener is read-only in restricted environments.
      }
    }
    setBusyAction('print');
    try {
      const payload = await buildResolvedHtml();
      if (!payload) {
        preOpenedWin?.close();
        return;
      }
      if (preOpenedWin && !preOpenedWin.closed) {
        const blob = new Blob([payload.html], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        preOpenedWin.location.replace(url);
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, BULK_ROSTER_PRINT_REVOKE_MS);
        notifyExportResult('print', payload);
        return;
      }
      const opened = openBulkRosterPrintableSheet(payload.html, payload.filename);
      notifyExportResult(opened ? 'print' : 'fallback', payload);
    } catch (err) {
      preOpenedWin?.close();
      toast(errorMessage(err), 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadHtml = async () => {
    if (actionsDisabled) return;
    setBusyAction('download');
    try {
      const payload = await buildResolvedHtml();
      if (!payload) return;
      triggerHtmlDownload(payload.filename, payload.html);
      notifyExportResult('download', payload);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Card className="min-w-0" data-testid="sign-quarterly-pack-preview">
      <CardContent className="space-y-3 p-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                {t('heading')}
              </h3>
              <Badge variant="secondary" data-testid="sign-quarterly-pack-quarter-badge">
                {summary.period.label}
              </Badge>
              <Badge variant="outline">{t('aiOffBadge')}</Badge>
            </div>
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {t('dateRangeNote', {
                from: summary.period.dateFrom,
                to: summary.period.dateTo,
              })}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="h-auto min-h-11 max-w-full whitespace-normal [overflow-wrap:anywhere]"
              disabled={actionsDisabled}
              loading={busyAction === 'print'}
              onClick={() => {
                void handlePrintA4();
              }}
              data-testid="sign-quarterly-pack-print-btn"
            >
              {t('printA4Button')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-auto min-h-11 max-w-full whitespace-normal [overflow-wrap:anywhere]"
              disabled={actionsDisabled}
              loading={busyAction === 'download'}
              onClick={() => {
                void handleDownloadHtml();
              }}
              data-testid="sign-quarterly-pack-download-btn"
            >
              {t('downloadHtmlButton')}
            </Button>
          </div>
        </div>

        <div
          className="grid grid-cols-1 gap-2 sm:grid-cols-3"
          data-testid="sign-quarterly-pack-stats"
        >
          <div className="min-w-0 rounded-md border border-border bg-muted/30 p-2.5">
            <p className="text-xs text-muted-foreground">{t('statDocuments')}</p>
            <p
              className="mt-1 text-base font-semibold tabular-nums text-foreground"
              data-testid="sign-quarterly-pack-doc-count"
            >
              {summary.totalDocuments}
            </p>
          </div>
          <div className="min-w-0 rounded-md border border-border bg-muted/30 p-2.5">
            <p className="text-xs text-muted-foreground">{t('statVerified')}</p>
            <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {summary.verifiedHashCount}/{summary.totalDocuments}
            </p>
          </div>
          <div className="min-w-0 rounded-md border border-border bg-muted/30 p-2.5">
            <div className="flex items-center justify-between gap-1">
              <p className="text-xs text-muted-foreground">{t('statMissingMst')}</p>
              {summary.totalDocuments > 0 ? (
                <Badge
                  variant={
                    summary.missingMstCount > 0 || summary.uncheckedMstCount > 0
                      ? 'warning'
                      : 'success'
                  }
                >
                  {summary.missingMstCount > 0
                    ? t('mstWarningBadge')
                    : summary.uncheckedMstCount > 0
                      ? t('mstUncheckedBadge')
                      : t('mstReadyBadge')}
                </Badge>
              ) : null}
            </div>
            <p
              className="mt-1 text-base font-semibold tabular-nums text-foreground"
              data-testid="sign-quarterly-pack-missing-mst-count"
            >
              {summary.missingMstCount}
            </p>
          </div>
        </div>

        <div className="space-y-1.5" data-testid="sign-quarterly-pack-currencies">
          <p className="text-xs font-medium text-foreground">{t('currencyTotalsHeading')}</p>
          {valuesStatus === 'loading' ? (
            <p
              className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
              role="status"
              data-testid="sign-quarterly-pack-values-loading"
            >
              {t('valuesLoadingHint')}
            </p>
          ) : valuesStatus === 'error' ? (
            <Alert data-testid="sign-quarterly-pack-values-error">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {t('valuesErrorNotice')}
              </AlertDescription>
            </Alert>
          ) : summary.currencyTotals.length === 0 ? (
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {summary.totalDocuments === 0
                ? t('emptyQuarterHint')
                : valuesStatus === 'partial'
                  ? t('valuesPartialEmptyHint')
                  : t('noCurrencyTotalsHint')}
            </p>
          ) : (
            <ul className="flex flex-wrap gap-2">
              {summary.currencyTotals.map((bucket) => (
                <li
                  key={bucket.currency}
                  className="min-w-0 max-w-full rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs"
                  data-testid={`sign-quarterly-pack-currency-${bucket.currency}`}
                >
                  <span className="font-semibold tabular-nums text-foreground [overflow-wrap:anywhere]">
                    {bucket.formatted}
                  </span>{' '}
                  <span className="text-muted-foreground">
                    ({t('currencyDocCount', { count: String(bucket.documentCount) })})
                  </span>
                </li>
              ))}
            </ul>
          )}
          {valuesStatus === 'partial' && summary.currencyTotals.length > 0 ? (
            <p
              className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="sign-quarterly-pack-values-partial"
            >
              {t('valuesPartialNotice')}
            </p>
          ) : null}
          {summary.excludedHrCount > 0 ? (
            <p
              className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="sign-quarterly-pack-excluded-hr"
            >
              {t('excludedHrNotice', { count: String(summary.excludedHrCount) })}
            </p>
          ) : null}
        </div>

        {summary.missingMstCount > 0 ? (
          <Alert data-testid="sign-quarterly-pack-missing-mst-alert">
            <AlertDescription className="space-y-1 text-xs [overflow-wrap:anywhere]">
              <p className="font-medium text-foreground">
                {t('missingMstWarning', { count: String(summary.missingMstCount) })}
              </p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                {missingPreviewRows.map((row) => (
                  <li key={row.envelopeId} className="[overflow-wrap:anywhere]">
                    {row.title}
                  </li>
                ))}
              </ul>
              {missingOverflow > 0 ? (
                <p className="text-muted-foreground">
                  {t('missingMstMore', { count: String(missingOverflow) })}
                </p>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
        {summary.uncheckedMstCount > 0 ? (
          <Alert data-testid="sign-quarterly-pack-unchecked-mst-alert">
            <AlertDescription className="text-xs [overflow-wrap:anywhere]">
              {summary.orgTaxCodeUnknown
                ? t('orgMstUnknownNotice')
                : t('uncheckedMstNotice', { count: String(summary.uncheckedMstCount) })}
            </AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
