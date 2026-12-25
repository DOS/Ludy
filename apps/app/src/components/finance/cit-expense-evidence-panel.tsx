// SPDX-License-Identifier: AGPL-3.0-only
// Per-Invoice CIT Deductible Expense Evidence Checklist Panel (Wave 8A-2, issue #11095; backed by Wave 8A-1 #11093).
// Surfaces required Vietnamese CIT supporting evidence per purchase invoice across 6 statutory categories on
// /$slug/accounting/risk-control, reuses the shared bitemporal LegalArticleDrawer (evaluated as of invoiceDate),
// wires bank-linked incomplete invoices to Wave 6A DocumentRequestDrawer with fail-closed RBAC, provides 1-click
// deterministic Vietnamese Zalo/Email reminder copying + Intake upload links for non-bank invoices, and renders
// Ly's autonomous PII-free executive summary with deterministic AI-off fallback (ZERO "Hoi Ly" chat buttons).
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CIT_EVIDENCE_CATEGORY_VALUES,
  CIT_EVIDENCE_ITEM_KIND_VALUES,
  type BankLineVoucher,
  type CitEvidenceCategoryContract,
  type CitEvidenceChecklistOut,
  type CitEvidenceInvoiceRowContract,
  type CitEvidenceInvoiceStatusContract,
  type CitEvidenceItemKindContract,
  type CitEvidenceItemStateContract,
  type CitEvidenceSummaryOut,
} from '@ludy/kernel-contract';
import { money, resolveLegalCitation, type ResolvedLegalCitation } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { cn } from '@ludy/ui/lib/utils';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, orpc } from '../../lib/api.ts';
import { downloadCapitalizationGuardCsv } from '../../lib/capitalization-guard-csv.ts';
import {
  buildCitEvidenceCsv,
  CIT_EVIDENCE_SORT_ORDERS,
  citEvidenceCsvFilename,
  searchCitEvidenceInvoices,
  sortCitEvidenceInvoices,
  sumCitExposure,
  type CitEvidenceRowText,
  type CitEvidenceSortOrder,
} from '../../lib/cit-evidence-csv.ts';
import { copyText } from '../../lib/document-request-link.ts';
import { formatMoney } from '../../lib/format.ts';
import { scrollBehavior } from '../../lib/media.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../../lib/stream-hook.ts';
import { toast } from '../../lib/toast.ts';
import { canEnterVoucher } from '../../lib/vouchers.ts';
import { DocumentRequestDrawer } from '../document-request-drawer.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { CodeText, Empty, LoadError, MoneyText } from '../ui.tsx';
import {
  formatLegalDate,
  LegalArticleDrawer,
  LegalCitationBadge,
} from './legal-article-drawer.tsx';
import type { LegalCitationSelection } from './supplier-risk-panel.tsx';

const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';
const ACTION_LINK_CLASS =
  'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';
const FILTER_PILL_BASE =
  'inline-flex h-auto min-h-11 max-w-full items-center rounded-lg border px-3 py-2 text-left text-xs font-medium whitespace-normal break-words transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

const RAW_UUID_RE = /^(?:(?:party|doc):)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CIT_EVIDENCE_STATUS_FILTER_ORDER: readonly CitEvidenceInvoiceStatusContract[] = [
  'incomplete',
  'waiting_client',
  'pending_review',
  'complete',
];

export type CitEvidenceStatusFilter = 'all' | CitEvidenceInvoiceStatusContract;
export type CitEvidenceCategoryFilter = 'all' | CitEvidenceCategoryContract;

/** Fail-closed RBAC check matching finance.document_request.create (owner, admin, member only). */
export function canCreateCitDocumentRequest(
  role: string | null | undefined,
  orgLoaded: boolean,
): boolean {
  if (!orgLoaded) return false;
  return canEnterVoucher(role);
}

/** Deterministic fingerprint of checklist summary stats so AI summary never re-fetches on noisy SSE invalidations. */
export function computeCitEvidenceChecklistDigest(
  data: Pick<CitEvidenceChecklistOut, 'asOfDate' | 'summary'>,
): string {
  const s = data.summary;
  return [
    data.asOfDate,
    s.scannedDocumentCount,
    s.flaggedInvoiceCount,
    s.completeInvoiceCount,
    s.pendingReviewInvoiceCount,
    s.waitingClientInvoiceCount,
    s.incompleteInvoiceCount,
    s.totalRequiredItems,
    s.uploadedItemCount,
    s.receivedPendingReviewItemCount,
    s.waitingClientItemCount,
    s.missingItemCount,
    s.byCategory.non_cash_over_threshold,
    s.byCategory.fixed_asset_or_tool,
    s.byCategory.services_consulting_marketing,
    s.byCategory.office_rent_individual_landlord,
    s.byCategory.import_goods,
    s.byCategory.cross_period_accrual,
    s.totalCitExposureVnd,
    s.citRate,
    s.sourceTruncated ? '1' : '0',
  ].join('|');
}

/** Sanitizes supplier display names so missing values or raw internal UUIDs never appear in the UI. */
export function sanitizeSellerLabel(
  sellerName: string | null | undefined,
  fallback: string,
): string {
  const trimmed = sellerName?.trim() ?? '';
  if (!trimmed || RAW_UUID_RE.test(trimmed)) return fallback;
  return trimmed;
}

/** Formats human-readable invoice reference (series-number) without ever exposing internal document UUIDs. */
export function formatCitInvoiceRef(
  invoice: Pick<CitEvidenceInvoiceRowContract, 'invoiceSeries' | 'invoiceNumber'>,
): string {
  const series = invoice.invoiceSeries.trim();
  const num = invoice.invoiceNumber.trim();
  if (series && num && !RAW_UUID_RE.test(series) && !RAW_UUID_RE.test(num)) {
    return `${series}-${num}`;
  }
  if (num && !RAW_UUID_RE.test(num)) return num;
  if (series && !RAW_UUID_RE.test(series)) return series;
  return '#';
}

/** Returns true when an invoice already has an active pending/received Wave 6A request on its bank line. */
export function hasActiveDocumentRequest(
  invoice: Pick<CitEvidenceInvoiceRowContract, 'documentRequest'>,
): boolean {
  const req = invoice.documentRequest;
  if (!req) return false;
  if (req.requestStatus === 'cancelled' || req.requestStatus === 'completed') return false;
  return req.itemStatus === 'pending' || req.itemStatus === 'received';
}

const PLACEHOLDER_BANK_LINE_ID = '00000000-0000-0000-0000-000000000000';

/** Returns true only when the invoice has a confirmed bank-line match safe for 1-click Wave 6A request links. */
export function isConfirmedBankLinkedInvoice(
  invoice: Pick<CitEvidenceInvoiceRowContract, 'bankLineId' | 'bankLineMatchKind' | 'status'>,
): boolean {
  return (
    invoice.bankLineId !== null &&
    invoice.bankLineMatchKind === 'matched' &&
    invoice.status !== 'complete'
  );
}

/** Builds a human-readable missing-document note to prefill Wave 6A DocumentRequestDrawer. */
export function buildMissingEvidenceNote(
  invoice: Pick<CitEvidenceInvoiceRowContract, 'items'>,
  itemLabels: Readonly<Record<CitEvidenceItemKindContract, string>>,
  prefix: string,
): string {
  const primaryLabels = invoice.items
    .filter((item) => item.state === 'missing' || item.state === 'waiting_client')
    .map((item) => itemLabels[item.kind]);
  const labels =
    primaryLabels.length > 0
      ? primaryLabels
      : invoice.items
          .filter((item) => item.state !== 'uploaded')
          .map((item) => itemLabels[item.kind]);
  if (labels.length === 0) return prefix;
  return `${prefix} ${labels.join('; ')}.`;
}

/**
 * Finds the deterministic supplier-grouped Vietnamese reminder draft covering a non-bank invoice.
 * Returns null when no group matches so another supplier's combined draft can never leak into a
 * single-supplier copy action.
 */
export function findReminderDraftForInvoice(
  checklist: Pick<CitEvidenceChecklistOut, 'reminderDrafts'>,
  documentId: string,
): string | null {
  const group = checklist.reminderDrafts.find((g) => g.documentIds.includes(documentId));
  return group?.draftVi ?? null;
}

/**
 * The cited rule's short code, plus the rule that amended or replaced it by the invoice date (null when none did).
 * An unknown reference stays as its registry id, which is never a UUID.
 */
function legalBasisCodes(legalRefId: string, invoiceDate: string): { code: string; active: string | null } {
  try {
    const resolved = resolveLegalCitation(legalRefId, invoiceDate);
    if (!resolved) return { code: legalRefId, active: null };
    const { citation, activeCitation } = resolved;
    return {
      code: citation.shortCode,
      active: activeCitation && activeCitation.id !== citation.id ? activeCitation.shortCode : null,
    };
  } catch {
    return { code: legalRefId, active: null };
  }
}

function invoiceStatusBadgeVariant(
  status: CitEvidenceInvoiceStatusContract,
): 'success' | 'warning' | 'destructive' {
  switch (status) {
    case 'complete':
      return 'success';
    case 'waiting_client':
    case 'pending_review':
      return 'warning';
    case 'incomplete':
      return 'destructive';
  }
}

function itemStateBadgeVariant(
  state: CitEvidenceItemStateContract,
): 'success' | 'warning' | 'destructive' {
  switch (state) {
    case 'uploaded':
      return 'success';
    case 'waiting_client':
    case 'received_pending_review':
      return 'warning';
    case 'missing':
      return 'destructive';
  }
}

export interface CitExpenseEvidencePanelProps {
  slug: string;
  month: string;
  legalEntityId?: string | undefined;
  ready: boolean;
  /** Optional shared LegalArticleDrawer wiring when embedded inside RiskControlView. */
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

export function CitExpenseEvidencePanel({
  slug,
  month,
  legalEntityId,
  ready,
  activeCitationKey,
  drawerId: externalDrawerId,
  onOpenCitation,
}: CitExpenseEvidencePanelProps) {
  const t = useTranslations('citEvidence');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const panelBaseId = useId();
  const ownDrawerId = `cit-evidence-legal-drawer-${panelBaseId}`;
  const docRequestDrawerId = `cit-evidence-doc-request-drawer-${panelBaseId}`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const docRequestTriggerRef = useRef<HTMLButtonElement | null>(null);
  const feedbackRef = useRef<HTMLParagraphElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const allStatusesRef = useRef<HTMLButtonElement | null>(null);
  // Bumped on every scope change so a clipboard write that settles late never reports the previous org's supplier.
  const scopeEpochRef = useRef(0);
  const searchInputId = `cit-evidence-search-${panelBaseId}`;
  const sortSelectId = `cit-evidence-sort-${panelBaseId}`;

  const [selectedCategory, setSelectedCategory] = useState<CitEvidenceCategoryFilter>('all');
  const [selectedStatus, setSelectedStatus] = useState<CitEvidenceStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortOrder, setSortOrder] = useState<CitEvidenceSortOrder>('highestCitExposure');
  const [csvStatus, setCsvStatus] = useState<{
    readonly kind: 'exported' | 'failed';
    readonly count: number;
    readonly seq: number;
  } | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [drawerTarget, setDrawerTarget] = useState<CitEvidenceInvoiceRowContract | null>(null);
  const [copiedTargetId, setCopiedTargetId] = useState<string | null>(null);
  const [copyFeedbackMessage, setCopyFeedbackMessage] = useState<string | null>(null);
  const [localCitation, setLocalCitation] = useState<LegalCitationSelection | null>(null);

  useEffect(() => {
    scopeEpochRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setSelectedCategory('all');
    setSelectedStatus('all');
    setSearchQuery('');
    setSortOrder('highestCitExposure');
    setCsvStatus(null);
    setExpandedIds(new Set());
    setDrawerTarget(null);
    docRequestTriggerRef.current = null;
    setCopiedTargetId(null);
    setCopyFeedbackMessage(null);
    setLocalCitation(null);
  }, [slug, month, legalEntityId]);

  useEffect(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedTargetId(null);
    setCopyFeedbackMessage(null);
    setCsvStatus(null);
  }, [locale]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const queryInput = useMemo(
    () => ({
      month,
      ...(legalEntityId ? { legalEntityId } : {}),
    }),
    [month, legalEntityId],
  );

  const live = useStreamLive();
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  // Fail closed: while the session's org is unknown or is not the org in the URL, nothing is read, shown or sent.
  const orgMatchesSlug = Boolean(slug) && orgQuery.data?.slug === slug;
  const orgLoaded = orgQuery.isSuccess && orgMatchesSlug;
  const scopeReady = ready && orgMatchesSlug;
  const canRequestDocs = canCreateCitDocumentRequest(orgQuery.data?.role, orgLoaded);

  const checklistQuery = useQuery<CitEvidenceChecklistOut>({
    ...orpc.financeMonthEnd.citEvidenceChecklist.queryOptions({ input: queryInput }),
    enabled: scopeReady,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const checklist = orgMatchesSlug ? checklistQuery.data : undefined;
  const effectiveLegalEntityId = checklist?.legalEntityId ?? legalEntityId ?? null;
  const checklistDigest = useMemo(
    () => (checklist ? computeCitEvidenceChecklistDigest(checklist) : null),
    [checklist],
  );

  const ai = useAiAvailability('finance', { enabled: scopeReady });
  const aiAllowed = orgMatchesSlug && ai.status === 'ready';
  const summaryBase = orpc.financeMonthEnd.citEvidenceSummary.queryOptions({
    input: {
      ...queryInput,
      lang: locale,
    },
  });

  const summaryQuery = useQuery<CitEvidenceSummaryOut>({
    ...summaryBase,
    queryKey: [...summaryBase.queryKey, checklistDigest] as const,
    enabled: scopeReady && checklistDigest !== null && aiAllowed,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const drawerBankLineId =
    canRequestDocs &&
    drawerTarget !== null &&
    drawerTarget.bankLineId !== null &&
    drawerTarget.bankLineMatchKind === 'matched'
      ? drawerTarget.bankLineId
      : null;

  const drawerBankLineQuery = useQuery<BankLineVoucher>({
    ...orpc.bank.lineVoucher.queryOptions({
      input: { bankLineId: drawerBankLineId ?? PLACEHOLDER_BANK_LINE_ID },
    }),
    enabled: drawerBankLineId !== null,
    retry: false,
  });

  useEffect(() => {
    if (drawerBankLineId !== null && drawerBankLineQuery.isError && !drawerBankLineQuery.isFetching) {
      toast(errorMessage(drawerBankLineQuery.error), 'error');
      setDrawerTarget(null);
    }
  }, [
    drawerBankLineId,
    drawerBankLineQuery.isError,
    drawerBankLineQuery.isFetching,
    drawerBankLineQuery.error,
  ]);

  const itemLabels = useMemo(() => {
    const out = {} as Record<CitEvidenceItemKindContract, string>;
    for (const kind of CIT_EVIDENCE_ITEM_KIND_VALUES) {
      out[kind] = t(`itemKinds.${kind}`);
    }
    return out;
  }, [t]);

  const rowText = useMemo<CitEvidenceRowText>(
    () => ({
      invoiceRef: formatCitInvoiceRef,
      seller: (inv) => sanitizeSellerLabel(inv.sellerName, t('sellerUnknown')),
      itemLabel: (item) => itemLabels[item.kind],
    }),
    [itemLabels, t],
  );

  const selectInvoices = useCallback(
    (query: string): readonly CitEvidenceInvoiceRowContract[] => {
      if (!checklist) return [];
      const byPills = checklist.invoices.filter(
        (inv) =>
          (selectedStatus === 'all' || inv.status === selectedStatus) &&
          (selectedCategory === 'all' || inv.categories.includes(selectedCategory)),
      );
      return sortCitEvidenceInvoices(searchCitEvidenceInvoices(byPills, query, rowText), sortOrder);
    },
    [checklist, selectedCategory, selectedStatus, sortOrder, rowText],
  );
  // Up to 1,000 rows: let typing paint first and the list follow.
  const deferredQuery = useDeferredValue(searchQuery);
  const filteredInvoices = useMemo(() => selectInvoices(deferredQuery), [selectInvoices, deferredQuery]);
  const filteredExposure = useMemo(() => sumCitExposure(filteredInvoices), [filteredInvoices]);
  const hasActiveFilters =
    selectedStatus !== 'all' || selectedCategory !== 'all' || searchQuery.trim() !== '';

  const handleResetFilters = () => {
    setSelectedCategory('all');
    setSelectedStatus('all');
    setSearchQuery('');
    setCsvStatus(null);
    // The pressed button goes away with the filters; move focus to a pill, not the search box, so a phone keeps its keyboard closed.
    allStatusesRef.current?.focus?.();
  };

  const handleExportCsv = () => {
    if (!checklist) return;
    // Read the box itself: a click right after typing can run before React has stored the last keystroke.
    const rows = selectInvoices(searchInputRef.current?.value ?? searchQuery);
    if (rows.length === 0) return;
    const filtered = rows.length < checklist.invoices.length;
    const csv = buildCitEvidenceCsv(rows, {
      ...rowText,
      headers: {
        invoiceDate: t('csv.headers.invoiceDate'),
        invoiceRef: t('csv.headers.invoiceRef'),
        seller: t('csv.headers.seller'),
        sellerTaxCode: t('csv.headers.sellerTaxCode'),
        category: t('csv.headers.category'),
        status: t('csv.headers.status'),
        missingItems: t('csv.headers.missingItems'),
        uploadedCount: t('csv.headers.uploadedCount'),
        requiredCount: t('csv.headers.requiredCount'),
        citExposure: t('csv.headers.citExposure'),
        legalBasis: t('csv.headers.legalBasis'),
      },
      category: (cat) => t(`categories.${cat}`),
      status: (status) => t(`status.${status}`),
      itemState: (state) => t(`itemState.${state}`),
      legalBasis: (legalRefId, invoiceDate) => {
        const { code, active } = legalBasisCodes(legalRefId, invoiceDate);
        return active ? t('csv.legalBasisAmended', { code, active }) : code;
      },
      filteredTotal: filtered
        ? t('csv.filteredTotal', {
            count: String(rows.length),
            total: String(checklist.invoices.length),
          })
        : t('csv.fullTotal', { count: String(rows.length) }),
      truncatedWarning: checklist.sourceTruncated
        ? t('csv.truncatedWarning', { scanned: String(checklist.summary.scannedDocumentCount) })
        : undefined,
    });
    const ok = downloadCapitalizationGuardCsv(
      citEvidenceCsvFilename({ slug, month, filtered, partial: checklist.sourceTruncated }),
      csv,
    );
    setCsvStatus((prev) => ({
      kind: ok ? 'exported' : 'failed',
      count: rows.length,
      seq: (prev?.seq ?? 0) + 1,
    }));
  };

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

  const toggleInvoice = (documentId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(documentId)) next.delete(documentId);
      else next.add(documentId);
      return next;
    });
  };

  const scheduleCopyClear = () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopiedTargetId(null);
      copyTimerRef.current = null;
    }, 2_500);
  };

  const handleCopyReminder = async (invoice: CitEvidenceInvoiceRowContract) => {
    if (!checklist) return;
    const draft = findReminderDraftForInvoice(checklist, invoice.documentId);
    if (!draft) {
      toast(t('actions.copyFailed'), 'error');
      return;
    }
    const epoch = scopeEpochRef.current;
    const ok = await copyText(draft, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
    });
    if (epoch !== scopeEpochRef.current) return;
    if (ok) {
      const seller = sanitizeSellerLabel(invoice.sellerName, t('sellerUnknown'));
      setCopiedTargetId(invoice.documentId);
      setCopyFeedbackMessage(t('actions.copySuccessStatus', { seller }));
      scheduleCopyClear();
      feedbackRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    } else {
      toast(t('actions.copyFailed'), 'error');
    }
  };

  const handleCopyAllReminders = async () => {
    const draft = checklist?.reminderDraftVi;
    if (!draft) {
      toast(t('actions.copyFailed'), 'error');
      return;
    }
    const epoch = scopeEpochRef.current;
    const ok = await copyText(draft, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
    });
    if (epoch !== scopeEpochRef.current) return;
    if (ok) {
      setCopiedTargetId('all');
      setCopyFeedbackMessage(t('actions.copyAllSuccessStatus'));
      scheduleCopyClear();
      feedbackRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    } else {
      toast(t('actions.copyFailed'), 'error');
    }
  };

  const lySummaryData =
    !aiAllowed || summaryQuery.isFetching || summaryQuery.isError ? undefined : summaryQuery.data;
  const aiUsed = aiAllowed && lySummaryData?.ai === 'used';

  const incompleteTotal = checklist
    ? checklist.summary.incompleteInvoiceCount +
      checklist.summary.waitingClientInvoiceCount +
      checklist.summary.pendingReviewInvoiceCount
    : 0;

  const localDeterministicSummary = useMemo(() => {
    if (!checklist) return '';
    const s = checklist.summary;
    const incompleteCount =
      s.incompleteInvoiceCount + s.waitingClientInvoiceCount + s.pendingReviewInvoiceCount;
    if (incompleteCount === 0) {
      return checklist.sourceTruncated
        ? t('lySummary.fallbackCleanTruncated', {
            month,
            scanned: String(s.scannedDocumentCount),
          })
        : t('lySummary.fallbackClean', {
            month,
            scanned: String(s.scannedDocumentCount),
            flagged: String(s.flaggedInvoiceCount),
          });
    }
    return t('lySummary.fallbackIncomplete', {
      month,
      incomplete: String(incompleteCount),
      flagged: String(s.flaggedInvoiceCount),
      missing: String(s.missingItemCount),
      exposure: formatMoney(s.totalCitExposureVnd, locale, 'VND'),
    });
  }, [checklist, month, locale, t]);

  const lySummaryText = lySummaryData?.summary?.trim() || localDeterministicSummary;

  const overallBadgeVariant: 'success' | 'warning' | 'destructive' | 'secondary' = !checklist
    ? 'secondary'
    : checklist.summary.incompleteInvoiceCount > 0
      ? 'destructive'
      : incompleteTotal > 0 || checklist.sourceTruncated
        ? 'warning'
        : 'success';

  const overallBadgeLabel = !checklist
    ? ''
    : incompleteTotal === 0 && checklist.sourceTruncated
      ? t('truncatedBadge')
      : incompleteTotal === 0
        ? t('cleanBadge')
        : t('attentionBadge', { count: String(incompleteTotal) });

  const statusCountOf = (status: CitEvidenceInvoiceStatusContract): number => {
    if (!checklist) return 0;
    switch (status) {
      case 'complete':
        return checklist.summary.completeInvoiceCount;
      case 'waiting_client':
        return checklist.summary.waitingClientInvoiceCount;
      case 'pending_review':
        return checklist.summary.pendingReviewInvoiceCount;
      case 'incomplete':
        return checklist.summary.incompleteInvoiceCount;
    }
  };

  // A failed org read offers its own retry; the checklist's retry is never offered for another org's page.
  const blockingQuery = orgMatchesSlug ? checklistQuery : orgQuery;
  const isPending = !blockingQuery.isError && (!scopeReady || checklistQuery.isPending);

  return (
    <>
      <Card className="p-4 space-y-4" data-testid="cit-evidence-panel">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              {checklist ? (
                <Badge
                  variant={overallBadgeVariant}
                  className={WRAP_BADGE_CLASS}
                  data-testid="cit-evidence-overall-badge"
                >
                  {overallBadgeLabel}
                </Badge>
              ) : null}
            </div>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {checklist?.reminderDraftVi ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left"
                onClick={() => void handleCopyAllReminders()}
                data-testid="cit-evidence-copy-all-reminders"
              >
                {copiedTargetId === 'all' ? (
                  <ProjectIcon name="check" className="mr-1.5 size-4 shrink-0" />
                ) : (
                  <ProjectIcon name="template" className="mr-1.5 size-4 shrink-0" />
                )}
                <span>
                  {copiedTargetId === 'all'
                    ? t('actions.copiedAllReminders')
                    : t('actions.copyAllReminders')}
                </span>
              </Button>
            ) : null}
            <Link
              to="/$slug/intake"
              params={{ slug }}
              className={ACTION_LINK_CLASS}
              data-testid="cit-evidence-header-intake-link"
            >
              <ProjectIcon name="upload" className="size-4" />
              <span>{t('actions.openIntakeUpload')}</span>
            </Link>
          </div>
        </div>

        <p
          ref={feedbackRef}
          role="status"
          aria-live="polite"
          data-testid="cit-evidence-copy-feedback"
          className={
            copyFeedbackMessage
              ? 'rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs font-medium text-success'
              : 'sr-only'
          }
        >
          {copyFeedbackMessage ?? ''}
        </p>

        {isPending ? (
          <div className="space-y-2" data-testid="cit-evidence-loading">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : blockingQuery.isError ? (
          <LoadError
            error={blockingQuery.error}
            refetch={() => void blockingQuery.refetch()}
            isFetching={blockingQuery.isFetching}
          />
        ) : checklist ? (
          <div className="space-y-4">
            {/* KPI StatStrip */}
            <StatStrip columns={4} data-testid="cit-evidence-stat-strip">
              <StatCard
                density="compact"
                label={t('kpi.flaggedInvoices')}
                value={String(checklist.summary.flaggedInvoiceCount)}
                hint={t('kpi.scannedOutOf', {
                  scanned: String(checklist.summary.scannedDocumentCount),
                })}
                data-testid="cit-evidence-kpi-flagged"
              />
              <StatCard
                density="compact"
                label={t('kpi.completeVsIncomplete')}
                value={t('kpi.completeRatio', {
                  complete: String(checklist.summary.completeInvoiceCount),
                  incomplete: String(incompleteTotal),
                })}
                hint={
                  checklist.summary.waitingClientInvoiceCount > 0 ||
                  checklist.summary.pendingReviewInvoiceCount > 0
                    ? t('kpi.pendingBreakdown', {
                        waiting: String(checklist.summary.waitingClientInvoiceCount),
                        pending: String(checklist.summary.pendingReviewInvoiceCount),
                      })
                    : undefined
                }
                data-testid="cit-evidence-kpi-ratio"
              />
              <StatCard
                density="compact"
                label={t('kpi.missingItems')}
                value={String(checklist.summary.missingItemCount)}
                hint={t('kpi.totalRequiredHint', {
                  uploaded: String(checklist.summary.uploadedItemCount),
                  total: String(checklist.summary.totalRequiredItems),
                })}
                data-testid="cit-evidence-kpi-missing"
              />
              <StatCard
                density="compact"
                label={t('kpi.citExposure')}
                value={
                  <MoneyText
                    className={
                      money(checklist.summary.totalCitExposureVnd).greaterThan(0)
                        ? 'text-destructive'
                        : undefined
                    }
                  >
                    {formatMoney(checklist.summary.totalCitExposureVnd, locale, 'VND')}
                  </MoneyText>
                }
                data-testid="cit-evidence-kpi-exposure"
              />
            </StatStrip>

            {/* Explicit >1,000 invoices truncation banner */}
            {checklist.sourceTruncated ? (
              <Alert
                className="border-warning/40 bg-warning/10 text-foreground"
                data-testid="cit-evidence-truncated-warning"
              >
                <AlertTitle>{t('truncation.title')}</AlertTitle>
                <AlertDescription className="text-foreground">
                  {t('truncation.description', {
                    scanned: String(checklist.summary.scannedDocumentCount),
                  })}
                </AlertDescription>
              </Alert>
            ) : null}

            {/* Autonomous Ly PII-free executive summary banner (DESIGN.md 1.1: zero "Hoi Ly" chat buttons) */}
            <ProposalSurface
              as="section"
              proposed={aiUsed}
              data-testid="cit-evidence-ly-summary"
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
                data-testid="cit-evidence-ly-summary-text"
              >
                {lySummaryText}
              </p>
            </ProposalSurface>

            {/* Status & Category Filter Pills */}
            {checklist.invoices.length > 0 ? (
              <div className="space-y-2.5" data-testid="cit-evidence-filters">
                <div
                  role="group"
                  aria-label={t('filters.statusGroupLabel')}
                  className="flex flex-wrap items-center gap-2"
                  data-testid="cit-evidence-status-filters"
                >
                  <button
                    ref={allStatusesRef}
                    type="button"
                    aria-pressed={selectedStatus === 'all'}
                    onClick={() => {
                      setSelectedStatus('all');
                      setCsvStatus(null);
                    }}
                    data-testid="cit-evidence-filter-status-all"
                    className={cn(
                      FILTER_PILL_BASE,
                      selectedStatus === 'all'
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                    )}
                  >
                    {t('filters.allStatuses', { count: String(checklist.summary.flaggedInvoiceCount) })}
                  </button>
                  {CIT_EVIDENCE_STATUS_FILTER_ORDER.map((status) => (
                    <button
                      key={status}
                      type="button"
                      aria-pressed={selectedStatus === status}
                      onClick={() => {
                        setSelectedStatus(status);
                        setCsvStatus(null);
                      }}
                      data-testid={`cit-evidence-filter-status-${status}`}
                      className={cn(
                        FILTER_PILL_BASE,
                        selectedStatus === status
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                      )}
                    >
                      {t('filters.statusWithCount', {
                        label: t(`status.${status}`),
                        count: String(statusCountOf(status)),
                      })}
                    </button>
                  ))}
                </div>

                <div
                  role="group"
                  aria-label={t('filters.categoryGroupLabel')}
                  className="flex flex-wrap items-center gap-2"
                  data-testid="cit-evidence-category-filters"
                >
                  <button
                    type="button"
                    aria-pressed={selectedCategory === 'all'}
                    onClick={() => {
                      setSelectedCategory('all');
                      setCsvStatus(null);
                    }}
                    data-testid="cit-evidence-filter-category-all"
                    className={cn(
                      FILTER_PILL_BASE,
                      selectedCategory === 'all'
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                    )}
                  >
                    {t('filters.allCategories')}
                  </button>
                  {CIT_EVIDENCE_CATEGORY_VALUES.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      aria-pressed={selectedCategory === cat}
                      onClick={() => {
                        setSelectedCategory(cat);
                        setCsvStatus(null);
                      }}
                      data-testid={`cit-evidence-filter-category-${cat}`}
                      className={cn(
                        FILTER_PILL_BASE,
                        selectedCategory === cat
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                      )}
                    >
                      {t('filters.categoryWithCount', {
                        label: t(`categories.${cat}`),
                        count: String(checklist.summary.byCategory[cat]),
                      })}
                    </button>
                  ))}
                </div>

                <div
                  className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-end"
                  data-testid="cit-evidence-toolbar"
                >
                  <div className="min-w-0 flex-1 sm:min-w-56 sm:max-w-sm">
                    <Label htmlFor={searchInputId} className="text-xs text-muted-foreground">
                      {t('search.label')}
                    </Label>
                    <Input
                      ref={searchInputRef}
                      id={searchInputId}
                      type="search"
                      value={searchQuery}
                      maxLength={120}
                      placeholder={t('search.placeholder')}
                      className="mt-1 min-h-11 w-full bg-background"
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        setCsvStatus(null);
                      }}
                      data-testid="cit-evidence-search-input"
                    />
                  </div>
                  <div className="w-full sm:w-56">
                    <Label htmlFor={sortSelectId} className="text-xs text-muted-foreground">
                      {t('sort.label')}
                    </Label>
                    <NativeSelect
                      id={sortSelectId}
                      value={sortOrder}
                      onChange={(e) => {
                        setSortOrder(e.target.value as CitEvidenceSortOrder);
                        setCsvStatus(null);
                      }}
                      className="mt-1 w-full rounded-lg bg-background [&_select]:min-h-11"
                      data-testid="cit-evidence-sort-select"
                    >
                      {CIT_EVIDENCE_SORT_ORDERS.map((order) => (
                        <NativeSelectOption key={order} value={order}>
                          {t(`sort.${order}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                    {hasActiveFilters && filteredInvoices.length > 0 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                        onClick={handleResetFilters}
                        data-testid="cit-evidence-toolbar-reset"
                      >
                        {t('resetFilters')}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={filteredInvoices.length === 0}
                      aria-label={t('csv.exportButtonAria', { count: String(filteredInvoices.length) })}
                      className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                      onClick={handleExportCsv}
                      data-testid="cit-evidence-export-csv"
                    >
                      {t('csv.exportButton')}
                    </Button>
                  </div>
                </div>

                <div
                  className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs"
                  data-testid="cit-evidence-subtotal-bar"
                >
                  <p
                    role="status"
                    aria-live="polite"
                    className="text-muted-foreground tabular-nums"
                    data-testid="cit-evidence-showing-count"
                  >
                    {t('search.showingCount', {
                      shown: String(filteredInvoices.length),
                      total: String(checklist.invoices.length),
                    })}
                  </p>
                  <p className="text-muted-foreground">
                    {t('filteredExposureLabel')}{' '}
                    <MoneyText
                      className="text-sm font-semibold text-foreground"
                      data-testid="cit-evidence-filtered-exposure"
                    >
                      {formatMoney(filteredExposure, locale, 'VND')}
                    </MoneyText>
                  </p>
                </div>

                <p
                  role="status"
                  aria-live="polite"
                  className={cn(
                    'text-xs tabular-nums',
                    csvStatus?.kind === 'failed' ? 'text-destructive' : 'text-success',
                  )}
                  data-testid="cit-evidence-csv-status"
                >
                  {csvStatus ? (
                    <span key={csvStatus.seq}>
                      {csvStatus.kind === 'exported'
                        ? t('csv.exportedStatus', { count: String(csvStatus.count) })
                        : t('csv.exportFailedStatus')}
                    </span>
                  ) : null}
                </p>
              </div>
            ) : null}

            {/* Clean Zero-State, Empty Filtered State, or Expandable Invoice List */}
            {checklist.invoices.length === 0 ? (
              checklist.sourceTruncated ? (
                <Empty
                  title={t('emptyTruncatedTitle')}
                  hint={t('emptyTruncatedBody', {
                    scanned: String(checklist.summary.scannedDocumentCount),
                  })}
                />
              ) : (
                <Empty
                  title={t('emptyTitle')}
                  hint={t('emptyBody', {
                    scanned: String(checklist.summary.scannedDocumentCount),
                  })}
                />
              )
            ) : filteredInvoices.length === 0 ? (
              <div className="space-y-3" data-testid="cit-evidence-filtered-empty">
                <Empty title={t('filteredEmptyTitle')} hint={t('filteredEmptyBody')} />
                <div className="flex justify-center">
                  <Button
                    type="button"
                    variant="outline"
                    className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                    onClick={handleResetFilters}
                    data-testid="cit-evidence-reset-filters"
                  >
                    {t('resetFilters')}
                  </Button>
                </div>
              </div>
            ) : (
              <ul className="space-y-3" data-testid="cit-evidence-invoice-list">
                {filteredInvoices.map((inv) => {
                  const isExpanded = expandedIds.has(inv.documentId);
                  const detailsId = `${panelBaseId}-inv-${inv.documentId}`;
                  const invoiceRef = formatCitInvoiceRef(inv);
                  const sellerDisplay = sanitizeSellerLabel(inv.sellerName, t('sellerUnknown'));
                  const activeDocReq = hasActiveDocumentRequest(inv);
                  const showBankRequestFlow = isConfirmedBankLinkedInvoice(inv);
                  const showCandidateBankConfirmLink =
                    inv.bankLineId !== null &&
                    inv.bankLineMatchKind === 'candidate' &&
                    inv.status !== 'complete';
                  const supplierReminderDraft =
                    inv.bankLineId === null && inv.missingCount > 0
                      ? findReminderDraftForInvoice(checklist, inv.documentId)
                      : null;
                  const showNonBankCopyFlow = supplierReminderDraft !== null;
                  const isLoadingThisBankLine =
                    drawerTarget?.documentId === inv.documentId &&
                    (drawerBankLineQuery.isPending || drawerBankLineQuery.isFetching);
                  const isDocRequestOpenForThisInvoice = Boolean(
                    canRequestDocs &&
                      drawerTarget?.documentId === inv.documentId &&
                      drawerBankLineId &&
                      drawerBankLineQuery.data?.line &&
                      effectiveLegalEntityId,
                  );
                  const exposurePositive = money(inv.citExposure).greaterThan(0);

                  return (
                    <li
                      key={inv.documentId}
                      className="rounded-lg border border-border bg-muted/20"
                      data-testid={`cit-evidence-invoice-${inv.documentId}`}
                    >
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        aria-controls={isExpanded ? detailsId : undefined}
                        aria-label={
                          isExpanded
                            ? t('collapseInvoice', { invoiceRef })
                            : t('expandInvoice', { invoiceRef })
                        }
                        onClick={() => toggleInvoice(inv.documentId)}
                        data-testid={`cit-evidence-toggle-${inv.documentId}`}
                        className="flex min-h-11 w-full flex-col gap-2 rounded-lg p-3 text-left transition-colors motion-reduce:transition-none hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      >
                        <div className="flex w-full flex-wrap items-start justify-between gap-2">
                          <div className="flex min-w-0 flex-1 items-start gap-2">
                            <NavIcon
                              name={isExpanded ? 'expand' : 'chevronRight'}
                              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <CodeText className="font-semibold text-foreground">{invoiceRef}</CodeText>
                                <span className="text-xs text-muted-foreground">
                                  {t('invoiceDateLabel', {
                                    date: formatLegalDate(inv.invoiceDate, locale),
                                  })}
                                </span>
                                <Badge
                                  variant={invoiceStatusBadgeVariant(inv.status)}
                                  className={WRAP_BADGE_CLASS}
                                  data-testid={`cit-evidence-status-badge-${inv.documentId}`}
                                >
                                  {t(`status.${inv.status}`)}
                                </Badge>
                                <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                                  {t('progressChip', {
                                    uploaded: String(inv.uploadedCount),
                                    required: String(inv.requiredCount),
                                  })}
                                </Badge>
                                {inv.sameDayAggregateTriggered ? (
                                  <Badge variant="warning" className={WRAP_BADGE_CLASS}>
                                    {t('sameDayAggregateBadge')}
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                                <span
                                  className="min-w-0 break-words font-medium text-foreground"
                                  data-testid={`cit-evidence-seller-${inv.documentId}`}
                                >
                                  {sellerDisplay}
                                </span>
                                {inv.sellerTaxCode ? (
                                  <CodeText className="text-xs text-muted-foreground">
                                    {t('sellerTaxCodeLabel', { mst: inv.sellerTaxCode })}
                                  </CodeText>
                                ) : null}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-col items-end gap-1 text-right">
                            <MoneyText className="text-sm font-semibold text-foreground">
                              {formatMoney(inv.total, locale, 'VND')}
                            </MoneyText>
                            {inv.currency.trim().toUpperCase() !== 'VND' ? (
                              <span className="text-xs text-muted-foreground">
                                {t('foreignCurrencyHint', { currency: inv.currency.toUpperCase() })}
                              </span>
                            ) : null}
                            {exposurePositive ? (
                              <Badge variant="warning" className={WRAP_BADGE_CLASS}>
                                {t('citExposureChip', {
                                  amount: formatMoney(inv.citExposure, locale, 'VND'),
                                })}
                              </Badge>
                            ) : null}
                          </div>
                        </div>

                        {/* Triggered CIT category badges */}
                        <div className="flex flex-wrap items-center gap-1.5 pl-6">
                          {inv.categories.map((cat) => (
                            <Badge key={cat} variant="secondary" className={WRAP_BADGE_CLASS}>
                              {t(`categories.${cat}`)}
                            </Badge>
                          ))}
                        </div>
                      </button>

                      {/* Expanded Per-Invoice Checklist Details */}
                      {isExpanded ? (
                        <div
                          id={detailsId}
                          className="space-y-3 border-t border-border p-3"
                          data-testid={`cit-evidence-details-${inv.documentId}`}
                        >
                          <ul className="space-y-2" data-testid={`cit-evidence-items-${inv.documentId}`}>
                            {inv.items.map((item) => {
                              const selectionKey = `cit-evidence:${inv.documentId}:${item.kind}`;
                              return (
                                <li
                                  key={item.kind}
                                  className="flex flex-col gap-2 rounded-md border border-border bg-card p-2.5 sm:flex-row sm:items-center sm:justify-between"
                                  data-testid={`cit-evidence-item-${inv.documentId}-${item.kind}`}
                                >
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <Badge
                                        variant={itemStateBadgeVariant(item.state)}
                                        className={WRAP_BADGE_CLASS}
                                        data-testid={`cit-evidence-item-state-${inv.documentId}-${item.kind}`}
                                      >
                                        {t(`itemState.${item.state}`)}
                                      </Badge>
                                      <span className="min-w-0 break-words text-sm font-medium text-foreground">
                                        {itemLabels[item.kind]}
                                      </span>
                                      {item.autoDetected ? (
                                        <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                                          {t('autoDetectedBadge')}
                                        </Badge>
                                      ) : null}
                                    </div>
                                    {item.matchedFiles.length > 0 ? (
                                      <p className="break-words text-xs text-muted-foreground">
                                        {t('matchedFilesLabel', {
                                          files: item.matchedFiles.map((f) => f.filename).join(', '),
                                        })}
                                      </p>
                                    ) : null}
                                  </div>
                                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                    <LegalCitationBadge
                                      legalRefId={item.legalRefId}
                                      asOfDate={inv.invoiceDate}
                                      compact
                                      isOpen={effectiveActiveKey === selectionKey}
                                      drawerId={drawerId}
                                      onOpen={(resolved, triggerEl) =>
                                        handleBadgeOpen(selectionKey, resolved, inv.invoiceDate, triggerEl)
                                      }
                                      data-testid={`cit-evidence-legal-badge-${inv.documentId}-${item.kind}`}
                                    />
                                  </div>
                                </li>
                              );
                            })}
                          </ul>

                          {/* Action Bar */}
                          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
                            {showBankRequestFlow ? (
                              activeDocReq && inv.documentRequest ? (
                                <>
                                  <Badge variant="warning" className={WRAP_BADGE_CLASS}>
                                    {t('activeRequestNotice', {
                                      dueDate: formatLegalDate(inv.documentRequest.dueDate, locale),
                                    })}
                                  </Badge>
                                  <Link
                                    to="/$slug/bank"
                                    params={{ slug }}
                                    search={{ month, docRequests: 'open' }}
                                    className={ACTION_LINK_CLASS}
                                    data-testid={`cit-evidence-view-doc-requests-${inv.documentId}`}
                                  >
                                    <NavIcon name="bank" className="size-3.5" />
                                    <span>{t('actions.viewDocumentRequests')}</span>
                                  </Link>
                                </>
                              ) : canRequestDocs && effectiveLegalEntityId ? (
                                <Button
                                  type="button"
                                  variant="default"
                                  size="sm"
                                  disabled={isLoadingThisBankLine}
                                  aria-expanded={isDocRequestOpenForThisInvoice}
                                  aria-controls={isDocRequestOpenForThisInvoice ? docRequestDrawerId : undefined}
                                  className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left"
                                  onClick={(e) => {
                                    docRequestTriggerRef.current = e.currentTarget;
                                    setDrawerTarget(inv);
                                  }}
                                  data-testid={`cit-evidence-request-docs-${inv.documentId}`}
                                >
                                  <NavIcon name="bank" className="mr-1.5 size-4 shrink-0" />
                                  <span>
                                    {isLoadingThisBankLine
                                      ? t('actions.loadingBankLine')
                                      : t('actions.requestDocuments')}
                                  </span>
                                </Button>
                              ) : orgLoaded ? (
                                <span
                                  className="text-xs text-muted-foreground"
                                  data-testid={`cit-evidence-viewer-readonly-${inv.documentId}`}
                                >
                                  {t('actions.viewerReadOnlyHint')}
                                </span>
                              ) : null
                            ) : null}

                            {showCandidateBankConfirmLink ? (
                              <Link
                                to="/$slug/bank"
                                params={{ slug }}
                                search={{ month }}
                                className={ACTION_LINK_CLASS}
                                data-testid={`cit-evidence-confirm-bank-match-${inv.documentId}`}
                              >
                                <NavIcon name="bank" className="size-3.5" />
                                <span>{t('actions.confirmBankMatch')}</span>
                              </Link>
                            ) : null}

                            {showNonBankCopyFlow ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left"
                                onClick={() => void handleCopyReminder(inv)}
                                data-testid={`cit-evidence-copy-reminder-${inv.documentId}`}
                              >
                                {copiedTargetId === inv.documentId ? (
                                  <ProjectIcon name="check" className="mr-1.5 size-4 shrink-0" />
                                ) : (
                                  <ProjectIcon name="template" className="mr-1.5 size-4 shrink-0" />
                                )}
                                <span>
                                  {copiedTargetId === inv.documentId
                                    ? t('actions.copiedReminder')
                                    : t('actions.copyReminder')}
                                </span>
                              </Button>
                            ) : null}

                            {(inv.bankLineId === null || showCandidateBankConfirmLink) && inv.status !== 'complete' ? (
                              <Link
                                to="/$slug/intake"
                                params={{ slug }}
                                className={ACTION_LINK_CLASS}
                                data-testid={`cit-evidence-link-intake-${inv.documentId}`}
                              >
                                <ProjectIcon name="upload" className="size-3.5" />
                                <span>{t('actions.openIntakeUpload')}</span>
                              </Link>
                            ) : null}

                            <Link
                              to="/$slug/documents"
                              params={{ slug }}
                              search={{ q: month }}
                              className={ACTION_LINK_CLASS}
                              data-testid={`cit-evidence-link-docs-${inv.documentId}`}
                            >
                              <NavIcon name="documents" className="size-3.5" />
                              <span>{t('actions.inspectDocuments')}</span>
                            </Link>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : (
          <Empty title={t('emptyTitle')} hint={t('emptyBody', { scanned: '0' })} />
        )}
      </Card>

      {/* Wave 6A Closed-Loop DocumentRequestDrawer (confirmed match + real BankLine + fail-closed RBAC; kept mounted for focus restoration) */}
      {canRequestDocs && effectiveLegalEntityId ? (
        <DocumentRequestDrawer
          bankLines={drawerBankLineQuery.data?.line ? [drawerBankLineQuery.data.line] : []}
          legalEntityId={effectiveLegalEntityId}
          open={Boolean(drawerTarget && drawerBankLineId && drawerBankLineQuery.data?.line)}
          drawerId={docRequestDrawerId}
          finalFocus={docRequestTriggerRef}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setDrawerTarget(null);
            }
          }}
          initialRecipientName={
            drawerTarget ? sanitizeSellerLabel(drawerTarget.sellerName, '') : ''
          }
          initialNote={
            drawerTarget
              ? buildMissingEvidenceNote(
                  drawerTarget,
                  itemLabels,
                  t('drawer.notePrefix', {
                    invoiceRef: formatCitInvoiceRef(drawerTarget),
                    date: formatLegalDate(drawerTarget.invoiceDate, locale),
                  }),
                )
              : ''
          }
        />
      ) : null}

      {/* Fallback LegalArticleDrawer only when mounted standalone without parent drawer wiring */}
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
