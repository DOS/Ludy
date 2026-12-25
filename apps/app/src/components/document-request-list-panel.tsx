// SPDX-License-Identifier: AGPL-3.0-only
// Document Request Tracking Panel (Wave 6A-2 / Wave 19-4, Refs #10431, #10429, #12643):
// Lists missing-document requests with quick filters (all / overdue / pending_review / active / completed / cancelled),
// live multi-token search, formula-safe UTF-8 BOM RFC 4180 CRLF CSV chase export,
// confirmed 1-click sequential batch approval for unambiguous high-confidence matches,
// Global/VN bilingual copy & explicit bookCurrency formatting, fail-closed orgMatchesSlug guard,
// link rotate/revoke, and cancellation inside a responsive PeekSheet.
// Works 100% with AI off; never adds coworker chat controls (DESIGN.md 1.1 / #1210).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  isGlobalPack,
  vietnamToday,
  type DocumentRequestApproveMatchResult,
  type DocumentRequestItemMatchCandidates,
  type DocumentRequestMatchCandidate,
  type DocumentRequestMatchCandidatesResult,
  type DocumentRequestRow,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { copyText, documentRequestShareUrl } from '../lib/document-request-link.ts';
import { scrollBehavior } from '../lib/media.ts';
import { sanitizeDownloadFilename } from '../lib/save-file.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CoworkerAttribution } from './proposal-surface.tsx';
import { Empty, LoadError, MoneyText, PeekSheet } from './ui.tsx';

export type DocumentRequestFilter =
  | 'all'
  | 'overdue'
  | 'pending_review'
  | 'active'
  | 'completed'
  | 'cancelled';

export const DOCUMENT_REQUEST_CSV_UTF8_BOM = '\uFEFF';
const DOCUMENT_REQUEST_CSV_REVOKE_DELAY_MS = 10_000;
const DOCUMENT_REQUEST_SEARCH_MAX_LENGTH = 200;

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

const ACTIVE_STATUSES = new Set<DocumentRequestRow['status']>(['draft', 'sent', 'partially_received']);

export function isRequestActive(status: DocumentRequestRow['status']): boolean {
  return ACTIVE_STATUSES.has(status);
}

export function normalizeDocumentRequestSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

export function filterDocumentRequests(
  rows: readonly DocumentRequestRow[],
  filter: DocumentRequestFilter,
  searchQuery = '',
): DocumentRequestRow[] {
  let byStatus: DocumentRequestRow[];
  if (filter === 'all') {
    byStatus = [...rows];
  } else if (filter === 'active') {
    byStatus = rows.filter((r) => isRequestActive(r.status));
  } else if (filter === 'overdue') {
    byStatus = rows.filter((r) => isRequestActive(r.status) && r.overdue);
  } else if (filter === 'pending_review') {
    byStatus = rows.filter((r) => isRequestActive(r.status) && r.receivedPendingReview > 0);
  } else {
    byStatus = rows.filter((r) => r.status === filter);
  }

  const normalizedQuery = normalizeDocumentRequestSearchText(searchQuery.slice(0, DOCUMENT_REQUEST_SEARCH_MAX_LENGTH));
  if (!normalizedQuery) return byStatus;
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return byStatus;

  return byStatus.filter((row) => {
    const haystack = normalizeDocumentRequestSearchText(
      [
        row.recipient_name,
        row.recipient_email ?? '',
        row.note ?? '',
        row.id,
        row.due_date,
        row.channel,
        row.status,
      ].join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

export interface HighConfidenceMatchTarget {
  requestId: string;
  itemId: string;
  bankDate: string;
  bankAmount: string;
  bankDescription: string;
  documentId: string;
  partyName: string;
  invoiceLabel: string;
  score: number;
}

/**
 * Selects strictly unambiguous high-confidence document match pairs for confirmed batch approval:
 * - Request must be active and item must be pending/received.
 * - Item must have EXACTLY ONE high-confidence (`confidence === 'high'`) candidate, ranked first,
 *   with a verified exact or near amount match (`amountMatch !== 'none'`).
 * - Medium, low, or multi-high ambiguous items are skipped.
 * - If two items claim the same `documentId`, BOTH are excluded as ambiguous for manual review.
 */
export function selectUnambiguousHighConfidenceMatches(
  data: DocumentRequestMatchCandidatesResult,
  unnumberedLabel = '',
): HighConfidenceMatchTarget[] {
  if (!isRequestActive(data.status)) return [];

  // Count how many open items claim each documentId as a high-confidence candidate BEFORE single-high filtering,
  // so a document appearing on both a single-high item and a multi-high item is excluded as ambiguous everywhere.
  const highDocClaimCount = new Map<string, number>();
  const openItems = data.items.filter((item) => item.itemStatus === 'pending' || item.itemStatus === 'received');
  for (const item of openItems) {
    const seenInItem = new Set<string>();
    for (const cand of item.candidates) {
      if (cand.confidence === 'high' && !seenInItem.has(cand.documentId)) {
        seenInItem.add(cand.documentId);
        highDocClaimCount.set(cand.documentId, (highDocClaimCount.get(cand.documentId) ?? 0) + 1);
      }
    }
  }

  const selected: HighConfidenceMatchTarget[] = [];
  for (const item of openItems) {
    const highCandidates = item.candidates.filter((c) => c.confidence === 'high');
    if (highCandidates.length !== 1) continue;
    const soleHigh = highCandidates[0]!;
    if (item.candidates[0]?.documentId !== soleHigh.documentId) continue;
    if (soleHigh.amountMatch === 'none') continue;
    if ((highDocClaimCount.get(soleHigh.documentId) ?? 0) !== 1) continue;
    const rawInvoiceRef = [soleHigh.invoiceSeries, soleHigh.invoiceNumber].filter(Boolean).join('-');
    selected.push({
      requestId: data.requestId,
      itemId: item.itemId,
      bankDate: item.bankDate,
      bankAmount: item.bankAmount,
      bankDescription: item.bankDescription,
      documentId: soleHigh.documentId,
      partyName: soleHigh.partyName,
      invoiceLabel: rawInvoiceRef || unnumberedLabel || soleHigh.partyName,
      score: soleHigh.score,
    });
  }

  return selected;
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r) both at index 0
 * and after leading whitespace, C0/C1 controls, or invisible Unicode format/filler characters.
 */
export function neutralizeDocumentRequestCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_FORMULA_MASK_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/** Neutralizes formula payloads and quotes every cell per RFC 4180. */
export function escapeDocumentRequestCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeDocumentRequestCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

export interface DocumentRequestChaseCsvLabels {
  headers: {
    requestId: string;
    recipient: string;
    email: string;
    channel: string;
    status: string;
    dueDate: string;
    overdue: string;
    openItems: string;
    pendingReview: string;
    uploads: string;
    currency: string;
    note: string;
    reminderDraft: string;
  };
  overdueYes: string;
  overdueNo: string;
  channelLabel: (channel: DocumentRequestRow['channel']) => string;
  statusLabel: (status: DocumentRequestRow['status']) => string;
}

/** Builds a formula-safe UTF-8 BOM RFC 4180 CRLF CSV export for visible chase rows. */
export function buildDocumentRequestChaseCsv(input: {
  rows: readonly DocumentRequestRow[];
  bookCurrency: string;
  labels: DocumentRequestChaseCsvLabels;
}): string {
  const h = input.labels.headers;
  const headerCells = [
    h.requestId,
    h.recipient,
    h.email,
    h.channel,
    h.status,
    h.dueDate,
    h.overdue,
    h.openItems,
    h.pendingReview,
    h.uploads,
    h.currency,
    h.note,
    h.reminderDraft,
  ];
  const lines: string[] = [headerCells.map(escapeDocumentRequestCsvCell).join(',')];

  for (const row of input.rows) {
    lines.push(
      [
        escapeDocumentRequestCsvCell(row.id),
        escapeDocumentRequestCsvCell(row.recipient_name),
        escapeDocumentRequestCsvCell(row.recipient_email ?? ''),
        escapeDocumentRequestCsvCell(input.labels.channelLabel(row.channel)),
        escapeDocumentRequestCsvCell(input.labels.statusLabel(row.status)),
        escapeDocumentRequestCsvCell(row.due_date),
        escapeDocumentRequestCsvCell(row.overdue ? input.labels.overdueYes : input.labels.overdueNo),
        escapeDocumentRequestCsvCell(String(row.openItemCount)),
        escapeDocumentRequestCsvCell(String(row.receivedPendingReview)),
        escapeDocumentRequestCsvCell(`${row.uploadCount}/${row.maxUploads}`),
        escapeDocumentRequestCsvCell(input.bookCurrency),
        escapeDocumentRequestCsvCell(row.note ?? ''),
        escapeDocumentRequestCsvCell(row.reminderDraft ?? ''),
      ].join(','),
    );
  }

  return `${DOCUMENT_REQUEST_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(raw: string | null | undefined, fallback: string, maxLength = 48): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeDocumentRequestSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function documentRequestChaseCsvFilename(options: {
  orgSlug?: string | undefined;
  filter?: DocumentRequestFilter | undefined;
  dateYmd?: string | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug, 'org') : 'org';
  const filterSegment =
    options.filter && options.filter !== 'all' ? sanitizeFilenameSegment(options.filter, '', 20) : '';
  const dateSegment =
    options.dateYmd && /^\d{4}-\d{2}-\d{2}$/.test(options.dateYmd) ? options.dateYmd : '';
  const parts = [slugSegment, 'document-requests', filterSegment, dateSegment].filter(Boolean);
  return sanitizeDownloadFilename(`${parts.join('-')}.csv`);
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function downloadDocumentRequestCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeDownloadFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.rel = 'noopener noreferrer';
    if (anchor.style && typeof anchor.style === 'object') {
      anchor.style.display = 'none';
    }
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (anchor && typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (anchor?.parentNode && typeof anchor.parentNode.removeChild === 'function') {
        anchor.parentNode.removeChild(anchor);
      }
    } catch {
      // Best-effort DOM cleanup.
    }
    if (clicked && typeof setTimeout === 'function') {
      try {
        setTimeout(() => revokeObjectUrlSafely(url), DOCUMENT_REQUEST_CSV_REVOKE_DELAY_MS);
        revokeScheduled = true;
      } catch {
        // Fall through to immediate revoke below.
      }
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}

export function buildReminderCopyText(
  draft: string | null | undefined,
  rotatedUrl?: string | null,
): string {
  const base = (draft ?? '').trim();
  if (!rotatedUrl) return base;
  if (!base) return rotatedUrl;
  if (base.includes(rotatedUrl)) return base;
  return `${base}\n${rotatedUrl}`;
}

export async function copyWithFallback(
  text: string,
  env?: {
    clipboard?: { writeText(value: string): Promise<void> } | undefined;
    execCopy?: (() => boolean) | undefined;
  },
): Promise<boolean> {
  if (!text) return false;
  if (env) {
    return copyText(text, env);
  }
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  const execCopy = (): boolean => {
    if (typeof document === 'undefined' || !document.body) return false;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
    document.body.append(field);
    field.select();
    try {
      return document.execCommand('copy');
    } finally {
      field.remove();
      previousFocus?.focus({ preventScroll: true });
    }
  };
  return copyText(text, { clipboard, execCopy });
}

export async function invalidateDocumentRequestQueries(qc: typeof queryClient = queryClient): Promise<void> {
  await Promise.all([
    qc.invalidateQueries({ queryKey: orpc.financeDocumentRequests.list.key() }),
    qc.invalidateQueries({ queryKey: orpc.financeDocumentRequests.byBankLines.key() }),
    qc.invalidateQueries({ queryKey: orpc.financeDocumentRequests.matchCandidates.key() }),
    qc.invalidateQueries({ queryKey: orpc.financeBooksHealth.summary.key() }),
    qc.invalidateQueries({ queryKey: orpc.financeMonthEnd.citEvidenceChecklist.key() }),
    qc.invalidateQueries({ queryKey: orpc.financeMonthEnd.tbSupportingRollForward.key() }),
    qc.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxAuditDossierPreview.key() }),
    qc.invalidateQueries({ queryKey: orpc.bank.lines.key() }),
    qc.invalidateQueries({ queryKey: orpc.bank.matchGroups.key() }),
  ]);
}

function requestStatusVariant(
  status: DocumentRequestRow['status'],
): 'success' | 'warning' | 'secondary' | 'destructive' {
  if (status === 'completed') return 'success';
  if (status === 'cancelled') return 'secondary';
  if (status === 'partially_received') return 'warning';
  return 'secondary';
}

function itemStatusVariant(
  status: DocumentRequestItemMatchCandidates['itemStatus'],
): 'success' | 'warning' | 'secondary' {
  if (status === 'matched') return 'success';
  if (status === 'received') return 'warning';
  return 'secondary';
}

function confidenceVariant(
  confidence: DocumentRequestMatchCandidate['confidence'],
): 'success' | 'warning' | 'secondary' {
  if (confidence === 'high') return 'success';
  if (confidence === 'medium') return 'warning';
  return 'secondary';
}

export function formatCandidateMatchReason(
  cand: Pick<
    DocumentRequestMatchCandidate,
    'fileSource' | 'amountMatch' | 'amountVariance' | 'daysDiff' | 'dateMatch' | 'taxCodeMatch' | 'invoiceNumberMatch'
  >,
  t: ReturnType<typeof useTranslations<'documentRequestPanel'>>,
  formatMoney: (value: string) => string,
  options?: { isGlobalPack?: boolean | undefined },
): string {
  const parts: string[] = [];
  if (cand.fileSource === 'item_upload') {
    parts.push(t('matchReasons.itemUpload'));
  } else if (cand.fileSource === 'general_upload') {
    parts.push(t('matchReasons.generalUpload'));
  }
  if (cand.amountMatch === 'exact') {
    parts.push(t('matchReasons.amountExact'));
  } else if (cand.amountMatch === 'near') {
    parts.push(
      options?.isGlobalPack
        ? t('matchReasons.amountNearGlobal', { variance: formatMoney(cand.amountVariance) })
        : t('matchReasons.amountNear', { variance: formatMoney(cand.amountVariance) }),
    );
  }
  if (cand.dateMatch) {
    const absDays = Math.abs(cand.daysDiff);
    if (absDays === 0) {
      parts.push(t('matchReasons.sameDay'));
    } else if (absDays === 1) {
      parts.push(t('matchReasons.oneDayApart'));
    } else {
      parts.push(t('matchReasons.daysApart', { days: String(absDays) }));
    }
  }
  if (cand.invoiceNumberMatch) {
    parts.push(t('matchReasons.invoiceNumberMatch'));
  }
  if (cand.taxCodeMatch) {
    parts.push(options?.isGlobalPack ? t('matchReasons.taxIdMatch') : t('matchReasons.taxCodeMatch'));
  }
  if (parts.length === 0) {
    return t('matchReasons.manualCheck');
  }
  const [first, ...rest] = parts;
  const capitalized = first ? `${first.charAt(0).toUpperCase()}${first.slice(1)}` : '';
  return rest.length > 0 ? `${capitalized}, ${rest.join(', ')}.` : `${capitalized}.`;
}

interface RotatedLinkBanner {
  requestId: string;
  recipientName: string;
  url: string;
  expiresAt: string;
}

interface ApproveMatchFeedback {
  requestId: string;
  outcome: DocumentRequestApproveMatchResult['outcome'];
  requestCompleted: boolean;
}

export interface BatchApproveItemResult {
  itemId: string;
  documentId: string;
  partyName: string;
  invoiceLabel: string;
  bankDate: string;
  status: 'ok' | 'error';
  outcome?: DocumentRequestApproveMatchResult['outcome'] | undefined;
  requestCompleted?: boolean | undefined;
  error?: string | undefined;
}

interface BatchApproveSummary {
  requestId: string;
  recipientName: string;
  results: BatchApproveItemResult[];
}

interface PendingBatchConfirm {
  requestId: string;
  recipientName: string;
  targets: HighConfidenceMatchTarget[];
}

export interface DocumentRequestListPanelProps {
  slug: string;
  legalEntityId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canManage: boolean;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  initialExpandedRequestId?: string | null | undefined;
  initialFilter?: DocumentRequestFilter | undefined;
  isGlobalPack?: boolean | undefined;
  bookCurrency?: string | undefined;
}

function RequestDetailBody({
  slug,
  row,
  canManage,
  orgMatchesSlug,
  isGlobalOrg,
  bookCurrency,
  rotatedLinkUrl,
  onApproveMatch,
  approvingKey,
  onRequestBatchApprove,
  batchApproving,
  batchProgress,
  onCopyReminder,
  onRemind,
  reminding,
  onRequestRotate,
  onRequestRevoke,
  onRequestCancel,
  mutatingLinkOrCancel,
}: {
  slug: string;
  row: DocumentRequestRow;
  canManage: boolean;
  orgMatchesSlug: boolean;
  isGlobalOrg: boolean;
  bookCurrency: string;
  rotatedLinkUrl: string | null;
  onApproveMatch: (itemId: string, documentId: string) => void;
  approvingKey: string | null;
  onRequestBatchApprove: (targets: HighConfidenceMatchTarget[], btn: HTMLButtonElement) => void;
  batchApproving: boolean;
  batchProgress: { done: number; total: number } | null;
  onCopyReminder: (text: string) => void;
  onRemind: () => void;
  reminding: boolean;
  onRequestRotate: (btn: HTMLButtonElement) => void;
  onRequestRevoke: (btn: HTMLButtonElement) => void;
  onRequestCancel: (btn: HTMLButtonElement) => void;
  mutatingLinkOrCancel: boolean;
}) {
  const t = useTranslations('documentRequestPanel');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const candidatesQuery = useQuery({
    ...orpc.financeDocumentRequests.matchCandidates.queryOptions({
      input: { requestId: row.id, language: locale },
    }),
    enabled: orgMatchesSlug,
    staleTime: 30_000,
  });

  const active = isRequestActive(row.status);
  const data: DocumentRequestMatchCandidatesResult | undefined = orgMatchesSlug ? candidatesQuery.data : undefined;
  const reminderText = buildReminderCopyText(data?.reminderDraft ?? row.reminderDraft, rotatedLinkUrl);
  const unambiguousHighMatches = useMemo(
    () => (data ? selectUnambiguousHighConfidenceMatches(data, t('unnumberedInvoice')) : []),
    [data, t],
  );

  return (
    <div className="mt-3 space-y-3 border-t border-border pt-3" data-testid={`doc-request-detail-${row.id}`}>
      {candidatesQuery.isPending ? (
        <div className="space-y-2 py-2" aria-busy="true" aria-label={t('loadingCandidates')}>
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : candidatesQuery.isError ? (
        <LoadError
          error={candidatesQuery.error}
          refetch={candidatesQuery.refetch}
          isFetching={candidatesQuery.isFetching}
        />
      ) : data ? (
        <>
          {data.lyAssist && (data.lyAssist.text || data.lyAssist.fallbackText) && (
            <div
              className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3 text-xs"
              data-testid={`doc-request-assist-${row.id}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                {data.lyAssist.ai === 'used' && data.lyAssist.text ? (
                  <>
                    <CoworkerAttribution coworker="finance" showRole={false} />
                    <span className="font-medium text-foreground">{t('lyNoteTitle')}</span>
                  </>
                ) : (
                  <span className="font-medium text-foreground">{t('deterministicNoteTitle')}</span>
                )}
              </div>
              <p className="break-words text-muted-foreground">
                {data.lyAssist.ai === 'used' && data.lyAssist.text
                  ? data.lyAssist.text
                  : data.lyAssist.fallbackText}
              </p>
            </div>
          )}

          {canManage && active && unambiguousHighMatches.length > 0 && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-2.5"
              data-testid={`doc-request-batch-bar-${row.id}`}
            >
              <Button
                type="button"
                size="sm"
                className="min-h-11 w-full focus-visible:ring-2 sm:w-auto"
                disabled={batchApproving || approvingKey !== null || mutatingLinkOrCancel}
                loading={batchApproving}
                data-testid={`batch-approve-high-${row.id}`}
                onClick={(e) => onRequestBatchApprove(unambiguousHighMatches, e.currentTarget)}
              >
                {batchApproving && batchProgress
                  ? t('batchApproving', {
                      done: String(batchProgress.done),
                      total: String(batchProgress.total),
                    })
                  : t('batchApproveButton', { count: String(unambiguousHighMatches.length) })}
              </Button>
            </div>
          )}

          {data.generalFiles.length > 0 && (
            <div className="space-y-1.5">
              <h4 className="text-xs font-semibold text-foreground">
                {t('generalFilesTitle', { count: String(data.generalFiles.length) })}
              </h4>
              <ul className="space-y-1">
                {data.generalFiles.map((file) => (
                  <li
                    key={file.fileId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5 text-xs"
                  >
                    <span className="min-w-0 break-all font-medium text-foreground">{file.filename}</span>
                    <Badge variant={file.extractedDocumentId ? 'success' : 'secondary'}>
                      {file.extractedDocumentId ? t('fileExtracted') : t('filePendingExtraction')}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <ul className="space-y-3" aria-label={row.recipient_name}>
            {data.items.map((item) => {
              const itemActionable =
                canManage && active && (item.itemStatus === 'pending' || item.itemStatus === 'received');
              return (
                <li
                  key={item.itemId}
                  className="space-y-2 rounded-md border border-border bg-background p-3"
                  data-testid={`doc-request-item-${item.itemId}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span className="tabular-nums">{f.date(item.bankDate)}</span>
                        <MoneyText className="font-semibold text-foreground">
                          {f.money(item.bankAmount, bookCurrency)}
                        </MoneyText>
                      </div>
                      <p className="break-words text-sm text-foreground">{item.bankDescription}</p>
                    </div>
                    <Badge variant={itemStatusVariant(item.itemStatus)}>
                      {t(`itemStatus.${item.itemStatus}`)}
                    </Badge>
                  </div>

                  {item.pendingFiles.length > 0 && (
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('itemFilesTitle', { count: String(item.pendingFiles.length) })}
                      </p>
                      <ul className="space-y-1">
                        {item.pendingFiles.map((file) => (
                          <li
                            key={file.fileId}
                            className="flex flex-wrap items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1 text-xs"
                          >
                            <span className="min-w-0 break-all text-foreground">{file.filename}</span>
                            <Badge variant={file.extractedDocumentId ? 'success' : 'secondary'}>
                              {file.extractedDocumentId ? t('fileExtracted') : t('filePendingExtraction')}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {item.candidates.length > 0 ? (
                    <div className="space-y-2 pt-1">
                      <p className="text-xs font-medium text-foreground">
                        {t('candidatesTitle', { count: String(item.candidates.length) })}
                      </p>
                      <ul className="space-y-2">
                        {item.candidates.map((cand) => {
                          const key = `${item.itemId}:${cand.documentId}`;
                          const isMatching = approvingKey === key;
                          const rawInvoiceRef = [cand.invoiceSeries, cand.invoiceNumber].filter(Boolean).join('-');
                          const invoiceLabel = rawInvoiceRef || t('unnumberedInvoice');
                          const approveAriaInvoice = rawInvoiceRef || cand.partyName.trim() || t('unnumberedInvoice');
                          const candCurrency = cand.currency?.trim() ? cand.currency.trim().toUpperCase() : bookCurrency;
                          const localizedReason = formatCandidateMatchReason(
                            cand,
                            t,
                            (value) => f.money(value, bookCurrency),
                            { isGlobalPack: isGlobalOrg },
                          );
                          return (
                            <li
                              key={cand.documentId}
                              className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-2.5 sm:flex-row sm:items-center sm:justify-between"
                              data-testid={`doc-request-candidate-${cand.documentId}`}
                            >
                              <div className="min-w-0 space-y-1 text-xs">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="break-words font-semibold text-foreground">{cand.partyName}</span>
                                  {cand.partyTaxCode && (
                                    <span className="font-mono text-muted-foreground">{cand.partyTaxCode}</span>
                                  )}
                                  <Badge variant={confidenceVariant(cand.confidence)}>
                                    {t(`confidence.${cand.confidence}`)}
                                  </Badge>
                                  <span className="tabular-nums text-muted-foreground">
                                    {t('scoreLabel', { score: String(cand.score) })}
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                                  <span className={rawInvoiceRef ? 'font-mono' : undefined}>{invoiceLabel}</span>
                                  <span className="tabular-nums">{f.date(cand.invoiceDate)}</span>
                                  <MoneyText className="font-medium text-foreground">
                                    {f.money(cand.total, candCurrency)}
                                  </MoneyText>
                                  {cand.amountMatch === 'exact' ? (
                                    <span>{t('amountExact')}</span>
                                  ) : cand.amountMatch === 'near' ? (
                                    <span>
                                      {t('amountNear', { variance: f.money(cand.amountVariance, bookCurrency) })}
                                    </span>
                                  ) : null}
                                </div>
                                <p
                                  className="break-words text-muted-foreground"
                                  data-testid={`doc-request-candidate-reason-${cand.documentId}`}
                                >
                                  {localizedReason}
                                </p>
                              </div>
                              {itemActionable && (
                                <Button
                                  type="button"
                                  size="sm"
                                  className="min-h-11 w-full shrink-0 focus-visible:ring-2 sm:w-auto"
                                  disabled={approvingKey !== null || batchApproving}
                                  loading={isMatching}
                                  aria-label={
                                    isMatching
                                      ? undefined
                                      : t('approveMatchFor', {
                                          invoice: approveAriaInvoice,
                                          date: f.date(item.bankDate),
                                        })
                                  }
                                  data-testid={`approve-match-${item.itemId}-${cand.documentId}`}
                                  onClick={() => onApproveMatch(item.itemId, cand.documentId)}
                                >
                                  {isMatching ? t('approvingMatch') : t('approveMatch')}
                                </Button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : (
                    item.itemStatus !== 'matched' &&
                    item.itemStatus !== 'waived' && (
                      <p className="text-xs text-muted-foreground">{t('noCandidates')}</p>
                    )
                  )}
                </li>
              );
            })}
          </ul>
        </>
      ) : null}

      {active && (
        <div className="space-y-2 border-t border-border pt-3">
          {!canManage && <p className="text-xs text-muted-foreground">{t('readOnlyHint')}</p>}
          {canManage && row.channel === 'email' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              <span>{t('emailReminderNotice')}</span>
              <Link
                to="/$slug/inbox"
                params={{ slug }}
                search={{ status: 'pending' }}
                className="inline-flex min-h-11 items-center font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('openInboxLink')}
              </Link>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2" data-testid={`doc-request-actions-${row.id}`}>
            {reminderText && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 focus-visible:ring-2"
                data-testid={`copy-reminder-${row.id}`}
                onClick={() => onCopyReminder(reminderText)}
              >
                <ProjectIcon name="template" className="mr-1.5 h-4 w-4" aria-hidden="true" />
                {isGlobalOrg ? t('copyReminder') : t('copyZaloReminder')}
              </Button>
            )}
            {canManage && row.channel !== 'email' && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 focus-visible:ring-2"
                disabled={reminding || mutatingLinkOrCancel || batchApproving}
                loading={reminding}
                data-testid={`record-remind-${row.id}`}
                onClick={onRemind}
              >
                {reminding ? t('reminding') : t('recordRemind')}
              </Button>
            )}
            {canManage && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 focus-visible:ring-2"
                disabled={mutatingLinkOrCancel || batchApproving}
                data-testid={`rotate-link-${row.id}`}
                onClick={(e) => onRequestRotate(e.currentTarget)}
              >
                {row.hasActiveLink ? t('rotateLink') : t('generateLink')}
              </Button>
            )}
            {canManage && row.hasActiveLink && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-destructive focus-visible:ring-2"
                disabled={mutatingLinkOrCancel || batchApproving}
                data-testid={`revoke-link-${row.id}`}
                onClick={(e) => onRequestRevoke(e.currentTarget)}
              >
                {t('revokeLink')}
              </Button>
            )}
            {canManage && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-destructive focus-visible:ring-2"
                disabled={mutatingLinkOrCancel || batchApproving}
                data-testid={`cancel-request-${row.id}`}
                onClick={(e) => onRequestCancel(e.currentTarget)}
              >
                {t('cancelRequest')}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function DocumentRequestListPanel({
  slug,
  legalEntityId,
  open,
  onOpenChange,
  canManage,
  triggerRef,
  initialExpandedRequestId = null,
  initialFilter = 'active',
  isGlobalPack: isGlobalPackProp,
  bookCurrency: bookCurrencyProp,
}: DocumentRequestListPanelProps) {
  const t = useTranslations('documentRequestPanel');
  const f = useFormat();
  const contextCurrency = useOrgCurrency();
  const searchInputId = useId();

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak stale cached Global/VN pack, book currency, rows, or actions across an org switch.
  const orgMatchesSlug = Boolean(slug) && orgQuery.data?.slug === slug;
  const isGlobalOrg =
    isGlobalPackProp !== undefined
      ? isGlobalPackProp && orgMatchesSlug
      : orgMatchesSlug && isGlobalPack(orgQuery.data);
  const bookCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(bookCurrencyProp ?? orgQuery.data?.baseCurrency ?? contextCurrency)
    : 'VND';
  const effectiveCanManage = canManage && orgMatchesSlug;

  const [filter, setFilter] = useState<DocumentRequestFilter>(initialFilter);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(initialExpandedRequestId);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string>('');
  const lastCopyStatusRef = useRef<string>('');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rotatedLink, setRotatedLink] = useState<RotatedLinkBanner | null>(null);
  const [approveFeedback, setApproveFeedback] = useState<ApproveMatchFeedback | null>(null);
  const [approvingKey, setApprovingKey] = useState<string | null>(null);
  const [batchApproving, setBatchApproving] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [batchSummary, setBatchSummary] = useState<BatchApproveSummary | null>(null);
  const [confirmBatch, setConfirmBatch] = useState<PendingBatchConfirm | null>(null);

  const [confirmCancelRow, setConfirmCancelRow] = useState<DocumentRequestRow | null>(null);
  const [confirmRotateRow, setConfirmRotateRow] = useState<DocumentRequestRow | null>(null);
  const [confirmRevokeRow, setConfirmRevokeRow] = useState<DocumentRequestRow | null>(null);
  const cancelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rotateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const revokeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const batchTriggerRef = useRef<HTMLButtonElement | null>(null);
  const panelErrorRef = useRef<HTMLDivElement | null>(null);
  const approveFeedbackRef = useRef<HTMLDivElement | null>(null);
  const batchSummaryRef = useRef<HTMLDivElement | null>(null);
  const rotatedLinkRef = useRef<HTMLDivElement | null>(null);

  const batchInFlightRef = useRef(false);
  const batchRunIdRef = useRef(0);
  const unmountedRef = useRef(false);
  const scopeKey = `${slug}:${legalEntityId}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  useEffect(() => {
    if (panelError) {
      panelErrorRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    }
  }, [panelError]);

  useEffect(() => {
    if (approveFeedback) {
      approveFeedbackRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    }
  }, [approveFeedback]);

  useEffect(() => {
    if (batchSummary) {
      batchSummaryRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    }
  }, [batchSummary]);

  useEffect(() => {
    if (rotatedLink) {
      rotatedLinkRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    }
  }, [rotatedLink]);

  // Reset all scoped UI state on [slug, legalEntityId] change.
  useEffect(() => {
    setFilter(initialFilter);
    setSearchQuery('');
    if (searchInputRef.current) searchInputRef.current.value = '';
    setExpandedId(initialExpandedRequestId);
    setRotatedLink(null);
    setApproveFeedback(null);
    setBatchSummary(null);
    setConfirmBatch(null);
    batchRunIdRef.current += 1;
    batchInFlightRef.current = false;
    setBatchApproving(false);
    setBatchProgress(null);
    setApprovingKey(null);
    setPanelError(null);
    setConfirmCancelRow(null);
    setConfirmRotateRow(null);
    setConfirmRevokeRow(null);
  }, [slug, legalEntityId, initialExpandedRequestId, initialFilter]);

  useEffect(() => {
    if (!open) {
      setRotatedLink(null);
      setApproveFeedback(null);
      setBatchSummary(null);
      setConfirmBatch(null);
      setPanelError(null);
    }
  }, [open]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      batchRunIdRef.current += 1;
      batchInFlightRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const listQuery = useQuery({
    ...orpc.financeDocumentRequests.list.queryOptions({
      input: { legalEntityId },
    }),
    enabled: open && Boolean(legalEntityId) && orgMatchesSlug,
    staleTime: 30_000,
  });

  const announceStatus = (message: string) => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    const next = message === lastCopyStatusRef.current ? `${message}\u00A0` : message;
    lastCopyStatusRef.current = next;
    setCopyStatus(next);
    copyTimerRef.current = setTimeout(() => {
      setCopyStatus('');
    }, 2500);
  };

  const handleCopy = async (text: string, successLabel: string) => {
    const ok = await copyWithFallback(text);
    if (ok) {
      announceStatus(successLabel);
    } else {
      setPanelError(t('copyFailed'));
      announceStatus(t('copyFailed'));
    }
  };

  const approveMatchMutation = useMutation({
    mutationFn: async (vars: { requestId: string; itemId: string; documentId: string }) => {
      setApprovingKey(`${vars.itemId}:${vars.documentId}`);
      setPanelError(null);
      return client.financeDocumentRequests.approveMatch({
        requestId: vars.requestId,
        itemId: vars.itemId,
        documentId: vars.documentId,
      });
    },
    onSuccess: (res) => {
      setApprovingKey(null);
      setApproveFeedback({
        requestId: res.requestId,
        outcome: res.outcome,
        requestCompleted: res.requestCompleted,
      });
      toast(
        res.outcome === 'proposal_created'
          ? t('proposalCreatedSuccess')
          : res.requestCompleted
            ? t('matchedAndCompleted')
            : t('matchedSuccess'),
        'success',
      );
      void invalidateDocumentRequestQueries();
    },
    onError: (err) => {
      setApprovingKey(null);
      setPanelError(`${t('actionFailed')}: ${errorMessage(err)}`);
    },
  });

  const runBatchApprove = async (pending: PendingBatchConfirm) => {
    if (!effectiveCanManage || batchInFlightRef.current || pending.targets.length === 0) return;
    batchInFlightRef.current = true;
    const runId = ++batchRunIdRef.current;
    const startedScope = scopeKeyRef.current;
    const isStillCurrent = () =>
      !unmountedRef.current && scopeKeyRef.current === startedScope && batchRunIdRef.current === runId;

    setConfirmBatch(null);
    setPanelError(null);
    setBatchSummary(null);
    setBatchApproving(true);
    setBatchProgress({ done: 0, total: pending.targets.length });

    const results: BatchApproveItemResult[] = [];
    try {
      for (let idx = 0; idx < pending.targets.length; idx += 1) {
        if (!isStillCurrent()) break;
        const target = pending.targets[idx]!;
        try {
          const res = await client.financeDocumentRequests.approveMatch({
            requestId: target.requestId,
            itemId: target.itemId,
            documentId: target.documentId,
          });
          results.push({
            itemId: target.itemId,
            documentId: target.documentId,
            partyName: target.partyName,
            invoiceLabel: target.invoiceLabel,
            bankDate: target.bankDate,
            status: 'ok',
            outcome: res.outcome,
            requestCompleted: res.requestCompleted,
          });
        } catch (err) {
          results.push({
            itemId: target.itemId,
            documentId: target.documentId,
            partyName: target.partyName,
            invoiceLabel: target.invoiceLabel,
            bankDate: target.bankDate,
            status: 'error',
            error: errorMessage(err),
          });
        }
        if (isStillCurrent()) {
          setBatchProgress({ done: idx + 1, total: pending.targets.length });
        }
      }
    } finally {
      if (batchRunIdRef.current === runId) {
        batchInFlightRef.current = false;
      }
      if (isStillCurrent()) {
        setBatchApproving(false);
        setBatchProgress(null);
      }
    }

    if (results.some((r) => r.status === 'ok')) {
      void invalidateDocumentRequestQueries();
    }
    if (!isStillCurrent()) return;
    setBatchSummary({
      requestId: pending.requestId,
      recipientName: pending.recipientName,
      results,
    });
    const succeeded = results.filter((r) => r.status === 'ok').length;
    const failed = results.length - succeeded;
    toast(
      t('batchResultSummary', { succeeded: String(succeeded), failed: String(failed) }),
      failed > 0 ? 'error' : 'success',
    );
  };

  const remindMutation = useMutation({
    mutationFn: async (requestId: string) => {
      setPanelError(null);
      return client.financeDocumentRequests.remind({ requestId });
    },
    onSuccess: () => {
      toast(t('remindedSuccess'), 'success');
      void invalidateDocumentRequestQueries();
    },
    onError: (err) => {
      setPanelError(`${t('actionFailed')}: ${errorMessage(err)}`);
    },
  });

  const rotateLinkMutation = useMutation({
    mutationFn: async (row: DocumentRequestRow) => {
      setPanelError(null);
      const res = await client.financeDocumentRequests.linkRotate({ requestId: row.id });
      return { res, recipientName: row.recipient_name };
    },
    onSuccess: ({ res, recipientName }) => {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      setRotatedLink({
        requestId: res.requestId,
        recipientName,
        url: documentRequestShareUrl(origin, res.uploadToken),
        expiresAt: res.linkExpiresAt,
      });
      setConfirmRotateRow(null);
      toast(t('linkRotatedSuccess'), 'success');
      void invalidateDocumentRequestQueries();
    },
    onError: (err) => {
      setConfirmRotateRow(null);
      setPanelError(`${t('actionFailed')}: ${errorMessage(err)}`);
    },
  });

  const revokeLinkMutation = useMutation({
    mutationFn: async (row: DocumentRequestRow) => {
      setPanelError(null);
      return client.financeDocumentRequests.linkRevoke({ requestId: row.id });
    },
    onSuccess: (res) => {
      if (rotatedLink?.requestId === res.requestId) setRotatedLink(null);
      setConfirmRevokeRow(null);
      toast(t('linkRevokedSuccess'), 'success');
      void invalidateDocumentRequestQueries();
    },
    onError: (err) => {
      setConfirmRevokeRow(null);
      setPanelError(`${t('actionFailed')}: ${errorMessage(err)}`);
    },
  });

  const cancelMutation = useMutation({
    mutationFn: async (row: DocumentRequestRow) => {
      setPanelError(null);
      return client.financeDocumentRequests.cancel({ requestId: row.id });
    },
    onSuccess: (_res, row) => {
      if (rotatedLink?.requestId === row.id) setRotatedLink(null);
      setConfirmCancelRow(null);
      toast(t('cancelledSuccess'), 'success');
      void invalidateDocumentRequestQueries();
    },
    onError: (err) => {
      setConfirmCancelRow(null);
      setPanelError(`${t('actionFailed')}: ${errorMessage(err)}`);
    },
  });

  const handleClose = () => {
    setPanelError(null);
    setRotatedLink(null);
    setApproveFeedback(null);
    setBatchSummary(null);
    setConfirmBatch(null);
    onOpenChange(false);
  };

  const rows = orgMatchesSlug ? (listQuery.data ?? []) : [];
  const counts = {
    all: rows.length,
    overdue: rows.filter((r) => isRequestActive(r.status) && r.overdue).length,
    pending_review: rows.filter((r) => isRequestActive(r.status) && r.receivedPendingReview > 0).length,
    active: rows.filter((r) => isRequestActive(r.status)).length,
    completed: rows.filter((r) => r.status === 'completed').length,
    cancelled: rows.filter((r) => r.status === 'cancelled').length,
  };
  const filteredRows = useMemo(
    () => filterDocumentRequests(rows, filter, searchQuery),
    [rows, filter, searchQuery],
  );
  const mutatingLinkOrCancel =
    approveMatchMutation.isPending ||
    rotateLinkMutation.isPending ||
    revokeLinkMutation.isPending ||
    cancelMutation.isPending;

  const channelLabelOf = (channel: DocumentRequestRow['channel']): string => {
    if (isGlobalOrg && channel === 'zalo_copy') return t('channel.message_copy');
    return t(`channel.${channel}`);
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug) return;
    // Evaluate synchronously against the live search input ref so there is zero deferred state lag.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : searchQuery;
    const liveRows = filterDocumentRequests(rows, filter, liveQuery);
    if (liveRows.length === 0) return;

    const csv = buildDocumentRequestChaseCsv({
      rows: liveRows,
      bookCurrency,
      labels: {
        headers: {
          requestId: t('csvHeaders.requestId'),
          recipient: t('csvHeaders.recipient'),
          email: t('csvHeaders.email'),
          channel: t('csvHeaders.channel'),
          status: t('csvHeaders.status'),
          dueDate: t('csvHeaders.dueDate'),
          overdue: t('csvHeaders.overdue'),
          openItems: t('csvHeaders.openItems'),
          pendingReview: t('csvHeaders.pendingReview'),
          uploads: t('csvHeaders.uploads'),
          currency: t('csvHeaders.currency'),
          note: t('csvHeaders.note'),
          reminderDraft: t('csvHeaders.reminderDraft'),
        },
        overdueYes: t('csvOverdueYes'),
        overdueNo: t('csvOverdueNo'),
        channelLabel: channelLabelOf,
        statusLabel: (status) => t(`status.${status}`),
      },
    });
    const todayYmd = isGlobalOrg ? new Date().toISOString().slice(0, 10) : vietnamToday();
    const filename = documentRequestChaseCsvFilename({
      orgSlug: slug,
      filter,
      dateYmd: todayYmd,
    });
    const ok = downloadDocumentRequestCsv(filename, csv);
    if (ok) {
      announceStatus(t('exportCsvSuccess', { count: String(liveRows.length) }));
    } else {
      setPanelError(t('exportCsvFailed'));
      toast(t('exportCsvFailed'), 'error');
    }
  };

  const batchSucceededCount = batchSummary ? batchSummary.results.filter((r) => r.status === 'ok').length : 0;
  const batchFailedCount = batchSummary ? batchSummary.results.length - batchSucceededCount : 0;
  const batchHasProposal = batchSummary ? batchSummary.results.some((r) => r.outcome === 'proposal_created') : false;

  return (
    <>
      <PeekSheet
        open={open}
        onClose={handleClose}
        finalFocus={() => (triggerRef?.current?.isConnected ? triggerRef.current : true)}
        peekId="document-request-tracking"
        title={t('title')}
        description={t('description')}
        closeLabel={t('close')}
        size="wide"
        data-testid="document-request-list-panel"
      >
        <div className="space-y-4">
          {panelError && (
            <Alert ref={panelErrorRef} variant="destructive" role="alert" data-testid="doc-request-panel-error">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words">{panelError}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 shrink-0 focus-visible:ring-2"
                  onClick={() => setPanelError(null)}
                >
                  {t('dismissError')}
                </Button>
              </AlertDescription>
            </Alert>
          )}

          <div
            role="status"
            aria-live="polite"
            className={cn(
              'text-xs font-medium text-foreground transition-opacity',
              copyStatus ? 'opacity-100' : 'sr-only opacity-0',
            )}
            data-testid="doc-request-copy-status"
          >
            {copyStatus}
          </div>

          {approveFeedback && (
            <div
              ref={approveFeedbackRef}
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-foreground"
              data-testid={`doc-request-match-feedback-${approveFeedback.requestId}`}
            >
              <span>
                {approveFeedback.outcome === 'proposal_created'
                  ? t('proposalCreatedSuccess')
                  : approveFeedback.requestCompleted
                    ? t('matchedAndCompleted')
                    : t('matchedSuccess')}
              </span>
              {approveFeedback.outcome === 'proposal_created' && (
                <Link
                  to="/$slug/inbox"
                  params={{ slug }}
                  search={{ status: 'pending' }}
                  className="inline-flex min-h-11 items-center font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {t('openInboxLink')}
                </Link>
              )}
            </div>
          )}

          {batchSummary && (
            <div
              ref={batchSummaryRef}
              role="status"
              className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-foreground"
              data-testid={`doc-request-batch-result-${batchSummary.requestId}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">
                  {t('batchResultSummary', {
                    succeeded: String(batchSucceededCount),
                    failed: String(batchFailedCount),
                  })}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {batchHasProposal && (
                    <Link
                      to="/$slug/inbox"
                      params={{ slug }}
                      search={{ status: 'pending' }}
                      className="inline-flex min-h-11 items-center font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {t('openInboxLink')}
                    </Link>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 shrink-0 focus-visible:ring-2"
                    onClick={() => setBatchSummary(null)}
                  >
                    {t('dismissBatchResult')}
                  </Button>
                </div>
              </div>
              <ul className="space-y-1">
                {batchSummary.results.map((item) => (
                  <li
                    key={`${item.itemId}:${item.documentId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5"
                    data-testid={`doc-request-batch-item-${item.itemId}`}
                  >
                    <span className="min-w-0 break-words">
                      <span className="font-medium">{item.partyName}</span> ({item.invoiceLabel}) ·{' '}
                      <span className="tabular-nums">{f.date(item.bankDate)}</span>
                    </span>
                    <Badge variant={item.status === 'ok' ? 'success' : 'destructive'}>
                      {item.status === 'ok'
                        ? item.outcome === 'proposal_created'
                          ? t('batchItemProposal')
                          : t('batchItemMatched')
                        : t('batchItemFailed', { error: item.error ?? t('actionFailed') })}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {rotatedLink && (
            <div
              ref={rotatedLinkRef}
              className="space-y-2 rounded-md border border-border bg-muted/40 p-3"
              data-testid="doc-request-panel-rotated-link"
            >
              <div className="space-y-0.5">
                <p className="text-sm font-semibold text-foreground" role="status">
                  {t('rotatedLinkTitle', { recipient: rotatedLink.recipientName })}
                </p>
                <p className="text-xs text-muted-foreground">{t('rotatedLinkNotice')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('rotatedLinkExpires', {
                    date: f.date(
                      isGlobalOrg
                        ? rotatedLink.expiresAt.slice(0, 10)
                        : vietnamToday(new Date(rotatedLink.expiresAt)),
                    ),
                  })}
                </p>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  readOnly
                  value={rotatedLink.url}
                  aria-label={t('rotatedLinkTitle', { recipient: rotatedLink.recipientName })}
                  className="min-h-11 font-mono text-xs"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  type="button"
                  className="min-h-11 shrink-0 focus-visible:ring-2"
                  onClick={() => void handleCopy(rotatedLink.url, t('copiedLink'))}
                >
                  {t('copyLink')}
                </Button>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex flex-1 items-center gap-2">
              <label htmlFor={searchInputId} className="sr-only">
                {t('searchLabel')}
              </label>
              <Input
                id={searchInputId}
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                maxLength={DOCUMENT_REQUEST_SEARCH_MAX_LENGTH}
                placeholder={t('searchPlaceholder')}
                aria-label={t('searchLabel')}
                className="min-h-11 flex-1"
                data-testid="doc-request-search-input"
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 shrink-0 focus-visible:ring-2"
                  data-testid="doc-request-search-clear"
                  onClick={() => {
                    setSearchQuery('');
                    if (searchInputRef.current) {
                      searchInputRef.current.value = '';
                      searchInputRef.current.focus();
                    }
                  }}
                >
                  {t('clearSearch')}
                </Button>
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 focus-visible:ring-2"
              disabled={!orgMatchesSlug || listQuery.isPending || listQuery.isError || filteredRows.length === 0}
              data-testid="doc-request-export-csv"
              onClick={handleExportCsv}
            >
              {t('exportCsv')}
            </Button>
          </div>

          <div
            className="flex flex-wrap gap-2"
            role="group"
            aria-label={t('filters.label')}
            data-testid="doc-request-filter-group"
          >
            {(['all', 'overdue', 'pending_review', 'active', 'completed', 'cancelled'] as const).map((key) => (
              <Button
                key={key}
                type="button"
                variant={filter === key ? 'secondary' : 'outline'}
                size="sm"
                className="min-h-11 focus-visible:ring-2"
                aria-pressed={filter === key}
                data-testid={`doc-request-filter-${key}`}
                onClick={() => setFilter(key)}
              >
                {t(`filters.${key}`, { count: String(counts[key]) })}
              </Button>
            ))}
          </div>

          {!orgMatchesSlug ? (
            orgQuery.isError ? (
              <LoadError
                error={orgQuery.error}
                refetch={orgQuery.refetch}
                isFetching={orgQuery.isFetching}
              />
            ) : (
              <div className="space-y-3 py-2" aria-busy="true" aria-label={t('orgLoading')} data-testid="doc-request-org-guard">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
              </div>
            )
          ) : listQuery.isPending ? (
            <div className="space-y-3 py-2" aria-busy="true" aria-label={t('loadingList')}>
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : listQuery.isError ? (
            <LoadError
              error={listQuery.error}
              refetch={listQuery.refetch}
              isFetching={listQuery.isFetching}
            />
          ) : rows.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
          ) : filteredRows.length === 0 ? (
            <Empty title={searchQuery.trim() ? t('emptySearch') : t('emptyFiltered')} compact />
          ) : (
            <ul className="space-y-3" data-testid="doc-request-list">
              {filteredRows.map((row) => {
                const isExpanded = expandedId === row.id;
                const detailId = `doc-request-detail-${row.id}`;
                return (
                  <li
                    key={row.id}
                    className="rounded-lg border border-border bg-card p-3.5"
                    data-testid={`doc-request-row-${row.id}`}
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h3 className="break-words text-sm font-semibold text-foreground">
                            {row.recipient_name}
                          </h3>
                          <Badge variant={requestStatusVariant(row.status)}>
                            {t(`status.${row.status}`)}
                          </Badge>
                          <Badge variant="outline">{channelLabelOf(row.channel)}</Badge>
                          {row.overdue && (
                            <Badge variant="destructive" data-testid={`doc-request-overdue-${row.id}`}>
                              {t('overdueBadge')}
                            </Badge>
                          )}
                          {row.receivedPendingReview > 0 && (
                            <Badge variant="warning" data-testid={`doc-request-received-${row.id}`}>
                              {t('receivedPendingBadge', { count: String(row.receivedPendingReview) })}
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          <span className="tabular-nums">{t('dueDate', { date: f.date(row.due_date) })}</span>
                          <span className="tabular-nums">
                            {t('uploadQuota', {
                              uploaded: String(row.uploadCount),
                              max: String(row.maxUploads),
                            })}
                          </span>
                        </div>
                        {row.note && (
                          <p className="break-words text-xs text-muted-foreground">{row.note}</p>
                        )}
                      </div>

                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 w-full shrink-0 focus-visible:ring-2 sm:w-auto"
                        aria-expanded={isExpanded}
                        aria-controls={isExpanded ? detailId : undefined}
                        aria-label={
                          isExpanded
                            ? t('collapseFor', { recipient: row.recipient_name })
                            : t('expandFor', { recipient: row.recipient_name })
                        }
                        data-testid={`doc-request-toggle-${row.id}`}
                        onClick={() => setExpandedId((cur) => (cur === row.id ? null : row.id))}
                      >
                        {isExpanded ? t('collapse') : t('expand')}
                      </Button>
                    </div>

                    {isExpanded && (
                      <div id={detailId}>
                        <RequestDetailBody
                          slug={slug}
                          row={row}
                          canManage={effectiveCanManage}
                          orgMatchesSlug={orgMatchesSlug}
                          isGlobalOrg={isGlobalOrg}
                          bookCurrency={bookCurrency}
                          rotatedLinkUrl={rotatedLink?.requestId === row.id ? rotatedLink.url : null}
                          onApproveMatch={(itemId, documentId) =>
                            approveMatchMutation.mutate({ requestId: row.id, itemId, documentId })
                          }
                          approvingKey={approvingKey}
                          onRequestBatchApprove={(targets, btn) => {
                            batchTriggerRef.current = btn;
                            setConfirmBatch({
                              requestId: row.id,
                              recipientName: row.recipient_name,
                              targets,
                            });
                          }}
                          batchApproving={batchApproving}
                          batchProgress={batchProgress}
                          onCopyReminder={(text) => void handleCopy(text, t('copiedReminder'))}
                          onRemind={() => remindMutation.mutate(row.id)}
                          reminding={remindMutation.isPending && remindMutation.variables === row.id}
                          onRequestRotate={(btn) => {
                            rotateTriggerRef.current = btn;
                            setConfirmRotateRow(row);
                          }}
                          onRequestRevoke={(btn) => {
                            revokeTriggerRef.current = btn;
                            setConfirmRevokeRow(row);
                          }}
                          onRequestCancel={(btn) => {
                            cancelTriggerRef.current = btn;
                            setConfirmCancelRow(row);
                          }}
                          mutatingLinkOrCancel={mutatingLinkOrCancel}
                        />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </PeekSheet>

      <ConfirmDialog
        open={confirmBatch !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmBatch(null);
        }}
        finalFocus={() => (batchTriggerRef.current?.isConnected ? batchTriggerRef.current : true)}
        title={t('batchConfirmTitle', { count: String(confirmBatch?.targets.length ?? 0) })}
        description={t('batchConfirmDesc', {
          count: String(confirmBatch?.targets.length ?? 0),
          recipient: confirmBatch?.recipientName ?? '',
        })}
        confirm={t('batchConfirmAction')}
        onConfirm={() => {
          if (confirmBatch) {
            void runBatchApprove(confirmBatch);
          }
        }}
      />

      <ConfirmDialog
        open={confirmRotateRow !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmRotateRow(null);
        }}
        finalFocus={() => (rotateTriggerRef.current?.isConnected ? rotateTriggerRef.current : true)}
        title={confirmRotateRow?.hasActiveLink ? t('rotateConfirmTitle') : t('generateConfirmTitle')}
        description={
          confirmRotateRow?.hasActiveLink
            ? t('rotateConfirmDesc', { recipient: confirmRotateRow.recipient_name })
            : t('generateConfirmDesc', { recipient: confirmRotateRow?.recipient_name ?? '' })
        }
        confirm={confirmRotateRow?.hasActiveLink ? t('rotateLink') : t('generateLink')}
        onConfirm={() => {
          if (confirmRotateRow) rotateLinkMutation.mutate(confirmRotateRow);
        }}
      />

      <ConfirmDialog
        open={confirmRevokeRow !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmRevokeRow(null);
        }}
        finalFocus={() => (revokeTriggerRef.current?.isConnected ? revokeTriggerRef.current : true)}
        destructive
        title={t('revokeConfirmTitle')}
        description={t('revokeConfirmDesc', { recipient: confirmRevokeRow?.recipient_name ?? '' })}
        confirm={t('revokeLink')}
        onConfirm={() => {
          if (confirmRevokeRow) revokeLinkMutation.mutate(confirmRevokeRow);
        }}
      />

      <ConfirmDialog
        open={confirmCancelRow !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmCancelRow(null);
        }}
        finalFocus={() => (cancelTriggerRef.current?.isConnected ? cancelTriggerRef.current : true)}
        destructive
        title={t('cancelConfirmTitle')}
        description={t('cancelConfirmDesc', { recipient: confirmCancelRow?.recipient_name ?? '' })}
        confirm={t('cancelConfirmAction')}
        onConfirm={() => {
          if (confirmCancelRow) cancelMutation.mutate(confirmCancelRow);
        }}
      />
    </>
  );
}
