// SPDX-License-Identifier: AGPL-3.0-only
// Balance-Sheet Supporting-Docs Roll-Forward & 1-Click 5-Folder Supporting Pack / Tax-Audit Dossier Panel
// (Wave 8B-2, issue #11097; Wave 17-3, issue #12513 Global pack & currency parity).
// Mounted inside Month-End Hub (/$slug/accounting/month-end?tab=dossier):
// - Card 1: 7-account roll-forward (VN TK 131/141/242/244/331/335/341; Global 1100/1130/1300/1350/2000/2100/2400-2500)
//   with KPI StatStrip, collapsible source-item evidence, MoneyText/decimal.js formatting in book currency, and contextual deep-links.
// - Card 2: 5-folder Supporting Pack / Tax-Audit Dossier ZIP preview & audited R1 export (month vs fiscal_year,
//   optional original XML/PDF toggle up to 20 MB), non-filing banner, missing-source warnings, autonomous Ly readiness brief
//   (PII-free, AI-off deterministic fallback, ZERO "Hoi Ly" chat buttons), fail-closed RBAC & orgMatchesSlug guard,
//   stale-scope export guard, and copyable SHA-256 digests.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  TAX_AUDIT_DOSSIER_FOLDER_VALUES,
  TAX_AUDIT_DOSSIER_STATUS,
  fiscalYearOfDate,
  isGlobalPack,
  isInternationalRegime,
  type TaxAuditDossierExportOut,
  type TaxAuditDossierFolderContract,
  type TaxAuditDossierPreviewOut,
  type TaxAuditDossierReadinessOut,
  type TaxAuditDossierScopeContract,
  type TbSupportingAccountCodeContract,
  type TbSupportingAccountRowContract,
  type TbSupportingBalanceChangeContract,
  type TbSupportingFolderStatusContract,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Switch } from '@ludy/ui/components/switch';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { normalizeOrgCurrency, useOrgCurrency } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import { copyText } from '../../lib/document-request-link.ts';
import { formatDate, formatFileSize, formatMoney } from '../../lib/format.ts';
import { scrollBehavior } from '../../lib/media.ts';
import { decodeBase64ToBlob, shortSha256 } from '../../lib/month-end-hub.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../../lib/stream-hook.ts';
import {
  buildTbRollForwardCsv,
  computeHandoverReadinessMetrics,
  downloadCsvFile,
  tbRollForwardCsvFilename,
} from '../../lib/tb-supporting-csv.ts';
import { toast } from '../../lib/toast.ts';
import { canEnterVoucher } from '../../lib/vouchers.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { CodeText, Empty, ErrorText, LoadError, MoneyText } from '../ui.tsx';
import { PartnerDiscoveryBanner } from './partner-discovery-banner.tsx';

const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';
const ACTION_LINK_CLASS =
  'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';
const SCOPE_PILL_BASE =
  'inline-flex h-auto min-h-11 max-w-full items-center justify-center rounded-lg border px-3.5 py-2 text-left text-xs font-medium whitespace-normal break-words transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

const RAW_UUID_RE = /^(?:(?:party|doc|file|entry):)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INLINE_UUID_RE =
  /(?:\(\s*(?:(?:party|doc|file|entry):)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*\)|(?:(?:party|doc|file|entry):)?\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b)/gi;

/** Fail-closed RBAC check matching finance.tax_audit_dossier.export (owner, admin, member only). */
export function canExportTaxAuditDossier(
  role: string | null | undefined,
  orgLoaded: boolean,
): boolean {
  if (!orgLoaded) return false;
  return canEnterVoucher(role);
}

/** Resolves the API period parameter for month vs fiscal_year export scope. */
export function resolveDossierPeriod(
  scope: TaxAuditDossierScopeContract,
  month: string,
  fiscalYearEndMonth = 12,
): string {
  if (scope === 'month') return month;
  return String(fiscalYearOfDate(`${month}-01`, fiscalYearEndMonth));
}

/** Deterministic fingerprint of preview facts so Ly readiness never re-fetches on noisy SSE invalidations. */
export function computeTaxAuditDossierPreviewDigest(
  preview: Pick<
    TaxAuditDossierPreviewOut,
    | 'scope'
    | 'period'
    | 'legalEntityId'
    | 'periods'
    | 'folderCounts'
    | 'tbAccountStatuses'
    | 'periodStatuses'
    | 'missingSourcePeriods'
    | 'missingSourceFindings'
    | 'originalFileCandidateCount'
  >,
): string {
  const fc = preview.folderCounts;
  const tbPart = preview.tbAccountStatuses
    .map((row) => `${row.accountCode}:${row.folderStatus}:${row.balanceChange}:${row.evidenceCount}`)
    .join(',');
  const bankMismatchedCount = preview.periodStatuses.reduce(
    (sum, row) => sum + row.bankMismatchedCount,
    0,
  );
  const findingsPart = preview.missingSourceFindings
    .map((f) => `${f.code}:${f.folder}:${f.periodYm ?? ''}:${f.severity}`)
    .join(',');
  return [
    preview.scope,
    preview.period,
    preview.legalEntityId,
    preview.periods.join(','),
    fc.invoices,
    fc.bankReconciliation,
    fc.tbSupportingDocs,
    fc.citExpenseEvidence,
    fc.taxFilings,
    tbPart,
    bankMismatchedCount,
    preview.missingSourcePeriods.join(','),
    findingsPart,
    preview.originalFileCandidateCount,
  ].join('|');
}

export interface TbRollForwardKpis {
  readonly trackedAccountCount: number;
  readonly accountsWithBalance: number;
  readonly readyOrCarriedCount: number;
  readonly completeCount: number;
  readonly carriedForwardCount: number;
  readonly attentionRequiredCount: number;
  readonly missingEvidenceCount: number;
  readonly partialSettlementCheckCount: number;
  readonly settledCount: number;
  readonly totalEvidenceCount: number;
  readonly allZero: boolean;
}

/** Computes KPI metrics and OPC zero-state flag using decimal.js (never JS floats). */
export function computeTbRollForwardKpis(
  data: Pick<TbSupportingRollForwardOut, 'summary' | 'accounts'>,
): TbRollForwardKpis {
  const s = data.summary;
  const accountsWithBalance = Math.max(0, s.trackedAccountCount - s.noBalanceCount);
  const readyOrCarriedCount = s.completeCount + s.carriedForwardCount;
  const missingEvidenceCount = s.needsEvidenceCount + s.needsNewEvidenceCount;
  const allZero =
    data.accounts.length > 0 &&
    data.accounts.every(
      (acc) => money(acc.priorClosingNet).isZero() && money(acc.currentClosingNet).isZero(),
    );
  return {
    trackedAccountCount: s.trackedAccountCount,
    accountsWithBalance,
    readyOrCarriedCount,
    completeCount: s.completeCount,
    carriedForwardCount: s.carriedForwardCount,
    attentionRequiredCount: s.attentionRequiredCount,
    missingEvidenceCount,
    partialSettlementCheckCount: s.partialSettlementCheckCount,
    settledCount: s.settledCount,
    totalEvidenceCount: s.totalEvidenceCount,
    allZero,
  };
}

/** Ensures raw internal UUIDs never leak into user-facing source item references, summaries, or filenames. */
export function sanitizeDossierDisplayText(
  value: string | null | undefined,
  fallback: string,
): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || RAW_UUID_RE.test(trimmed)) return fallback;
  const cleaned = trimmed.replace(INLINE_UUID_RE, '').replace(/\s{2,}/g, ' ').trim();
  return cleaned || fallback;
}

/** Formats signed currency delta with exact decimal.js sign inspection (never JS Number math). */
export function formatSignedMoneyDelta(
  deltaNet: string,
  locale: 'vi' | 'en',
  currency = 'VND',
): string {
  const dec = money(deltaNet);
  const formatted = formatMoney(deltaNet, locale, currency);
  if (dec.greaterThan(0)) return `+${formatted}`;
  return formatted;
}

/** Formats signed VND delta with exact decimal.js sign inspection (kept for VN compatibility). */
export function formatSignedVndDelta(deltaNet: string, locale: 'vi' | 'en'): string {
  return formatSignedMoneyDelta(deltaNet, locale, 'VND');
}

function isTbAttentionStatus(status: TbSupportingFolderStatusContract): boolean {
  return (
    status === 'needs_evidence' ||
    status === 'needs_new_evidence' ||
    status === 'partial_settlement_check'
  );
}

function balanceChangeBadgeVariant(
  change: TbSupportingBalanceChangeContract,
): 'secondary' | 'outline' | 'warning' | 'success' {
  switch (change) {
    case 'unchanged':
      return 'secondary';
    case 'increased':
    case 'new_balance':
      return 'warning';
    case 'decreased':
      return 'outline';
    case 'settled_zero':
      return 'success';
  }
}

function folderStatusBadgeVariant(
  status: TbSupportingFolderStatusContract,
): 'success' | 'secondary' | 'warning' | 'destructive' | 'outline' {
  switch (status) {
    case 'complete':
    case 'carried_forward':
      return 'success';
    case 'settled':
      return 'secondary';
    case 'no_balance':
      return 'outline';
    case 'partial_settlement_check':
      return 'warning';
    case 'needs_evidence':
    case 'needs_new_evidence':
      return 'destructive';
  }
}

function folderCountOf(
  preview: Pick<TaxAuditDossierPreviewOut, 'folderCounts'>,
  folder: TaxAuditDossierFolderContract,
): number {
  switch (folder) {
    case '01_Invoices':
      return preview.folderCounts.invoices;
    case '02_Bank_Reconciliation':
      return preview.folderCounts.bankReconciliation;
    case '03_TB_Supporting_Docs':
      return preview.folderCounts.tbSupportingDocs;
    case '04_CIT_Expense_Evidence':
      return preview.folderCounts.citExpenseEvidence;
    case '05_Tax_Filings':
      return preview.folderCounts.taxFilings;
  }
}

function triggerZipDownload(res: Pick<TaxAuditDossierExportOut, 'contentBase64' | 'contentType' | 'fileName'>): void {
  const blob = decodeBase64ToBlob(res.contentBase64, res.contentType);
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = res.fileName;
    document.body.appendChild(anchor);
    anchor.click?.();
    if (typeof anchor.remove === 'function') {
      anchor.remove();
    } else {
      anchor.parentNode?.removeChild(anchor);
    }
  } finally {
    // Defer object URL revocation briefly so Safari/WebKit finishes reading large (up to 20 MB) ZIP blobs.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

interface ExportRecord {
  readonly result: TaxAuditDossierExportOut;
  readonly includeOriginalFiles: boolean;
}

export interface TbSupportingDossierPanelProps {
  slug: string;
  month: string;
  legalEntityId?: string | undefined;
  ready: boolean;
}

function AccountDeepLinks({
  accountCode,
  displayAccountCode,
  isGlobal,
  folderStatus,
  month,
  slug,
}: {
  accountCode: TbSupportingAccountCodeContract;
  displayAccountCode: string;
  isGlobal: boolean;
  folderStatus: TbSupportingFolderStatusContract;
  month: string;
  slug: string;
}) {
  const t = useTranslations('taxAuditDossier.rollForward.links');
  const needsAction = isTbAttentionStatus(folderStatus);
  const ledgerCodes = displayAccountCode
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const resolvedLedgerCodes = ledgerCodes.length > 0 ? ledgerCodes : [accountCode];

  return (
    <div
      className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5"
      data-testid={`tb-account-links-${accountCode}`}
    >
      {accountCode === '131' ? (
        <Link
          to="/$slug/customers"
          params={{ slug }}
          className={ACTION_LINK_CLASS}
          data-testid="tb-link-131-customers"
        >
          <NavIcon name="customers" className="size-3.5" />
          <span>{t('arBalanceConfirm', { code: displayAccountCode })}</span>
        </Link>
      ) : null}

      {accountCode === '331' ? (
        <Link
          to="/$slug/vendors"
          params={{ slug }}
          className={ACTION_LINK_CLASS}
          data-testid="tb-link-331-vendors"
        >
          <NavIcon name="vendors" className="size-3.5" />
          <span>{t('apBalanceConfirm', { code: displayAccountCode })}</span>
        </Link>
      ) : null}

      {accountCode === '141' ? (
        <Link
          to="/$slug/accounting/advances"
          params={{ slug }}
          className={ACTION_LINK_CLASS}
          data-testid="tb-link-141-advances"
        >
          <NavIcon name="payroll" className="size-3.5" />
          <span>{t('employeeAdvances', { code: displayAccountCode })}</span>
        </Link>
      ) : null}

      {accountCode === '242' ? (
        <Link
          to="/$slug/fixed-assets"
          params={{ slug }}
          search={{ period: month }}
          className={ACTION_LINK_CLASS}
          data-testid="tb-link-242-fixed-assets"
        >
          <NavIcon name="fixedAssets" className="size-3.5" />
          <span>{t('fixedAssets242', { code: displayAccountCode })}</span>
        </Link>
      ) : null}

      {resolvedLedgerCodes.map((ledgerCode, idx) => (
        <Link
          key={ledgerCode}
          to="/$slug/ledger"
          params={{ slug }}
          search={{ period: month, report: 'generalLedger', account: ledgerCode }}
          className={ACTION_LINK_CLASS}
          data-testid={
            idx === 0
              ? `tb-link-${accountCode}-ledger`
              : `tb-link-${accountCode}-ledger-${ledgerCode}`
          }
        >
          <NavIcon name="ledger" className="size-3.5" />
          <span>
            {isGlobal
              ? t('generalLedgerGlobal', { code: ledgerCode })
              : t('generalLedger', { code: ledgerCode })}
          </span>
        </Link>
      ))}

      {needsAction ? (
        <Link
          to="/$slug/intake"
          params={{ slug }}
          className={ACTION_LINK_CLASS}
          data-testid={`tb-link-${accountCode}-intake`}
        >
          <ProjectIcon name="upload" className="size-3.5" />
          <span>{t('uploadIntake')}</span>
        </Link>
      ) : null}
    </div>
  );
}

export function TbSupportingDossierPanel({
  slug,
  month,
  legalEntityId,
  ready,
}: TbSupportingDossierPanelProps) {
  const t = useTranslations('taxAuditDossier');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const contextCurrency = useOrgCurrency();
  const baseId = useId();
  const tbTableCaptionId = `${baseId}-tb-rollforward-caption`;
  const includeOriginalsId = `${baseId}-include-originals`;

  const entityKey = `${slug}:${legalEntityId ?? '__default__'}`;
  const [scope, setScope] = useState<TaxAuditDossierScopeContract>('month');
  const [includeOriginalFiles, setIncludeOriginalFiles] = useState(false);
  const [fyEndState, setFyEndState] = useState<{ entityKey: string; endMonth: number }>({
    entityKey,
    endMonth: 12,
  });
  const effectiveFiscalYearEndMonth = fyEndState.entityKey === entityKey ? fyEndState.endMonth : 12;
  const [expandedAccounts, setExpandedAccounts] = useState<ReadonlySet<TbSupportingAccountCodeContract>>(
    () => new Set(),
  );
  const [exportRecord, setExportRecord] = useState<ExportRecord | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [copiedChecksum, setCopiedChecksum] = useState<'zipSha256' | 'manifestSha256' | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);

  const exportRequestIdRef = useRef(0);
  const exportInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedbackRef = useRef<HTMLParagraphElement | null>(null);

  const fiscalYearLabel = useMemo(
    () => resolveDossierPeriod('fiscal_year', month, effectiveFiscalYearEndMonth),
    [month, effectiveFiscalYearEndMonth],
  );
  const dossierPeriod = scope === 'month' ? month : fiscalYearLabel;

  // Reset includeOriginalFiles when switching org or legal entity.
  useEffect(() => {
    setIncludeOriginalFiles(false);
  }, [slug, legalEntityId]);

  // Reset transient expanded rows, export result, stale export guards, and copy timers on org/scope/period/entity change.
  useEffect(() => {
    exportRequestIdRef.current += 1;
    exportInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setExpandedAccounts(new Set());
    setExportRecord(null);
    setExportError(null);
    setIsExporting(false);
    setCopiedChecksum(null);
    setStatusFeedback(null);
  }, [slug, month, legalEntityId, scope, dossierPeriod]);

  // Clear locale-bound copy feedback when switching display language.
  useEffect(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedChecksum(null);
    setStatusFeedback(null);
  }, [locale]);

  // Unmount cleanup: invalidate any in-flight export and cancel pending timers.
  useEffect(() => {
    return () => {
      exportRequestIdRef.current += 1;
      exportInFlightRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const live = useStreamLive();
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak stale cached Global/VN pack, currency, or RBAC across an org switch.
  const orgSlug = orgQuery.data?.slug;
  const orgMatchesSlug =
    orgQuery.isSuccess && Boolean(orgQuery.data) && (orgSlug === undefined || orgSlug === slug);
  const orgMismatchedSlug = Boolean(orgSlug && orgSlug !== slug);
  const orgLoaded = orgMatchesSlug;
  const canExport = canExportTaxAuditDossier(orgQuery.data?.role, orgLoaded);
  const bookCurrency =
    orgMatchesSlug && orgQuery.data?.baseCurrency
      ? normalizeOrgCurrency(orgQuery.data.baseCurrency)
      : contextCurrency;

  const rollForwardInput = useMemo(
    () => ({
      month,
      ...(legalEntityId ? { legalEntityId } : {}),
    }),
    [month, legalEntityId],
  );

  const rollForwardQuery = useQuery<TbSupportingRollForwardOut>({
    ...orpc.financeMonthEnd.tbSupportingRollForward.queryOptions({ input: rollForwardInput }),
    enabled: ready && !orgMismatchedSlug,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const previewInput = useMemo(
    () => ({
      scope,
      period: dossierPeriod,
      ...(legalEntityId ? { legalEntityId } : {}),
    }),
    [scope, dossierPeriod, legalEntityId],
  );

  const previewQuery = useQuery<TaxAuditDossierPreviewOut>({
    ...orpc.financeMonthEnd.taxAuditDossierPreview.queryOptions({ input: previewInput }),
    enabled: ready && !orgMismatchedSlug,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const preview = orgMismatchedSlug ? undefined : previewQuery.data;
  const previewFiscalYearEndMonth = preview?.fiscalYearEndMonth;
  useEffect(() => {
    if (previewFiscalYearEndMonth === undefined) return;
    setFyEndState((prev) =>
      prev.entityKey === entityKey && prev.endMonth === previewFiscalYearEndMonth
        ? prev
        : { entityKey, endMonth: previewFiscalYearEndMonth },
    );
  }, [entityKey, previewFiscalYearEndMonth]);

  const previewDigest = useMemo(
    () => (preview ? computeTaxAuditDossierPreviewDigest(preview) : null),
    [preview],
  );

  const ai = useAiAvailability('finance', { enabled: ready && !orgMismatchedSlug });
  const aiAllowed = ai.status === 'ready';
  const readinessBase = orpc.financeMonthEnd.taxAuditDossierReadiness.queryOptions({
    input: {
      ...previewInput,
      lang: locale,
    },
  });

  const readinessQuery = useQuery<TaxAuditDossierReadinessOut>({
    ...readinessBase,
    queryKey: [...readinessBase.queryKey, previewDigest] as const,
    enabled: ready && !orgMismatchedSlug && previewDigest !== null && aiAllowed,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const readinessData =
    orgMismatchedSlug || !aiAllowed || readinessQuery.isFetching || readinessQuery.isError
      ? undefined
      : readinessQuery.data;
  const aiUsed = aiAllowed && readinessData?.ai === 'used' && !readinessData.fallback;

  const rollForward = orgMismatchedSlug ? undefined : rollForwardQuery.data;
  const displayCurrency = normalizeOrgCurrency(
    rollForward?.bookCurrency ?? preview?.bookCurrency ?? bookCurrency,
  );
  const activeRegime = orgMismatchedSlug ? undefined : (rollForward?.regime ?? preview?.regime);
  const isGlobal =
    activeRegime !== undefined
      ? isInternationalRegime(activeRegime)
      : orgMatchesSlug && isGlobalPack(orgQuery.data);
  const rollForwardKpis = useMemo(
    () => (rollForward ? computeTbRollForwardKpis(rollForward) : null),
    [rollForward],
  );
  const handoverMetrics = useMemo(
    () =>
      preview
        ? computeHandoverReadinessMetrics(preview, scope === 'month' ? rollForward : undefined)
        : null,
    [preview, rollForward, scope],
  );

  const handleExportRollForwardCsv = () => {
    if (!rollForward || orgMismatchedSlug || rollForward.accounts.length === 0) return;
    const csv = buildTbRollForwardCsv(rollForward, {
      locale,
      isGlobal,
      bookCurrency: displayCurrency,
      labels: {
        headers: {
          period: t('handover.csvHeaders.period'),
          priorPeriod: t('handover.csvHeaders.priorPeriod'),
          accountCode: t('handover.csvHeaders.accountCode'),
          accountName: t('handover.csvHeaders.accountName'),
          normalSide: t('handover.csvHeaders.normalSide'),
          currency: t('handover.csvHeaders.currency'),
          priorClosing: t('handover.csvHeaders.priorClosing', { currency: displayCurrency }),
          currentClosing: t('handover.csvHeaders.currentClosing', { currency: displayCurrency }),
          deltaNet: t('handover.csvHeaders.deltaNet', { currency: displayCurrency }),
          balanceChange: t('handover.csvHeaders.balanceChange'),
          folderStatus: t('handover.csvHeaders.folderStatus'),
          originPeriod: t('handover.csvHeaders.originPeriod'),
          carriedFromPeriod: t('handover.csvHeaders.carriedFromPeriod'),
          currentDocs: t('handover.csvHeaders.currentDocs'),
          carriedDocs: t('handover.csvHeaders.carriedDocs'),
          totalDocs: t('handover.csvHeaders.totalDocs'),
          guidance: t('handover.csvHeaders.guidance'),
        },
        changeLabels: {
          unchanged: t('rollForward.change.unchanged'),
          increased: t('rollForward.change.increased'),
          decreased: t('rollForward.change.decreased'),
          settled_zero: t('rollForward.change.settled_zero'),
          new_balance: t('rollForward.change.new_balance'),
        },
        folderStatusLabels: {
          complete: t('rollForward.folderStatus.complete'),
          carried_forward: t('rollForward.folderStatus.carried_forward'),
          needs_evidence: t('rollForward.folderStatus.needs_evidence'),
          needs_new_evidence: t('rollForward.folderStatus.needs_new_evidence'),
          partial_settlement_check: t('rollForward.folderStatus.partial_settlement_check'),
          settled: t('rollForward.folderStatus.settled'),
          no_balance: t('rollForward.folderStatus.no_balance'),
        },
      },
    });
    const fileName = tbRollForwardCsvFilename(slug, month);
    downloadCsvFile(fileName, csv);
    setStatusFeedback(
      t('handover.exportCsvSuccess', {
        count: String(rollForward.accounts.length),
        fileName,
      }),
    );
    feedbackRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
  };

  const localDeterministicReadiness = useMemo(() => {
    if (!preview) return '';
    const fc = preview.folderCounts;
    const totalFiles =
      fc.invoices +
      fc.bankReconciliation +
      fc.tbSupportingDocs +
      fc.citExpenseEvidence +
      fc.taxFilings;
    const warningCount = preview.missingSourceFindings.filter(
      (f) => f.severity === 'warning',
    ).length;
    const tbAttention = preview.tbAccountStatuses.filter((a) =>
      isTbAttentionStatus(a.folderStatus),
    ).length;
    if (warningCount === 0 && tbAttention === 0) {
      return t(isGlobal ? 'lyReadiness.global.fallbackReady' : 'lyReadiness.fallbackReady', {
        period: preview.period,
        folders: String(totalFiles),
      });
    }
    return t(isGlobal ? 'lyReadiness.global.fallbackAttention' : 'lyReadiness.fallbackAttention', {
      period: preview.period,
      warnings: String(warningCount),
      tbAttention: String(tbAttention),
    });
  }, [preview, isGlobal, t]);

  const serverSummarySafeForRegime =
    aiUsed ||
    !isGlobal ||
    (preview?.regime !== undefined && isInternationalRegime(preview.regime));
  const readinessText =
    (serverSummarySafeForRegime ? readinessData?.summary?.trim() : '') ||
    localDeterministicReadiness;

  const toggleAccount = (accountCode: TbSupportingAccountCodeContract) => {
    setExpandedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(accountCode)) next.delete(accountCode);
      else next.add(accountCode);
      return next;
    });
  };

  const scheduleCopyReset = () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopiedChecksum(null);
      copyTimerRef.current = null;
    }, 2_500);
  };

  const handleCopyDigest = async (
    field: 'zipSha256' | 'manifestSha256',
    value: string,
    label: string,
  ) => {
    const reqId = exportRequestIdRef.current;
    const ok = await copyText(value, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
    });
    if (reqId !== exportRequestIdRef.current) return;
    if (ok) {
      setCopiedChecksum(field);
      setStatusFeedback(t('exportCard.copyChecksumSuccess', { label }));
      scheduleCopyReset();
      feedbackRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    } else {
      toast(t('exportCard.copyChecksumFailed'), 'error');
    }
  };

  const handleExportDossier = async () => {
    if (!canExport || !preview || orgMismatchedSlug || exportInFlightRef.current) return;
    exportInFlightRef.current = true;
    const reqId = ++exportRequestIdRef.current;
    const requestedOriginals = includeOriginalFiles;
    setIsExporting(true);
    setExportError(null);

    try {
      const res = await client.financeMonthEnd.taxAuditDossierExport({
        scope,
        period: dossierPeriod,
        ...(legalEntityId ? { legalEntityId } : {}),
        includeOriginalFiles: requestedOriginals,
      });
      if (reqId !== exportRequestIdRef.current) return;
      triggerZipDownload(res);
      setExportRecord({ result: res, includeOriginalFiles: requestedOriginals });
      setStatusFeedback(
        t('exportCard.exportSuccessStatus', {
          fileName: res.fileName,
          entryCount: String(res.entryCount),
          size: formatFileSize(res.sizeBytes, locale),
        }),
      );
      feedbackRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    } catch (err) {
      if (reqId !== exportRequestIdRef.current) return;
      setExportError(errorMessage(err));
    } finally {
      if (reqId === exportRequestIdRef.current) {
        exportInFlightRef.current = false;
        setIsExporting(false);
      }
    }
  };

  const rollForwardPending =
    orgMismatchedSlug || (!rollForwardQuery.isError && (!ready || rollForwardQuery.isPending));
  const previewPending =
    orgMismatchedSlug || (!previewQuery.isError && (!ready || previewQuery.isPending));

  const rollForwardBadgeVariant: 'success' | 'warning' | 'destructive' | 'secondary' = !rollForwardKpis
    ? 'secondary'
    : rollForwardKpis.allZero
      ? 'secondary'
      : rollForwardKpis.missingEvidenceCount > 0
        ? 'destructive'
        : rollForwardKpis.attentionRequiredCount > 0
          ? 'warning'
          : 'success';

  const rollForwardBadgeLabel = !rollForwardKpis
    ? ''
    : rollForwardKpis.allZero
      ? t('rollForward.overallZero')
      : rollForwardKpis.attentionRequiredCount > 0
        ? t('rollForward.overallAttention', {
            count: String(rollForwardKpis.attentionRequiredCount),
          })
        : t('rollForward.overallReady');

  const renderAccountRow = (row: TbSupportingAccountRowContract) => {
    const isExpanded = expandedAccounts.has(row.accountCode);
    const detailRowId = `${baseId}-tb-detail-${row.accountCode}`;
    const displayCode = row.displayAccountCode ?? row.accountCode;
    const accountLabel = isGlobal
      ? t('rollForward.accountPrefixGlobal', { code: displayCode })
      : t('rollForward.accountPrefix', { code: displayCode });
    const accountName = locale === 'en' ? row.accountNameEn : row.accountNameVi;
    const visibleToggleLabel = `${accountLabel} ${accountName}`;
    const guidance = locale === 'en' ? row.guidanceEn : row.guidanceVi;
    const deltaDec = money(row.deltaNet);

    return (
      <Fragment key={row.accountCode}>
        <TableRow data-testid={`tb-account-row-${row.accountCode}`}>
          <TableCell className="whitespace-normal">
            <button
              type="button"
              aria-expanded={isExpanded}
              aria-controls={isExpanded ? detailRowId : undefined}
              aria-label={`${visibleToggleLabel} (${
                isExpanded
                  ? t('rollForward.collapseRow', { code: displayCode })
                  : t('rollForward.expandRow', { code: displayCode })
              })`}
              onClick={() => toggleAccount(row.accountCode)}
              data-testid={`tb-account-toggle-${row.accountCode}`}
              className="flex min-h-11 w-full items-center gap-2 rounded-md py-1.5 text-left transition-colors motion-reduce:transition-none hover:text-link focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              <NavIcon
                name={isExpanded ? 'expand' : 'chevronRight'}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 break-words">
                <CodeText className="font-semibold text-foreground">{accountLabel}</CodeText>{' '}
                <span className="ml-1 text-xs text-muted-foreground">{accountName}</span>
              </span>
            </button>
          </TableCell>
          <TableCell className="text-right" data-testid={`tb-prior-${row.accountCode}`}>
            <MoneyText>{formatMoney(row.priorClosingNet, locale, displayCurrency)}</MoneyText>
          </TableCell>
          <TableCell className="text-right" data-testid={`tb-current-${row.accountCode}`}>
            <MoneyText className="font-medium text-foreground">
              {formatMoney(row.currentClosingNet, locale, displayCurrency)}
            </MoneyText>
          </TableCell>
          <TableCell className="text-right" data-testid={`tb-delta-${row.accountCode}`}>
            <div className="inline-flex flex-col items-end gap-0.5">
              <MoneyText
                className={
                  deltaDec.isZero()
                    ? 'text-muted-foreground'
                    : deltaDec.greaterThan(0)
                      ? 'text-foreground'
                      : 'text-success'
                }
              >
                {formatSignedMoneyDelta(row.deltaNet, locale, displayCurrency)}
              </MoneyText>
              <span
                className="font-mono text-[11px] uppercase text-muted-foreground"
                data-testid={`tb-delta-currency-${row.accountCode}`}
              >
                {displayCurrency}
              </span>
            </div>
          </TableCell>
          <TableCell className="whitespace-normal">
            <Badge
              variant={balanceChangeBadgeVariant(row.balanceChange)}
              className={WRAP_BADGE_CLASS}
              data-testid={`tb-change-badge-${row.accountCode}`}
            >
              {t(`rollForward.change.${row.balanceChange}`)}
            </Badge>
          </TableCell>
          <TableCell className="whitespace-normal">
            <Badge
              variant={folderStatusBadgeVariant(row.folderStatus)}
              className={WRAP_BADGE_CLASS}
              data-testid={`tb-status-badge-${row.accountCode}`}
            >
              {t(`rollForward.folderStatus.${row.folderStatus}`)}
            </Badge>
          </TableCell>
          <TableCell className="text-right">
            <div className="flex flex-col items-end gap-0.5">
              <span className="font-mono text-xs font-medium text-foreground tabular-nums">
                {t('rollForward.evidenceCount', { count: String(row.totalEvidenceCount) })}
              </span>
              {row.carriedEvidenceCount > 0 ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t('rollForward.evidenceCarriedHint', {
                    carried: String(row.carriedEvidenceCount),
                  })}
                </span>
              ) : null}
            </div>
          </TableCell>
        </TableRow>

        {isExpanded ? (
          <TableRow
            id={detailRowId}
            className="hover:bg-transparent"
            data-testid={`tb-account-details-${row.accountCode}`}
          >
            <TableCell colSpan={7} className="whitespace-normal bg-muted/20 p-3">
              <div className="space-y-3">
                <p
                  className="break-words text-sm leading-relaxed text-foreground"
                  data-testid={`tb-guidance-${row.accountCode}`}
                >
                  {guidance}
                </p>

                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {row.originPeriodYm ? (
                    <Badge
                      variant="outline"
                      className={WRAP_BADGE_CLASS}
                      data-testid={`tb-origin-period-${row.accountCode}`}
                    >
                      {t('rollForward.originPeriod', { period: row.originPeriodYm })}
                    </Badge>
                  ) : null}
                  {row.carriedFromPeriodYm ? (
                    <Badge
                      variant="secondary"
                      className={WRAP_BADGE_CLASS}
                      data-testid={`tb-carried-period-${row.accountCode}`}
                    >
                      {t('rollForward.carriedFromPeriod', { period: row.carriedFromPeriodYm })}
                    </Badge>
                  ) : null}
                  <span className="tabular-nums">
                    {t('rollForward.evidenceBreakdown', {
                      current: String(row.currentPeriodEvidenceCount),
                      carried: String(row.carriedEvidenceCount),
                    })}
                  </span>
                </div>

                {row.evidenceTruncated ? (
                  <Alert
                    className="border-warning/40 bg-warning/10 text-foreground"
                    data-testid={`tb-truncated-${row.accountCode}`}
                  >
                    <AlertDescription className="text-xs text-foreground">
                      {t('rollForward.evidenceTruncated')}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {row.evidence.length === 0 ? (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid={`tb-evidence-empty-${row.accountCode}`}
                  >
                    {t('rollForward.evidenceEmpty')}
                  </p>
                ) : (
                  <ul
                    className="space-y-2"
                    data-testid={`tb-evidence-list-${row.accountCode}`}
                  >
                    {row.evidence.map((item, idx) => {
                      const safeRef = sanitizeDossierDisplayText(item.reference, '#');
                      const safeSummary = sanitizeDossierDisplayText(item.summary, '');
                      const safeFilename = item.filename
                        ? sanitizeDossierDisplayText(item.filename, '')
                        : '';
                      return (
                        <li
                          key={`${row.accountCode}-${item.source}-${item.date}-${idx}`}
                          className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-2.5 sm:flex-row sm:items-center sm:justify-between"
                          data-testid={`tb-evidence-item-${row.accountCode}-${idx}`}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                                {isGlobal && item.source === 'tax_risk_explanation'
                                  ? t('rollForward.global.taxRiskExplanationSource')
                                  : t(`rollForward.sources.${item.source}`)}
                              </Badge>
                              <CodeText className="text-xs font-semibold text-foreground">
                                {safeRef}
                              </CodeText>
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {formatDate(item.date, locale)}
                              </span>
                              <Badge variant="secondary" className={WRAP_BADGE_CLASS}>
                                {t('rollForward.itemPeriod', { period: item.periodYm })}
                              </Badge>
                              {item.carriedForward ? (
                                <Badge variant="success" className={WRAP_BADGE_CLASS}>
                                  {t('rollForward.carriedItemBadge')}
                                </Badge>
                              ) : null}
                            </div>
                            {safeSummary ? (
                              <p className="break-words text-xs text-foreground">{safeSummary}</p>
                            ) : null}
                            {safeFilename ? (
                              <p className="break-words text-xs text-muted-foreground">
                                <ProjectIcon name="file" className="mr-1 inline size-3.5 align-text-bottom" />
                                {safeFilename}
                              </p>
                            ) : null}
                          </div>
                          {item.amount !== null ? (
                            <div className="shrink-0 text-right">
                              <MoneyText className="text-xs font-semibold text-foreground">
                                {formatMoney(item.amount, locale, displayCurrency)}
                              </MoneyText>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}

                <AccountDeepLinks
                  accountCode={row.accountCode}
                  displayAccountCode={displayCode}
                  isGlobal={isGlobal}
                  folderStatus={row.folderStatus}
                  month={month}
                  slug={slug}
                />
              </div>
            </TableCell>
          </TableRow>
        ) : null}
      </Fragment>
    );
  };

  return (
    <div className="space-y-4" data-testid="tb-supporting-dossier-panel">
      {/* Persistent polite live region for export and checksum copy feedback */}
      <p
        ref={feedbackRef}
        role="status"
        aria-live="polite"
        data-testid="dossier-status-feedback"
        className={
          statusFeedback
            ? 'rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs font-medium text-success'
            : 'sr-only'
        }
      >
        {statusFeedback ?? ''}
      </p>

      {/* Card 1: 7-account Balance-Sheet Supporting-Docs Roll-Forward */}
      <Card className="space-y-4 p-4" data-testid="tb-rollforward-card">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">
                {isGlobal ? t('rollForward.global.title') : t('rollForward.title')}
              </h2>
              {rollForwardKpis ? (
                <Badge
                  variant={rollForwardBadgeVariant}
                  className={WRAP_BADGE_CLASS}
                  data-testid="tb-rollforward-overall-badge"
                >
                  {rollForwardBadgeLabel}
                </Badge>
              ) : null}
            </div>
            <p className="text-sm text-muted-foreground">
              {t(isGlobal ? 'rollForward.global.subtitle' : 'rollForward.subtitle', {
                month,
                priorMonth: rollForward?.priorMonth ?? month,
              })}
            </p>
          </div>
          {rollForward && rollForwardKpis ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={rollForward.accounts.length === 0}
              onClick={handleExportRollForwardCsv}
              aria-label={`${t('handover.exportCsvButton')} (${month}, ${displayCurrency})`}
              className="h-auto min-h-11 max-w-full shrink-0 whitespace-normal py-2 text-left"
              data-testid="tb-rollforward-export-csv-btn"
            >
              <ProjectIcon name="download" className="mr-1.5 size-4 shrink-0" />
              <span>{t('handover.exportCsvButton')}</span>
            </Button>
          ) : null}
        </div>

        {rollForwardPending ? (
          <div className="space-y-2" data-testid="tb-rollforward-loading">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-36 w-full" />
          </div>
        ) : rollForwardQuery.isError ? (
          <LoadError
            error={rollForwardQuery.error}
            refetch={() => void rollForwardQuery.refetch()}
            isFetching={rollForwardQuery.isFetching}
          />
        ) : rollForward && rollForwardKpis ? (
          <div className="space-y-4">
            <StatStrip columns={4} data-testid="tb-rollforward-stat-strip">
              <StatCard
                density="compact"
                label={t('rollForward.kpi.accountsWithBalance')}
                value={t('rollForward.kpi.accountsWithBalanceValue', {
                  active: String(rollForwardKpis.accountsWithBalance),
                  total: String(rollForwardKpis.trackedAccountCount),
                })}
                data-testid="tb-kpi-accounts-with-balance"
              />
              <StatCard
                density="compact"
                label={t('rollForward.kpi.readyOrCarried')}
                value={String(rollForwardKpis.readyOrCarriedCount)}
                hint={t('rollForward.kpi.readyOrCarriedHint', {
                  complete: String(rollForwardKpis.completeCount),
                  carried: String(rollForwardKpis.carriedForwardCount),
                })}
                data-testid="tb-kpi-ready-or-carried"
              />
              <StatCard
                density="compact"
                label={t('rollForward.kpi.needsAttention')}
                value={
                  <span
                    className={
                      rollForwardKpis.attentionRequiredCount > 0
                        ? 'text-destructive'
                        : undefined
                    }
                  >
                    {String(rollForwardKpis.attentionRequiredCount)}
                  </span>
                }
                hint={t('rollForward.kpi.needsAttentionHint', {
                  missing: String(rollForwardKpis.missingEvidenceCount),
                  partial: String(rollForwardKpis.partialSettlementCheckCount),
                })}
                data-testid="tb-kpi-needs-attention"
              />
              <StatCard
                density="compact"
                label={t('rollForward.kpi.settled')}
                value={String(rollForwardKpis.settledCount)}
                hint={t('rollForward.kpi.settledHint', {
                  evidence: String(rollForwardKpis.totalEvidenceCount),
                })}
                data-testid="tb-kpi-settled"
              />
            </StatStrip>

            {rollForwardKpis.allZero ? (
              <div data-testid="tb-rollforward-zero-state">
                <Empty
                  title={t('rollForward.emptyTitle')}
                  hint={t(isGlobal ? 'rollForward.global.emptyBody' : 'rollForward.emptyBody', {
                    month,
                  })}
                />
              </div>
            ) : (
              <Table
                container={{
                  tabIndex: 0,
                  role: 'region',
                  'aria-labelledby': tbTableCaptionId,
                }}
                data-testid="tb-rollforward-table"
              >
                <TableCaption id={tbTableCaptionId} className="sr-only">
                  {t(isGlobal ? 'rollForward.global.tableCaption' : 'rollForward.tableCaption', {
                    month,
                  })}
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('rollForward.columns.account')}</TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('rollForward.columns.priorClosing')}
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('rollForward.columns.currentClosing')}
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('rollForward.columns.delta')} ({displayCurrency})
                    </TableHead>
                    <TableHead scope="col">{t('rollForward.columns.change')}</TableHead>
                    <TableHead scope="col">{t('rollForward.columns.folderStatus')}</TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('rollForward.columns.evidence')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>{rollForward.accounts.map((row) => renderAccountRow(row))}</TableBody>
              </Table>
            )}
          </div>
        ) : (
          <Empty
            title={t('rollForward.emptyTitle')}
            hint={t(isGlobal ? 'rollForward.global.emptyBody' : 'rollForward.emptyBody', {
              month,
            })}
          />
        )}
      </Card>

      {/* Card 2: 1-Click 5-Folder Supporting Pack / Tax-Audit Dossier ZIP Export */}
      <Card className="space-y-4 p-4" data-testid="tax-audit-dossier-export-card">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">
                {isGlobal ? t('exportCard.global.title') : t('exportCard.title')}
              </h2>
              <Badge
                variant="outline"
                className={WRAP_BADGE_CLASS}
                data-testid="dossier-status-badge"
              >
                <NavIcon name="signVerify" className="mr-1 size-3.5 shrink-0" />
                {isGlobal ? t('exportCard.global.statusBadge') : t('exportCard.statusBadge')}
              </Badge>
            </div>
            <p className="text-sm text-muted-foreground">
              {isGlobal ? t('exportCard.global.subtitle') : t('exportCard.subtitle')}
            </p>
          </div>
        </div>

        {/* Scope selector & optional original files toggle */}
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div
              role="group"
              aria-label={
                isGlobal ? t('exportCard.global.scopeGroupLabel') : t('exportCard.scopeGroupLabel')
              }
              className="flex flex-wrap items-center gap-2"
              data-testid="dossier-scope-selector"
            >
              <button
                type="button"
                aria-pressed={scope === 'month'}
                onClick={() => setScope('month')}
                data-testid="dossier-scope-month"
                className={cn(
                  SCOPE_PILL_BASE,
                  scope === 'month'
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                {t('exportCard.scopeMonth', { month })}
              </button>
              <button
                type="button"
                aria-pressed={scope === 'fiscal_year'}
                onClick={() => setScope('fiscal_year')}
                data-testid="dossier-scope-fiscal_year"
                className={cn(
                  SCOPE_PILL_BASE,
                  scope === 'fiscal_year'
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                {t('exportCard.scopeFiscalYear', { year: fiscalYearLabel })}
              </button>
            </div>
            {scope === 'fiscal_year' && preview && preview.periods.length > 1 ? (
              <p
                className="text-xs text-muted-foreground tabular-nums"
                data-testid="dossier-fiscal-year-range"
              >
                {t('exportCard.fiscalYearRangeHint', {
                  count: String(preview.periods.length),
                  from: preview.periods[0] ?? '',
                  to: preview.periods[preview.periods.length - 1] ?? '',
                })}
              </p>
            ) : null}
          </div>

          <div className="flex min-w-0 items-start gap-2.5 sm:items-center">
            <Switch
              id={includeOriginalsId}
              checked={includeOriginalFiles}
              onCheckedChange={setIncludeOriginalFiles}
              data-testid="dossier-include-originals-switch"
            />
            <div className="min-w-0 space-y-0.5">
              <Label
                htmlFor={includeOriginalsId}
                className="block cursor-pointer break-words text-xs font-medium text-foreground"
              >
                {t('exportCard.includeOriginalsLabel')}
              </Label>
              {preview ? (
                <p
                  className="break-words text-xs text-muted-foreground tabular-nums"
                  data-testid="dossier-originals-estimate"
                >
                  {preview.originalFileCandidateCount > 0
                    ? t('exportCard.includeOriginalsHint', {
                        count: String(preview.originalFileCandidateCount),
                        size: formatFileSize(preview.estimatedOriginalFilesBytes, locale),
                      })
                    : t('exportCard.includeOriginalsEmptyHint')}
                </p>
              ) : null}
            </div>
          </div>
        </div>

        {/* Non-filing DECLARATION_NOT_SENT banner */}
        <Alert
          className="border-warning/40 bg-warning/10 text-foreground"
          data-testid="dossier-non-filing-banner"
        >
          <AlertTitle className="flex flex-wrap items-center gap-2 break-words text-sm font-semibold text-foreground">
            <span>{t('exportCard.nonFilingTitle')}</span>
            <CodeText className="text-xs font-medium text-muted-foreground" data-testid="dossier-status-code">
              {preview?.status ?? TAX_AUDIT_DOSSIER_STATUS}
            </CodeText>
          </AlertTitle>
          <AlertDescription className="break-words text-xs leading-relaxed text-foreground">
            {!isGlobal && locale === 'vi' && preview?.nonFilingBannerVi
              ? preview.nonFilingBannerVi
              : isGlobal
                ? t('exportCard.global.nonFilingBanner')
                : t('exportCard.nonFilingBanner')}
          </AlertDescription>
        </Alert>

        {previewPending ? (
          <div className="space-y-2" data-testid="dossier-preview-loading">
            <Skeleton className="h-28 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : previewQuery.isError ? (
          <LoadError
            error={previewQuery.error}
            refetch={() => void previewQuery.refetch()}
            isFetching={previewQuery.isFetching}
          />
        ) : preview ? (
          <div className="space-y-4">
            {/* 5-Folder Live Preview Counts */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  {t('exportCard.foldersHeading')}
                </h3>
                <span className="text-xs text-muted-foreground">
                  {t('exportCard.manifestHint')}
                </span>
              </div>
              <ul
                className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5"
                data-testid="dossier-folders-grid"
              >
                {TAX_AUDIT_DOSSIER_FOLDER_VALUES.map((folder) => {
                  const count = folderCountOf(preview, folder);
                  return (
                    <li
                      key={folder}
                      className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3"
                      data-testid={`dossier-folder-${folder}`}
                    >
                      <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                          <CodeText className="break-all text-xs font-semibold text-foreground">
                            {t(`exportCard.folders.${folder}.name`)}
                          </CodeText>
                          <Badge
                            variant="secondary"
                            className="shrink-0 tabular-nums"
                            data-testid={`dossier-folder-count-${folder}`}
                          >
                            {t('exportCard.folderFileCount', { count: String(count) })}
                          </Badge>
                        </div>
                        <p className="break-words text-xs leading-snug text-muted-foreground">
                          {isGlobal
                            ? t(`exportCard.global.folders.${folder}.description`)
                            : t(`exportCard.folders.${folder}.description`)}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>

            {/* Missing-Source Warnings */}
            {preview.missingSourceFindings.length > 0 || preview.missingSourcePeriods.length > 0 ? (
              <Alert
                className="border-warning/40 bg-warning/10 text-foreground"
                data-testid="dossier-missing-sources-warning"
              >
                <AlertTitle className="break-words text-sm font-semibold text-foreground">
                  {t('exportCard.missingTitle', {
                    count: String(preview.missingSourceFindings.length),
                  })}
                </AlertTitle>
                <AlertDescription className="mt-2 space-y-2 text-xs text-foreground">
                  {preview.missingSourcePeriods.length > 0 ? (
                    <p
                      className="break-words font-medium"
                      data-testid="dossier-missing-periods"
                    >
                      {t('exportCard.missingPeriodsLabel', {
                        periods: preview.missingSourcePeriods.join(', '),
                      })}
                    </p>
                  ) : null}
                  {preview.missingSourceFindings.length > 0 ? (
                    <ul className="space-y-1.5" data-testid="dossier-missing-findings-list">
                      {preview.missingSourceFindings.map((finding, idx) => (
                        <li
                          key={`${finding.code}-${finding.folder}-${finding.periodYm ?? 'all'}-${idx}`}
                          className="flex flex-wrap items-start gap-1.5 break-words"
                          data-testid={`dossier-missing-finding-${finding.code}`}
                        >
                          <Badge
                            variant={finding.severity === 'warning' ? 'warning' : 'secondary'}
                            className={WRAP_BADGE_CLASS}
                          >
                            {finding.severity === 'warning'
                              ? t('exportCard.severityWarning')
                              : t('exportCard.severityInfo')}
                          </Badge>
                          <CodeText className="text-xs text-muted-foreground">
                            {finding.folder}
                          </CodeText>
                          <span className="min-w-0 flex-1 break-words text-foreground">
                            {locale === 'en' ? finding.messageEn : finding.messageVi}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </AlertDescription>
              </Alert>
            ) : null}

            {/* Autonomous Ly PII-free Readiness Brief (DESIGN.md 1.1: ZERO "Hoi Ly" chat buttons) */}
            <ProposalSurface
              as="section"
              proposed={aiUsed}
              data-testid="dossier-ly-readiness"
              data-ai-mode={aiUsed ? 'ai' : 'fallback'}
            >
              <CoworkerAttribution
                coworker="finance"
                title={isGlobal ? t('lyReadiness.global.title') : t('lyReadiness.title')}
                titleAs="h3"
                badgeLabel={aiUsed ? t('lyReadiness.aiBadge') : t('lyReadiness.fallbackBadge')}
                badgeVariant={aiUsed ? 'proposal' : 'secondary'}
                source={aiUsed ? t('lyReadiness.aiSource') : t('lyReadiness.fallbackSource')}
                tag={aiUsed ? 'ai' : 'rule'}
              />
              <p
                className="mt-2 break-words text-sm leading-relaxed text-foreground"
                data-testid="dossier-ly-readiness-text"
              >
                {readinessText}
              </p>
            </ProposalSurface>

            {/* Accountant Handover Readiness badge strip */}
            {handoverMetrics ? (
              <div
                role="region"
                aria-label={t('handover.stripLabel')}
                className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
                data-testid="dossier-handover-readiness-strip"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('handover.stripTitle')}
                  </span>
                  <Badge
                    variant={handoverMetrics.overallState === 'ready' ? 'success' : 'warning'}
                    className={WRAP_BADGE_CLASS}
                    data-testid="dossier-handover-status-badge"
                  >
                    {handoverMetrics.overallState === 'ready'
                      ? t('handover.statusReady')
                      : t('handover.statusAttention')}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant={handoverMetrics.allPeriodsLocked ? 'success' : 'warning'}
                    className={WRAP_BADGE_CLASS}
                    data-testid="handover-badge-lock"
                  >
                    {handoverMetrics.allPeriodsLocked
                      ? t('handover.periodLocked', {
                          locked: String(handoverMetrics.lockedPeriods),
                          total: String(handoverMetrics.totalPeriods),
                        })
                      : t('handover.periodUnlocked', {
                          locked: String(handoverMetrics.lockedPeriods),
                          total: String(handoverMetrics.totalPeriods),
                        })}
                  </Badge>
                  <Badge
                    variant={handoverMetrics.tbAttentionCount === 0 ? 'success' : 'warning'}
                    className={WRAP_BADGE_CLASS}
                    data-testid="handover-badge-tb"
                  >
                    {t('handover.tbRatio', {
                      ready: String(handoverMetrics.tbReadyCount),
                      total: String(handoverMetrics.tbTrackedCount),
                    })}
                  </Badge>
                  <Badge
                    variant={
                      handoverMetrics.bankMismatchedCount > 0
                        ? 'destructive'
                        : handoverMetrics.bankCheckedCount > 0
                          ? 'success'
                          : 'secondary'
                    }
                    className={WRAP_BADGE_CLASS}
                    data-testid="handover-badge-bank"
                  >
                    {handoverMetrics.bankMismatchedCount > 0
                      ? t('handover.bankMismatch', {
                          mismatched: String(handoverMetrics.bankMismatchedCount),
                          checked: String(handoverMetrics.bankCheckedCount),
                        })
                      : handoverMetrics.bankCheckedCount > 0
                        ? t('handover.bankMatched', {
                            checked: String(handoverMetrics.bankCheckedCount),
                          })
                        : t('handover.bankNoStatements')}
                  </Badge>
                  <Badge
                    variant={handoverMetrics.missingWarningCount > 0 ? 'warning' : 'success'}
                    className={WRAP_BADGE_CLASS}
                    data-testid="handover-badge-missing"
                  >
                    {handoverMetrics.missingWarningCount > 0
                      ? t('handover.missingWarnings', {
                          count: String(handoverMetrics.missingWarningCount),
                        })
                      : t('handover.missingNone')}
                  </Badge>
                  <Badge
                    variant="outline"
                    className={WRAP_BADGE_CLASS}
                    data-testid="handover-badge-coversheet"
                  >
                    {t('handover.coverSheetIncluded', { currency: displayCurrency })}
                  </Badge>
                  <Badge
                    variant="outline"
                    className={WRAP_BADGE_CLASS}
                    data-testid="handover-badge-signoff"
                  >
                    {t('handover.humanSignOffRequired')}
                  </Badge>
                </div>
              </div>
            ) : null}

            {/* 1-Click Export Button & Fail-Closed RBAC Notice */}
            <div className="space-y-3 border-t border-border pt-3">
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="default"
                  disabled={!canExport || isExporting}
                  loading={isExporting}
                  onClick={() => void handleExportDossier()}
                  className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left"
                  data-testid="dossier-export-btn"
                >
                  <ProjectIcon name="download" className="mr-1.5 size-4 shrink-0" />
                  <span>
                    {isExporting
                      ? isGlobal
                        ? t('exportCard.global.exportingButton')
                        : t('exportCard.exportingButton')
                      : isGlobal
                        ? t('exportCard.global.exportButton')
                        : t('exportCard.exportButton')}
                  </span>
                </Button>

                {orgLoaded && !canExport ? (
                  <p
                    className="min-w-0 flex-1 break-words text-xs text-muted-foreground"
                    data-testid="dossier-export-viewer-readonly"
                  >
                    {isGlobal
                      ? t('exportCard.global.viewerReadOnlyHint')
                      : t('exportCard.viewerReadOnlyHint')}
                  </p>
                ) : null}
              </div>

              {exportError ? (
                <div data-testid="dossier-export-error">
                  <ErrorText>{exportError}</ErrorText>
                </div>
              ) : null}

              {exportRecord ? (
                <div
                  className="space-y-3 rounded-lg border border-success/30 bg-success/10 p-3 text-xs"
                  data-testid="dossier-export-result"
                >
                  <div className="space-y-1">
                    <p className="font-semibold text-foreground">
                      {isGlobal
                        ? t('exportCard.global.exportSuccessTitle')
                        : t('exportCard.exportSuccessTitle')}
                    </p>
                    <p
                      className="break-words text-muted-foreground tabular-nums"
                      data-testid="dossier-export-meta"
                    >
                      {t('exportCard.exportMeta', {
                        fileName: exportRecord.result.fileName,
                        entryCount: String(exportRecord.result.entryCount),
                        size: formatFileSize(exportRecord.result.sizeBytes, locale),
                      })}
                    </p>
                    {exportRecord.includeOriginalFiles ||
                    exportRecord.result.originalFilesIncludedCount > 0 ||
                    exportRecord.result.originalFilesSkippedCount > 0 ? (
                      <p
                        className="break-words text-foreground tabular-nums"
                        data-testid="dossier-export-originals-summary"
                      >
                        {t('exportCard.originalsSummary', {
                          included: String(exportRecord.result.originalFilesIncludedCount),
                          skipped: String(exportRecord.result.originalFilesSkippedCount),
                        })}
                      </p>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card p-2.5">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <span className="block text-xs font-medium text-muted-foreground">
                          {t('exportCard.zipSha256Label')}
                        </span>
                        <CodeText
                          className="block break-all text-xs text-foreground"
                          title={exportRecord.result.zipSha256}
                          data-testid="dossier-zip-sha256"
                        >
                          {shortSha256(exportRecord.result.zipSha256)}
                        </CodeText>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`${
                          copiedChecksum === 'zipSha256'
                            ? t('exportCard.copiedChecksum')
                            : t('exportCard.copyChecksum')
                        } ${t('exportCard.zipSha256Label')}`}
                        className="h-auto min-h-11 shrink-0 whitespace-normal py-2"
                        onClick={() =>
                          void handleCopyDigest(
                            'zipSha256',
                            exportRecord.result.zipSha256,
                            t('exportCard.zipSha256Label'),
                          )
                        }
                        data-testid="dossier-copy-zip-sha256"
                      >
                        {copiedChecksum === 'zipSha256' ? (
                          <ProjectIcon name="check" className="mr-1.5 size-4 shrink-0" />
                        ) : (
                          <ProjectIcon name="template" className="mr-1.5 size-4 shrink-0" />
                        )}
                        <span>
                          {copiedChecksum === 'zipSha256'
                            ? t('exportCard.copiedChecksum')
                            : t('exportCard.copyChecksum')}
                        </span>
                      </Button>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card p-2.5">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <span className="block text-xs font-medium text-muted-foreground">
                          {t('exportCard.manifestSha256Label')}
                        </span>
                        <CodeText
                          className="block break-all text-xs text-foreground"
                          title={exportRecord.result.manifestSha256}
                          data-testid="dossier-manifest-sha256"
                        >
                          {shortSha256(exportRecord.result.manifestSha256)}
                        </CodeText>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`${
                          copiedChecksum === 'manifestSha256'
                            ? t('exportCard.copiedChecksum')
                            : t('exportCard.copyChecksum')
                        } ${t('exportCard.manifestSha256Label')}`}
                        className="h-auto min-h-11 shrink-0 whitespace-normal py-2"
                        onClick={() =>
                          void handleCopyDigest(
                            'manifestSha256',
                            exportRecord.result.manifestSha256,
                            t('exportCard.manifestSha256Label'),
                          )
                        }
                        data-testid="dossier-copy-manifest-sha256"
                      >
                        {copiedChecksum === 'manifestSha256' ? (
                          <ProjectIcon name="check" className="mr-1.5 size-4 shrink-0" />
                        ) : (
                          <ProjectIcon name="template" className="mr-1.5 size-4 shrink-0" />
                        )}
                        <span>
                          {copiedChecksum === 'manifestSha256'
                            ? t('exportCard.copiedChecksum')
                            : t('exportCard.copyChecksum')}
                        </span>
                      </Button>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </Card>

      <PartnerDiscoveryBanner
        touchpoint="dossier"
        slug={slug}
        role={orgMatchesSlug ? orgQuery.data?.role : undefined}
        localizationPack={orgMatchesSlug ? orgQuery.data?.localizationPack : undefined}
        countryCode={orgMatchesSlug ? orgQuery.data?.countryCode : undefined}
      />
    </div>
  );
}
