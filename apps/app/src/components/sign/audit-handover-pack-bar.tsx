// SPDX-License-Identifier: AGPL-3.0-only
// Compact quarterly accounting handover pack bar for AuditDossierDialog:
//   - Fiscal year + Q1-Q4 period selector (Asia/Ho_Chi_Minh)
//   - Deterministic 5-gate SME accounting completeness scorecard + Decimal currency totals
//   - Formula-safe UTF-8 BOM CSV ledger export & printable A4 handover minutes
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  SignAuditReadinessAiResult,
  SignDossierReadinessResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import {
  buildAccountingHandoverCsv,
  buildAccountingHandoverMinutesHtml,
  computeAccountingHandoverSummary,
  formatDecimalAmount,
  getCurrentVietnamFiscalPeriod,
  getFiscalQuarterDateBounds,
  matchFiscalQuarterFromRange,
  type AccountingGateScore,
  type FiscalQuarter,
} from '../../lib/sign-accounting-handover.ts';
import { toast } from '../../lib/toast.ts';

interface AuditHandoverPackBarProps {
  dateFrom: string;
  dateTo: string;
  locale: 'vi' | 'en';
  orgLabel?: string | undefined;
  readiness?: SignDossierReadinessResult | undefined;
  vyResult?: SignAuditReadinessAiResult | null | undefined;
  onSelectPeriod: (dateFrom: string, dateTo: string) => void;
}

const QUARTERS: readonly FiscalQuarter[] = [1, 2, 3, 4];

function gateBadgeVariant(
  gate: AccountingGateScore,
): 'success' | 'warning' | 'destructive' | 'outline' {
  if (gate.total === 0) return 'outline';
  if (gate.passed === gate.total) return 'success';
  if (gate.passed === 0) return 'destructive';
  return 'warning';
}

function sanitizeFileSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'period';
}

function extractVySummaryLines(vyResult?: SignAuditReadinessAiResult | null): string[] {
  if (!vyResult || vyResult.ai !== 'used') return [];
  const lines: string[] = [];
  if (vyResult.summaryText && vyResult.summaryText.trim()) {
    lines.push(vyResult.summaryText.trim());
  }
  for (const finding of vyResult.findings) {
    const title = finding.title.trim();
    const rec = finding.recommendation.trim();
    if (title && rec) {
      lines.push(`[${finding.severity}] ${title}: ${rec}`);
    } else if (title || rec) {
      lines.push(`[${finding.severity}] ${title || rec}`);
    }
  }
  return lines;
}

function downloadBlobDeferred(blob: Blob, filename: string): void {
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

function openPrintableHtmlDeferred(html: string, fallbackFilename: string): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const win = window.open('', '_blank');
  if (win) {
    try {
      win.opener = null;
    } catch {
      // Ignore if opener is read-only in a restricted environment.
    }
    win.location.replace(url);
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 60_000);
    return true;
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fallbackFilename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
  return false;
}

export function AuditHandoverPackBar({
  dateFrom,
  dateTo,
  locale,
  orgLabel,
  readiness,
  vyResult,
  onSelectPeriod,
}: AuditHandoverPackBarProps) {
  const t = useTranslations('sign.accountingHandover');

  const currentPeriod = useMemo(() => getCurrentVietnamFiscalPeriod(), []);
  const matchedQuarter = useMemo(
    () => matchFiscalQuarterFromRange(dateFrom, dateTo),
    [dateFrom, dateTo],
  );
  const dateFromYear = useMemo(() => {
    const m = /^(\d{4})-/.exec(dateFrom.trim());
    if (!m) return null;
    const parsed = Number(m[1]);
    return Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100 ? parsed : null;
  }, [dateFrom]);
  const [selectedYear, setSelectedYear] = useState<number>(
    matchedQuarter?.year ?? dateFromYear ?? currentPeriod.year,
  );
  const effectiveYear = matchedQuarter?.year ?? dateFromYear ?? selectedYear;

  const yearOptions = useMemo(() => {
    const years: number[] = [];
    const baseYear = currentPeriod.year;
    for (let y = baseYear + 1; y >= baseYear - 3; y -= 1) {
      years.push(y);
    }
    if (!years.includes(effectiveYear)) {
      years.push(effectiveYear);
      years.sort((a, b) => b - a);
    }
    return years;
  }, [currentPeriod.year, effectiveYear]);

  const summary = useMemo(
    () => (readiness ? computeAccountingHandoverSummary(readiness) : null),
    [readiness],
  );

  const periodLabel = useMemo(() => {
    if (matchedQuarter) {
      return locale === 'en' ? matchedQuarter.labelEn : matchedQuarter.labelVi;
    }
    if (dateFrom.trim() && dateTo.trim()) {
      return t('customPeriodLabel', {
        dateFrom: dateFrom.trim(),
        dateTo: dateTo.trim(),
      });
    }
    return t('allDatesLabel');
  }, [matchedQuarter, locale, dateFrom, dateTo, t]);

  const periodFileSlug = useMemo(() => {
    if (matchedQuarter) {
      return `${String(matchedQuarter.year)}-q${String(matchedQuarter.quarter)}`;
    }
    if (dateFrom.trim() && dateTo.trim()) {
      return sanitizeFileSlug(`${dateFrom.trim()}_${dateTo.trim()}`);
    }
    return 'all';
  }, [matchedQuarter, dateFrom, dateTo]);

  const canExport = Boolean(readiness && readiness.items.length > 0);

  const handleYearChange = (nextYear: number) => {
    setSelectedYear(nextYear);
    const targetQuarter = matchedQuarter?.quarter ?? currentPeriod.quarter;
    const bounds = getFiscalQuarterDateBounds(nextYear, targetQuarter);
    onSelectPeriod(bounds.dateFrom, bounds.dateTo);
  };

  const handleQuarterClick = (quarter: FiscalQuarter) => {
    const bounds = getFiscalQuarterDateBounds(effectiveYear, quarter);
    onSelectPeriod(bounds.dateFrom, bounds.dateTo);
  };

  const handleExportCsv = () => {
    if (!readiness || readiness.items.length === 0) return;
    const csv = buildAccountingHandoverCsv(readiness, periodLabel, locale);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    downloadBlobDeferred(blob, `ban-giao-ke-toan-${periodFileSlug}.csv`);
    toast(t('csvExportedToast'), 'success');
  };

  const handlePrintMinutes = () => {
    if (!readiness || !summary || readiness.items.length === 0) return;
    const resolvedOrg = orgLabel?.trim() || t('defaultOrgLabel');
    const html = buildAccountingHandoverMinutesHtml({
      readiness,
      summary,
      orgLabel: resolvedOrg,
      periodLabel,
      locale,
      vySummaryLines: extractVySummaryLines(vyResult),
    });
    const opened = openPrintableHtmlDeferred(
      html,
      `bien-ban-ban-giao-${periodFileSlug}.html`,
    );
    toast(opened ? t('minutesOpenedToast') : t('minutesDownloadedToast'), 'success');
  };

  const sourceEntries = summary
    ? (
        [
          ['crm', summary.sourceBreakdown.crm],
          ['project', summary.sourceBreakdown.project],
          ['paper', summary.sourceBreakdown.paper],
          ['standalone', summary.sourceBreakdown.standalone],
          ['other', summary.sourceBreakdown.other],
        ] as const
      ).filter(([, count]) => count > 0)
    : [];

  return (
    <div
      className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3"
      data-testid="sign-handover-pack-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            {t('sectionLabel')}
          </span>
          <NativeSelect
            aria-label={t('yearAriaLabel')}
            value={String(effectiveYear)}
            className="h-9 w-28 max-md:min-h-11"
            onChange={(e) => {
              const parsed = Number(e.target.value);
              if (Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100) {
                handleYearChange(parsed);
              }
            }}
            data-testid="sign-handover-year-select"
          >
            {yearOptions.map((year) => (
              <NativeSelectOption key={year} value={String(year)}>
                {t('yearOption', { year: String(year) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {QUARTERS.map((q) => {
            const isActive =
              matchedQuarter?.year === effectiveYear && matchedQuarter.quarter === q;
            return (
              <Button
                key={q}
                type="button"
                size="sm"
                variant={isActive ? 'default' : 'outline'}
                aria-pressed={isActive}
                className="max-md:min-h-11"
                onClick={() => handleQuarterClick(q)}
                data-testid={`sign-handover-q${String(q)}-btn`}
              >
                {t('quarterChip', { quarter: String(q) })}
              </Button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5 max-md:min-h-11"
            disabled={!canExport}
            onClick={handleExportCsv}
            data-testid="sign-dossier-export-csv-btn"
          >
            <NavIcon name="vat" className="size-4" />
            <span>{t('exportCsvButton')}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5 max-md:min-h-11"
            disabled={!canExport}
            onClick={handlePrintMinutes}
            data-testid="sign-dossier-print-minutes-btn"
          >
            <NavIcon name="documents" className="size-4" />
            <span>{t('printMinutesButton')}</span>
          </Button>
        </div>
      </div>

      {summary ? (
        <div
          className="space-y-2 border-t border-border/70 pt-2.5"
          data-testid="sign-handover-scorecard"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-foreground tabular-nums">
              {t('scorecardTitle', {
                ready: String(summary.readyCount),
                total: String(summary.totalContracts),
                pct: String(summary.overallPct),
              })}
            </span>
            {summary.gates.map((gate) => {
              const gateLabel = t(`gateLabel.${gate.key}`);
              const text =
                gate.total === 0
                  ? t('gateNa', { label: gateLabel })
                  : t('gateRatio', {
                      label: gateLabel,
                      passed: String(gate.passed),
                      total: String(gate.total),
                      pct: String(gate.pct),
                    });
              return (
                <Badge
                  key={gate.key}
                  variant={gateBadgeVariant(gate)}
                  className="tabular-nums"
                  data-testid={`sign-handover-gate-${gate.key}`}
                >
                  {text}
                </Badge>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <div
              className="flex flex-wrap items-center gap-1.5"
              data-testid="sign-handover-currency-totals"
            >
              <span className="font-medium text-foreground">{t('totalsLabel')}</span>
              {summary.currencyTotals.length === 0 ? (
                <span>{t('noConfirmedValue')}</span>
              ) : (
                summary.currencyTotals.map((entry) => (
                  <Badge key={entry.currency} variant="outline" className="tabular-nums">
                    {formatDecimalAmount(entry.total, entry.currency, locale)}
                  </Badge>
                ))
              )}
            </div>

            {sourceEntries.length > 0 ? (
              <div
                className="flex flex-wrap items-center gap-1.5"
                data-testid="sign-handover-source-breakdown"
              >
                <span className="font-medium text-foreground">{t('sourcesLabel')}</span>
                {sourceEntries.map(([sourceKey, count]) => (
                  <span key={sourceKey} className="tabular-nums">
                    {t('sourceCount', {
                      label: t(`sources.${sourceKey}`),
                      count: String(count),
                    })}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
