// SPDX-License-Identifier: AGPL-3.0-only
// Document Request Tracking Panel (Wave 6A-2, Refs #10431, #10429):
// Lists missing-document requests, inspects uploaded files and deterministic/Ly match candidates,
// supports 1-click approve-and-match, Zalo reminder copy / remind recording, link rotate/revoke,
// and cancellation inside a responsive PeekSheet. Works 100% with AI off; never adds "Hoi Ly" chat UI.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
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
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { copyText, documentRequestShareUrl } from '../lib/document-request-link.ts';
import { scrollBehavior } from '../lib/media.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CoworkerAttribution } from './proposal-surface.tsx';
import { Empty, LoadError, MoneyText, PeekSheet } from './ui.tsx';

export type DocumentRequestFilter = 'all' | 'active' | 'completed' | 'cancelled';

const ACTIVE_STATUSES = new Set<DocumentRequestRow['status']>(['draft', 'sent', 'partially_received']);

export function isRequestActive(status: DocumentRequestRow['status']): boolean {
  return ACTIVE_STATUSES.has(status);
}

export function filterDocumentRequests(
  rows: readonly DocumentRequestRow[],
  filter: DocumentRequestFilter,
): DocumentRequestRow[] {
  if (filter === 'all') return [...rows];
  if (filter === 'active') return rows.filter((r) => isRequestActive(r.status));
  return rows.filter((r) => r.status === filter);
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
    parts.push(t('matchReasons.amountNear', { variance: formatMoney(cand.amountVariance) }));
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
    parts.push(t('matchReasons.taxCodeMatch'));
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

export interface DocumentRequestListPanelProps {
  slug: string;
  legalEntityId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canManage: boolean;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  initialExpandedRequestId?: string | null | undefined;
  initialFilter?: DocumentRequestFilter | undefined;
}

function RequestDetailBody({
  slug,
  row,
  canManage,
  rotatedLinkUrl,
  onApproveMatch,
  approvingKey,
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
  rotatedLinkUrl: string | null;
  onApproveMatch: (itemId: string, documentId: string) => void;
  approvingKey: string | null;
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
    staleTime: 30_000,
  });

  const active = isRequestActive(row.status);
  const data: DocumentRequestMatchCandidatesResult | undefined = candidatesQuery.data;
  const reminderText = buildReminderCopyText(data?.reminderDraft ?? row.reminderDraft, rotatedLinkUrl);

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
                        <MoneyText className="font-semibold text-foreground">{f.money(item.bankAmount)}</MoneyText>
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
                          const localizedReason = formatCandidateMatchReason(cand, t, (value) => f.money(value));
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
                                  <MoneyText className="font-medium text-foreground">{f.money(cand.total)}</MoneyText>
                                  <span>
                                    {cand.amountMatch === 'exact'
                                      ? t('amountExact')
                                      : t('amountNear', { variance: f.money(cand.amountVariance) })}
                                  </span>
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
                                  className="min-h-11 w-full shrink-0 sm:w-auto"
                                  disabled={approvingKey !== null}
                                  loading={isMatching}
                                  aria-label={t('approveMatchFor', {
                                    invoice: approveAriaInvoice,
                                    date: f.date(item.bankDate),
                                  })}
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
                className="inline-flex min-h-11 items-center font-medium text-link hover:underline"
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
                className="min-h-11"
                data-testid={`copy-reminder-${row.id}`}
                onClick={() => onCopyReminder(reminderText)}
              >
                <ProjectIcon name="template" className="mr-1.5 h-4 w-4" aria-hidden="true" />
                {t('copyZaloReminder')}
              </Button>
            )}
            {canManage && row.channel !== 'email' && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={reminding || mutatingLinkOrCancel}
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
                className="min-h-11"
                disabled={mutatingLinkOrCancel}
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
                className="min-h-11 text-destructive"
                disabled={mutatingLinkOrCancel}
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
                className="min-h-11 text-destructive"
                disabled={mutatingLinkOrCancel}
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
}: DocumentRequestListPanelProps) {
  const t = useTranslations('documentRequestPanel');
  const f = useFormat();

  const [filter, setFilter] = useState<DocumentRequestFilter>(initialFilter);
  const [expandedId, setExpandedId] = useState<string | null>(initialExpandedRequestId);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string>('');
  const lastCopyStatusRef = useRef<string>('');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rotatedLink, setRotatedLink] = useState<RotatedLinkBanner | null>(null);
  const [approveFeedback, setApproveFeedback] = useState<ApproveMatchFeedback | null>(null);
  const [approvingKey, setApprovingKey] = useState<string | null>(null);

  const [confirmCancelRow, setConfirmCancelRow] = useState<DocumentRequestRow | null>(null);
  const [confirmRotateRow, setConfirmRotateRow] = useState<DocumentRequestRow | null>(null);
  const [confirmRevokeRow, setConfirmRevokeRow] = useState<DocumentRequestRow | null>(null);
  const cancelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rotateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const revokeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const panelErrorRef = useRef<HTMLDivElement | null>(null);
  const approveFeedbackRef = useRef<HTMLDivElement | null>(null);
  const rotatedLinkRef = useRef<HTMLDivElement | null>(null);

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
    if (rotatedLink) {
      rotatedLinkRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    }
  }, [rotatedLink]);

  useEffect(() => {
    setExpandedId(initialExpandedRequestId);
    setRotatedLink(null);
    setApproveFeedback(null);
    setPanelError(null);
    setConfirmCancelRow(null);
    setConfirmRotateRow(null);
    setConfirmRevokeRow(null);
  }, [legalEntityId, initialExpandedRequestId]);

  useEffect(() => {
    if (!open) {
      setRotatedLink(null);
      setApproveFeedback(null);
      setPanelError(null);
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const listQuery = useQuery({
    ...orpc.financeDocumentRequests.list.queryOptions({
      input: { legalEntityId },
    }),
    enabled: open && Boolean(legalEntityId),
    staleTime: 30_000,
  });

  const announceCopy = (message: string) => {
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
      announceCopy(successLabel);
    } else {
      setPanelError(t('copyFailed'));
      announceCopy(t('copyFailed'));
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
    onOpenChange(false);
  };

  const rows = listQuery.data ?? [];
  const counts = {
    all: rows.length,
    active: rows.filter((r) => isRequestActive(r.status)).length,
    completed: rows.filter((r) => r.status === 'completed').length,
    cancelled: rows.filter((r) => r.status === 'cancelled').length,
  };
  const filteredRows = filterDocumentRequests(rows, filter);
  const mutatingLinkOrCancel =
    approveMatchMutation.isPending ||
    rotateLinkMutation.isPending ||
    revokeLinkMutation.isPending ||
    cancelMutation.isPending;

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
                  className="min-h-11 shrink-0"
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
                  className="inline-flex min-h-11 items-center font-medium text-link hover:underline"
                >
                  {t('openInboxLink')}
                </Link>
              )}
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
                  {t('rotatedLinkExpires', { date: f.date(vietnamToday(new Date(rotatedLink.expiresAt))) })}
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
                  className="min-h-11 shrink-0"
                  onClick={() => void handleCopy(rotatedLink.url, t('copiedLink'))}
                >
                  {t('copyLink')}
                </Button>
              </div>
            </div>
          )}

          <div
            className="flex flex-wrap gap-2"
            role="group"
            aria-label={t('filters.label')}
            data-testid="doc-request-filter-group"
          >
            {(['active', 'all', 'completed', 'cancelled'] as const).map((key) => (
              <Button
                key={key}
                type="button"
                variant={filter === key ? 'secondary' : 'outline'}
                size="sm"
                className="min-h-11"
                aria-pressed={filter === key}
                data-testid={`doc-request-filter-${key}`}
                onClick={() => setFilter(key)}
              >
                {t(`filters.${key}`, { count: String(counts[key]) })}
              </Button>
            ))}
          </div>

          {listQuery.isPending ? (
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
            <Empty title={t('emptyFiltered')} compact />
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
                          <Badge variant="outline">{t(`channel.${row.channel}`)}</Badge>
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
                        className="min-h-11 w-full shrink-0 sm:w-auto"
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
                          canManage={canManage}
                          rotatedLinkUrl={rotatedLink?.requestId === row.id ? rotatedLink.url : null}
                          onApproveMatch={(itemId, documentId) =>
                            approveMatchMutation.mutate({ requestId: row.id, itemId, documentId })
                          }
                          approvingKey={approvingKey}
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
