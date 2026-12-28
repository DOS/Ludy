// SPDX-License-Identifier: AGPL-3.0-only
// Supplier Risk & 5M Split-Invoice Panel (Wave 7A-1B, issue #10816; backed by Wave 7A-1A #10814).
// Renders all 4 deterministic Vietnamese supplier-risk finding groups:
//   1. split_5m_cluster (4M-4.99M VND rolling 7-day clusters >= 5M VND)
//   2. round_service_undocumented (round-million service invoices without supporting evidence)
//   3. deferred_5m_overdue_or_no_contract (deferred invoices >= threshold past due or missing contract/PO)
//   4. risky_seller_mst (inactive/absconded/suspended/not-found seller MST)
// Displays formatted VND VAT/CIT exposure badges, interactive <LegalCitationBadge> on every finding,
// deep-links to purchase documents / vendors / Closed-Loop Document Requests, and Ly's autonomous
// PII-free executive summary card (with deterministic AI-off fallback; ZERO "Hoi Ly" chat buttons).
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SUPPLIER_RISK_CODE_VALUES,
  type SupplierRiskCodeContract,
  type SupplierRiskFindingContract,
  type SupplierRiskScanOut,
  type SupplierRiskSummaryOut,
  type TaxRiskSeverityContract,
} from '@ludy/kernel-contract';
import type { LegalCitationId, ResolvedLegalCitation } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { orpc } from '../../lib/api.ts';
import { formatMoney } from '../../lib/format.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../../lib/stream-hook.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { CodeText, Empty, LoadError, MoneyText } from '../ui.tsx';
import {
  formatLegalDate,
  LegalArticleDrawer,
  LegalCitationBadge,
} from './legal-article-drawer.tsx';
import { SupplierMstStatusBadge } from './supplier-mst-status-badge.tsx';

const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';
const ACTION_LINK_CLASS =
  'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

function severityBadgeVariant(severity: TaxRiskSeverityContract): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'high') return 'destructive';
  if (severity === 'medium') return 'warning';
  return 'secondary';
}

function metricString(metrics: SupplierRiskFindingContract['metrics'], key: string): string | null {
  const value = metrics[key];
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return null;
}

function metricNumber(metrics: SupplierRiskFindingContract['metrics'], key: string): number | null {
  const value = metrics[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

export function computeSupplierRiskScanDigest(scan: SupplierRiskScanOut): string {
  const s = scan.summary;
  return [
    scan.asOfDate,
    s.totalFindings,
    s.highCount,
    s.mediumCount,
    s.lowCount,
    s.totalVatExposure,
    s.totalCitExposure,
    s.totalExposure,
    s.affectedDocumentCount,
    s.scannedDocumentCount,
    s.truncated ? '1' : '0',
  ].join('|');
}

export interface LegalCitationSelection {
  key: string;
  legalRefId: LegalCitationId;
  asOfDate: string;
}

export interface SupplierRiskPanelProps {
  slug: string;
  month: string;
  legalEntityId?: string | undefined;
  ready: boolean;
  /** Optional pre-fetched scan from crossAudit; falls back to financeMonthEnd.supplierRisk when undefined. */
  scan?: SupplierRiskScanOut | undefined;
  scanPending?: boolean | undefined;
  scanError?: unknown;
  onRetryScan?: (() => void) | undefined;
  scanFetching?: boolean | undefined;
  /** Optional shared LegalArticleDrawer wiring when embedded inside a parent page. */
  activeCitationKey?: string | null | undefined;
  drawerId?: string | undefined;
  onOpenCitation?:
    | ((
        selectionKey: string,
        resolved: ResolvedLegalCitation,
        asOfDate: string,
        triggerEl: HTMLButtonElement | null,
      ) => void)
    | undefined;
}

export function SupplierRiskPanel({
  slug,
  month,
  legalEntityId,
  ready,
  scan: externalScan,
  scanPending = false,
  scanError,
  onRetryScan,
  scanFetching = false,
  activeCitationKey,
  drawerId: externalDrawerId,
  onOpenCitation,
}: SupplierRiskPanelProps) {
  const t = useTranslations('supplierRisk');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const ownDrawerId = `supplier-risk-legal-drawer-${useId()}`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [localCitation, setLocalCitation] = useState<LegalCitationSelection | null>(null);

  useEffect(() => {
    setLocalCitation(null);
  }, [month, legalEntityId]);

  const queryInput = useMemo(
    () => ({
      month,
      ...(legalEntityId ? { legalEntityId } : {}),
    }),
    [month, legalEntityId],
  );

  const live = useStreamLive();
  const standaloneEnabled = ready && externalScan === undefined && !scanPending;
  const standaloneScanQuery = useQuery<SupplierRiskScanOut>({
    ...orpc.financeMonthEnd.supplierRisk.queryOptions({ input: queryInput }),
    enabled: standaloneEnabled,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const scan = externalScan ?? standaloneScanQuery.data;
  const effectiveError =
    scan !== undefined
      ? null
      : standaloneEnabled
        ? standaloneScanQuery.isError
          ? standaloneScanQuery.error
          : null
        : scanError ?? null;
  const isPending =
    !effectiveError &&
    (scanPending || (!ready && externalScan === undefined) || (standaloneEnabled && standaloneScanQuery.isPending));
  const isFetching = scanFetching || standaloneScanQuery.isFetching;

  const scanDigest = useMemo(() => (scan ? computeSupplierRiskScanDigest(scan) : null), [scan]);

  const summaryBase = orpc.financeMonthEnd.supplierRiskSummary.queryOptions({
    input: {
      ...queryInput,
      lang: locale,
    },
  });

  const summaryQuery = useQuery<SupplierRiskSummaryOut>({
    ...summaryBase,
    queryKey: [...summaryBase.queryKey, scanDigest] as const,
    enabled: ready && scanDigest !== null,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const findingsByCode = useMemo(() => {
    const grouped: Record<SupplierRiskCodeContract, SupplierRiskFindingContract[]> = {
      split_5m_cluster: [],
      round_service_undocumented: [],
      deferred_5m_overdue_or_no_contract: [],
      risky_seller_mst: [],
    };
    if (!scan) return grouped;
    for (const finding of scan.findings) {
      grouped[finding.code].push(finding);
    }
    return grouped;
  }, [scan]);

  const drawerId = externalDrawerId ?? ownDrawerId;
  const controlledDrawer = onOpenCitation !== undefined;
  const effectiveActiveKey = controlledDrawer ? (activeCitationKey ?? null) : (localCitation?.key ?? null);

  const handleBadgeOpen = (
    selectionKey: string,
    resolved: ResolvedLegalCitation,
    asOfDate: string,
    triggerEl: HTMLButtonElement | null,
  ) => {
    if (onOpenCitation) {
      onOpenCitation(selectionKey, resolved, asOfDate, triggerEl);
      return;
    }
    triggerRef.current = triggerEl;
    setLocalCitation({
      key: selectionKey,
      legalRefId: resolved.citation.id,
      asOfDate,
    });
  };

  const lySummaryData = summaryQuery.isFetching || summaryQuery.isError ? undefined : summaryQuery.data;
  const aiUsed = lySummaryData?.ai === 'used';
  const localDeterministicSummary = useMemo(() => {
    if (!scan) return '';
    if (scan.summary.totalFindings === 0) {
      return scan.summary.truncated
        ? t('lySummary.fallbackCleanTruncated', {
            month,
            scanned: String(scan.summary.scannedDocumentCount),
          })
        : t('lySummary.fallbackClean', {
            month,
            scanned: String(scan.summary.scannedDocumentCount),
          });
    }
    return t('lySummary.fallbackFindings', {
      month,
      total: String(scan.summary.totalFindings),
      high: String(scan.summary.highCount),
      docs: String(scan.summary.affectedDocumentCount),
      vat: formatMoney(scan.summary.totalVatExposure, locale, 'VND'),
      cit: formatMoney(scan.summary.totalCitExposure, locale, 'VND'),
    });
  }, [scan, month, locale, t]);

  const lySummaryText = lySummaryData?.summary?.trim() || localDeterministicSummary;

  const overallBadgeVariant =
    !scan
      ? 'secondary'
      : scan.summary.highCount > 0
        ? 'destructive'
        : scan.summary.totalFindings > 0 || scan.summary.truncated
          ? 'warning'
          : 'success';

  const overallBadgeLabel = !scan
    ? ''
    : scan.summary.totalFindings === 0 && scan.summary.truncated
      ? t('truncatedBadge')
      : scan.summary.totalFindings === 0
        ? t('cleanBadge')
        : t('findingCountBadge', { count: String(scan.summary.totalFindings) });

  return (
    <>
      <Card className="p-4 space-y-4" data-testid="supplier-risk-panel">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              {scan ? (
                <Badge
                  variant={overallBadgeVariant}
                  className={WRAP_BADGE_CLASS}
                  data-testid="supplier-risk-overall-badge"
                >
                  {overallBadgeLabel}
                </Badge>
              ) : null}
            </div>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          </div>
          <Link
            to="/$slug/bank"
            params={{ slug }}
            search={{ month, docRequests: 'open' }}
            className={ACTION_LINK_CLASS}
            data-testid="supplier-risk-open-doc-requests"
          >
            <NavIcon name="bank" className="size-4" />
            <span>{t('actions.openDocumentRequests')}</span>
          </Link>
        </div>

        {isPending ? (
          <div className="space-y-2" data-testid="supplier-risk-loading">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : effectiveError ? (
          <LoadError
            error={effectiveError}
            refetch={() => {
              if (onRetryScan) onRetryScan();
              if (standaloneEnabled) void standaloneScanQuery.refetch();
            }}
            isFetching={isFetching}
          />
        ) : scan ? (
          <div className="space-y-4">
            {/* Exposure KPI Strip */}
            <div
              className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
              data-testid="supplier-risk-exposure-strip"
            >
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <p className="text-xs text-muted-foreground">{t('kpi.totalVatExposure')}</p>
                <p className="mt-1 text-base font-semibold text-foreground" data-testid="supplier-risk-vat-exposure">
                  <MoneyText>{formatMoney(scan.summary.totalVatExposure, locale, 'VND')}</MoneyText>
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <p className="text-xs text-muted-foreground">{t('kpi.totalCitExposure')}</p>
                <p className="mt-1 text-base font-semibold text-foreground" data-testid="supplier-risk-cit-exposure">
                  <MoneyText>{formatMoney(scan.summary.totalCitExposure, locale, 'VND')}</MoneyText>
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <p className="text-xs text-muted-foreground">{t('kpi.totalExposure')}</p>
                <p className="mt-1 text-base font-semibold text-destructive" data-testid="supplier-risk-total-exposure">
                  <MoneyText>{formatMoney(scan.summary.totalExposure, locale, 'VND')}</MoneyText>
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <p className="text-xs text-muted-foreground">{t('kpi.affectedDocuments')}</p>
                <p className="mt-1 text-base font-semibold tabular-nums text-foreground" data-testid="supplier-risk-affected-docs">
                  {t('kpi.affectedOutOfScanned', {
                    affected: String(scan.summary.affectedDocumentCount),
                    scanned: String(scan.summary.scannedDocumentCount),
                  })}
                </p>
              </div>
            </div>

            {scan.summary.truncated ? (
              <Alert
                className="border-warning/40 bg-warning/10 text-foreground"
                data-testid="supplier-risk-truncated-warning"
              >
                <AlertTitle>{t('truncation.title')}</AlertTitle>
                <AlertDescription className="text-foreground">
                  {t('truncation.description', {
                    scanned: String(scan.summary.scannedDocumentCount),
                    shown: String(scan.findings.length),
                    total: String(scan.summary.totalFindings),
                  })}
                </AlertDescription>
              </Alert>
            ) : null}

            {scan.unverifiedMstWarnings && scan.unverifiedMstWarnings.length > 0 ? (
              <div
                role="status"
                className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3"
                data-testid="supplier-risk-unverified-mst-banner"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <SupplierMstStatusBadge status="missing_source" />
                    <p className="text-xs font-medium text-foreground">
                      {t('unverifiedMstBanner.title', {
                        count: String(scan.unverifiedMstWarnings.length),
                      })}
                    </p>
                  </div>
                  <p className="text-xs text-muted-foreground">{t('unverifiedMstBanner.description')}</p>
                </div>
              </div>
            ) : null}

            {/* Autonomous Ly PII-free summary card (DESIGN.md 1.1: zero "Hoi Ly" chat controls) */}
            <ProposalSurface
              as="section"
              proposed={aiUsed}
              data-testid="supplier-risk-ly-summary"
              data-ai-mode={aiUsed ? 'ai' : 'fallback'}
            >
              <CoworkerAttribution
                coworker="finance"
                title={t('lySummary.title')}
                titleAs="h3"
                badgeLabel={aiUsed ? t('lySummary.aiBadge') : t('lySummary.fallbackBadge')}
                badgeVariant={aiUsed ? 'proposal' : 'secondary'}
                source={aiUsed ? t('lySummary.aiSource') : t('lySummary.fallbackSource')}
                tag={aiUsed ? 'ai' : 'rule'}
              />
              <p
                className="mt-2 text-sm leading-relaxed text-foreground"
                data-testid="supplier-risk-ly-summary-text"
              >
                {lySummaryText}
              </p>
            </ProposalSurface>

            {/* 4 Deterministic Finding Groups */}
            <div className="space-y-3" data-testid="supplier-risk-groups">
              {SUPPLIER_RISK_CODE_VALUES.map((code) => {
                const items = findingsByCode[code];
                const groupCount = scan.summary.byCode[code];
                return (
                  <section
                    key={code}
                    className="rounded-lg border border-border p-3 space-y-3"
                    data-testid={`supplier-risk-group-${code}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-semibold text-foreground">{t(`groups.${code}.title`)}</h3>
                          <Badge
                            variant={
                              groupCount > 0
                                ? items.some((f) => f.severity === 'high')
                                  ? 'destructive'
                                  : 'warning'
                                : scan.summary.truncated
                                  ? 'warning'
                                  : 'success'
                            }
                            className={WRAP_BADGE_CLASS}
                            data-testid={`supplier-risk-group-count-${code}`}
                          >
                            {groupCount === 0 && scan.summary.truncated
                              ? t('truncatedBadge')
                              : groupCount === 0
                                ? t('groupCleanBadge')
                                : t('findingCountBadge', { count: String(groupCount) })}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">{t(`groups.${code}.description`)}</p>
                      </div>
                    </div>

                    {items.length === 0 ? (
                      <p className="text-xs text-muted-foreground" data-testid={`supplier-risk-group-empty-${code}`}>
                        {groupCount > 0 && scan.summary.truncated
                          ? t('groupCappedHidden', { count: String(groupCount) })
                          : scan.summary.truncated
                            ? t('groupEmptyTruncated')
                            : t(`groups.${code}.empty`)}
                      </p>
                    ) : (
                      <ul className="space-y-2.5" data-testid={`supplier-risk-list-${code}`}>
                        {items.map((finding, idx) => {
                          const selectionKey = `supplier:${finding.code}:${finding.sellerKey}:${idx}`;
                          const sellerDisplay = finding.sellerTaxCode
                            ? t('sellerTaxCodeLabel', { mst: finding.sellerTaxCode })
                            : finding.partyId !== null || finding.sellerKey.startsWith('party:')
                              ? t('sellerMissingTaxCodeLabel')
                              : t('sellerUnlinkedDocumentLabel');
                          const remediation = locale === 'en' ? finding.remediationEn : finding.remediationVi;
                          const docCount = finding.affectedDocumentIds.length;
                          const vendorSearch = finding.sellerTaxCode ? { q: finding.sellerTaxCode } : {};

                          const windowFrom = metricString(finding.metrics, 'windowFrom');
                          const windowTo = metricString(finding.metrics, 'windowTo');
                          const spansCrossMonth =
                            finding.code === 'split_5m_cluster' &&
                            Boolean(windowFrom && windowTo && windowFrom.slice(0, 7) !== windowTo.slice(0, 7));
                          const documentSearch = spansCrossMonth ? {} : { q: month };
                          const clusterTotal = metricString(finding.metrics, 'clusterTotal');
                          const monthlyTotal = metricString(finding.metrics, 'monthlyTotal');
                          const overdueCount = metricNumber(finding.metrics, 'overdueCount');
                          const maxDaysOverdue = metricNumber(finding.metrics, 'maxDaysOverdue');
                          const missingContractCount = metricNumber(finding.metrics, 'missingContractCount');
                          const rawMstStatus = metricString(finding.metrics, 'mstStatus');
                          const hasPatternMetrics =
                            (finding.code === 'split_5m_cluster' && Boolean((windowFrom && windowTo) || clusterTotal)) ||
                            (finding.code === 'round_service_undocumented' && Boolean(monthlyTotal)) ||
                            (finding.code === 'deferred_5m_overdue_or_no_contract' &&
                              ((overdueCount !== null && overdueCount > 0) ||
                                (missingContractCount !== null && missingContractCount > 0)));

                          return (
                            <li
                              key={selectionKey}
                              className="rounded-lg border border-border bg-muted/20 p-3 space-y-2.5"
                              data-testid={`supplier-risk-finding-${finding.code}-${idx}`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <Badge
                                    variant={severityBadgeVariant(finding.severity)}
                                    className={WRAP_BADGE_CLASS}
                                  >
                                    {t(`severity.${finding.severity}`)}
                                  </Badge>
                                  <span className="min-w-0 break-words text-sm font-medium text-foreground">
                                    {finding.sellerTaxCode ? (
                                      <CodeText>{sellerDisplay}</CodeText>
                                    ) : (
                                      sellerDisplay
                                    )}
                                  </span>
                                  <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                                    {t('affectedDocsChip', { count: String(docCount) })}
                                  </Badge>
                                  {rawMstStatus ? (
                                    <SupplierMstStatusBadge status={rawMstStatus} />
                                  ) : null}
                                </div>
                                <span className="text-xs text-muted-foreground">
                                  {t('asOfDateChip', { date: formatLegalDate(finding.asOfDate, locale) })}
                                </span>
                              </div>

                              {/* Exposure badges */}
                              <div
                                className="flex flex-wrap items-center gap-1.5"
                                data-testid={`supplier-risk-exposure-badges-${finding.code}-${idx}`}
                              >
                                <Badge variant="warning" className={WRAP_BADGE_CLASS}>
                                  <span>{t('exposure.vatBadge')}: </span>
                                  <MoneyText>{formatMoney(finding.vatExposure, locale, 'VND')}</MoneyText>
                                </Badge>
                                <Badge variant="warning" className={WRAP_BADGE_CLASS}>
                                  <span>{t('exposure.citBadge')}: </span>
                                  <MoneyText>{formatMoney(finding.citExposure, locale, 'VND')}</MoneyText>
                                </Badge>
                                <Badge variant="destructive" className={WRAP_BADGE_CLASS}>
                                  <span>{t('exposure.totalBadge')}: </span>
                                  <MoneyText>{formatMoney(finding.totalExposure, locale, 'VND')}</MoneyText>
                                </Badge>
                              </div>

                              {/* Pattern-specific deterministic metrics */}
                              {hasPatternMetrics ? (
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                  {finding.code === 'split_5m_cluster' && windowFrom && windowTo ? (
                                    <span>
                                      {t('metrics.splitWindow', {
                                        from: formatLegalDate(windowFrom, locale),
                                        to: formatLegalDate(windowTo, locale),
                                      })}
                                    </span>
                                  ) : null}
                                  {finding.code === 'split_5m_cluster' && clusterTotal ? (
                                    <span>
                                      {t('metrics.clusterTotal', {
                                        amount: formatMoney(clusterTotal, locale, 'VND'),
                                      })}
                                    </span>
                                  ) : null}
                                  {finding.code === 'round_service_undocumented' && monthlyTotal ? (
                                    <span>
                                      {t('metrics.monthlyTotal', {
                                        amount: formatMoney(monthlyTotal, locale, 'VND'),
                                      })}
                                    </span>
                                  ) : null}
                                  {finding.code === 'deferred_5m_overdue_or_no_contract' &&
                                  overdueCount !== null &&
                                  overdueCount > 0 ? (
                                    <span>
                                      {t('metrics.overdueSummary', {
                                        count: String(overdueCount),
                                        days: String(maxDaysOverdue ?? 0),
                                      })}
                                    </span>
                                  ) : null}
                                  {finding.code === 'deferred_5m_overdue_or_no_contract' &&
                                  missingContractCount !== null &&
                                  missingContractCount > 0 ? (
                                    <span>
                                      {t('metrics.missingContract', {
                                        count: String(missingContractCount),
                                      })}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}

                              <p className="text-xs leading-relaxed text-foreground">{remediation}</p>

                              {/* Legal citation badge + deep links */}
                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                <LegalCitationBadge
                                  legalRefId={finding.legalRefId}
                                  asOfDate={finding.asOfDate}
                                  isOpen={effectiveActiveKey === selectionKey}
                                  drawerId={drawerId}
                                  onOpen={(resolved, triggerEl) =>
                                    handleBadgeOpen(selectionKey, resolved, finding.asOfDate, triggerEl)
                                  }
                                  data-testid={`supplier-risk-legal-badge-${finding.code}-${idx}`}
                                />
                                <Link
                                  to="/$slug/documents"
                                  params={{ slug }}
                                  search={documentSearch}
                                  className={ACTION_LINK_CLASS}
                                  data-testid={`supplier-risk-link-docs-${finding.code}-${idx}`}
                                >
                                  <NavIcon name="documents" className="size-3.5" />
                                  <span>{t('actions.inspectDocuments')}</span>
                                </Link>
                                <Link
                                  to="/$slug/vendors"
                                  params={{ slug }}
                                  search={vendorSearch}
                                  className={ACTION_LINK_CLASS}
                                  data-testid={`supplier-risk-link-vendor-${finding.code}-${idx}`}
                                >
                                  <NavIcon name="vendors" className="size-3.5" />
                                  <span>{t('actions.openVendor')}</span>
                                </Link>
                                <Link
                                  to="/$slug/bank"
                                  params={{ slug }}
                                  search={{ month, docRequests: 'open' }}
                                  className={ACTION_LINK_CLASS}
                                  data-testid={`supplier-risk-link-doc-request-${finding.code}-${idx}`}
                                >
                                  <NavIcon name="bank" className="size-3.5" />
                                  <span>{t('actions.requestDocuments')}</span>
                                </Link>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          </div>
        ) : (
          <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
        )}
      </Card>

      {!controlledDrawer ? (
        <LegalArticleDrawer
          open={localCitation !== null}
          onClose={() => setLocalCitation(null)}
          legalRefId={localCitation?.legalRefId ?? null}
          asOfDate={localCitation?.asOfDate ?? `${month}-01`}
          drawerId={drawerId}
          finalFocus={triggerRef}
          onSelectCitation={(nextId) =>
            setLocalCitation((prev) => (prev ? { ...prev, legalRefId: nextId } : prev))
          }
        />
      ) : null}
    </>
  );
}
