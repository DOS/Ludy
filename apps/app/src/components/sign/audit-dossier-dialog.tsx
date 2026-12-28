// SPDX-License-Identifier: AGPL-3.0-only
// Quarterly & filtered tax/accountant audit dossier export dialog (#5965, Slice 7c-5).
// Provides deterministic readiness checks (100% AI-off parity), optional Vy summary ('sign.audit_readiness'),
// and 1-click ZIP export (formula-safe CSV + sealed PDFs + certificates + KYC/deposit proofs + README).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_ENVELOPE_STATUSES,
  type SignDossierTaxAuditPiece,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { AiMeter } from '../ai-meter.tsx';
import { Empty, ErrorText } from '../ui.tsx';
import { useFormat, useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage } from '../../lib/api.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import {
  SIGN_DOSSIER_MAX_ENVELOPES,
  downloadSignAuditDossierZip,
  signApi,
  type SignAuditReadinessAiResult,
  type SignDossierEnvelopeReadiness,
  type SignDossierFilterInput,
} from '../../lib/sign-api.ts';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import { toast } from '../../lib/toast.ts';
import {
  computeTaxAuditFilterCounts,
  filterEnvelopesByTaxAuditFilter,
  type TaxAuditMatrixFilter,
} from '../../lib/sign-accounting-handover.ts';
import { AuditHandoverPackBar } from './audit-handover-pack-bar.tsx';

export interface AuditDossierDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgSlug?: string | undefined;
  canUseVy?: boolean | undefined;
}

const READINESS_BADGE_VARIANT = {
  ready: 'success',
  incomplete: 'warning',
  attention: 'destructive',
} as const;

const AI_SEVERITY_VARIANT = {
  info: 'secondary',
  warn: 'warning',
  critical: 'destructive',
} as const;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function vietnamQuarterRange(offsetQuarters = 0, now = new Date()): { dateFrom: string; dateTo: string } {
  const vnParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = Number(vnParts.find((p) => p.type === 'year')?.value ?? now.getUTCFullYear());
  const month = Number(vnParts.find((p) => p.type === 'month')?.value ?? now.getUTCMonth() + 1);
  const currentQ = Math.floor((month - 1) / 3);
  const totalQuarters = year * 4 + currentQ + offsetQuarters;
  const targetYear = Math.floor(totalQuarters / 4);
  const targetQ = ((totalQuarters % 4) + 4) % 4;
  const startMonth = targetQ * 3 + 1;
  const endMonth = startMonth + 2;
  const lastDay = new Date(Date.UTC(targetYear, endMonth, 0)).getUTCDate();
  return {
    dateFrom: `${targetYear}-${pad2(startMonth)}-01`,
    dateTo: `${targetYear}-${pad2(endMonth)}-${pad2(lastDay)}`,
  };
}

function triggerZipDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function kycBadgeMeta(
  item: SignDossierEnvelopeReadiness,
  t: (key: string) => string,
): { variant: 'success' | 'warning' | 'destructive' | 'outline'; label: string } | null {
  if (item.sourceKind === 'hr_contract' || item.sourceKind === 'meeting_minutes') {
    return null;
  }
  if (item.kycStatus === 'matched') {
    return { variant: 'success', label: t('kycBadge.matched') };
  }
  if (item.kycStatus === 'pending') {
    return { variant: 'warning', label: t('kycBadge.pending') };
  }
  if (item.kycStatus === 'mismatch') {
    return { variant: 'destructive', label: t('kycBadge.mismatch') };
  }
  if (item.kycStatus === 'needs_review') {
    return { variant: 'warning', label: t('kycBadge.needs_review') };
  }
  return { variant: 'outline', label: t('kycBadge.missing') };
}

function taxMatrixScoreVariant(
  completeCount: number,
): 'success' | 'warning' | 'destructive' {
  if (completeCount >= 4) return 'success';
  if (completeCount >= 2) return 'warning';
  return 'destructive';
}

const TAX_MATRIX_FILTERS: readonly TaxAuditMatrixFilter[] = [
  'all',
  'incomplete_4',
  'contract',
  'acceptance',
  'invoice',
  'bank_proof',
];

const TAX_PIECE_FIELDS: readonly {
  readonly key: SignDossierTaxAuditPiece;
  readonly prop: 'contract' | 'acceptance' | 'invoice' | 'bankProof';
}[] = [
  { key: 'contract', prop: 'contract' },
  { key: 'acceptance', prop: 'acceptance' },
  { key: 'invoice', prop: 'invoice' },
  { key: 'bank_proof', prop: 'bankProof' },
];

export function AuditDossierDialog({
  open,
  onOpenChange,
  orgSlug,
  canUseVy = true,
}: AuditDossierDialogProps) {
  const t = useTranslations('sign.dossier');
  const tSign = useTranslations('sign');
  const common = useTranslations('common');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const initialQuarter = vietnamQuarterRange(0);
  const [dateFrom, setDateFrom] = useState(initialQuarter.dateFrom);
  const [dateTo, setDateTo] = useState(initialQuarter.dateTo);
  const [status, setStatus] = useState<SignEnvelopeStatus | ''>('completed');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [includeConfidential, setIncludeConfidential] = useState(false);
  const [taxFilter, setTaxFilter] = useState<TaxAuditMatrixFilter>('all');
  const [vyState, setVyState] = useState<{ key: string; result: SignAuditReadinessAiResult } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const filters: SignDossierFilterInput = {
    ...(dateFrom.trim() ? { dateFrom: dateFrom.trim() } : {}),
    ...(dateTo.trim() ? { dateTo: dateTo.trim() } : {}),
    ...(status ? { status } : {}),
    ...(search.trim() ? { search: search.trim() } : {}),
    ...(includeConfidential ? { includeConfidential: true } : {}),
  };
  const debouncedFilters: SignDossierFilterInput = {
    ...(dateFrom.trim() ? { dateFrom: dateFrom.trim() } : {}),
    ...(dateTo.trim() ? { dateTo: dateTo.trim() } : {}),
    ...(status ? { status } : {}),
    ...(debouncedSearch.trim() ? { search: debouncedSearch.trim() } : {}),
    ...(includeConfidential ? { includeConfidential: true } : {}),
  };
  const vyFilters: SignDossierFilterInput = {
    ...(dateFrom.trim() ? { dateFrom: dateFrom.trim() } : {}),
    ...(dateTo.trim() ? { dateTo: dateTo.trim() } : {}),
    ...(status ? { status } : {}),
    ...(debouncedSearch.trim() ? { search: debouncedSearch.trim() } : {}),
  };
  const vyLanguage: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const vyRequestKey = JSON.stringify({ orgSlug: orgSlug ?? '', ...vyFilters, language: vyLanguage });
  const vyResult = vyState?.key === vyRequestKey ? vyState.result : null;

  const readinessQuery = useQuery({
    queryKey: ['sign', 'dossier', 'readiness', orgSlug ?? '', debouncedFilters],
    queryFn: () => signApi.getDossierReadiness(debouncedFilters),
    enabled: open,
  });

  const vyMutation = useMutation({
    mutationFn: (req: { key: string; input: SignDossierFilterInput & { language: 'vi' | 'en' } }) =>
      signApi.analyzeDossierReadiness(req.input),
    onSuccess: (res, req) => {
      setVyState({ key: req.key, result: res });
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const applyQuarter = (offset: number) => {
    const q = vietnamQuarterRange(offset);
    setDateFrom(q.dateFrom);
    setDateTo(q.dateTo);
    setVyState(null);
  };

  const handleDownloadZip = async () => {
    if (downloading) return;
    setDownloadError(null);
    setDownloading(true);
    try {
      const blob = await downloadSignAuditDossierZip(filters, orgSlug);
      const periodTag =
        filters.dateFrom && filters.dateTo
          ? `${filters.dateFrom}_${filters.dateTo}`
          : new Date().toISOString().slice(0, 10);
      triggerZipDownload(blob, `ho-so-kiem-toan-${periodTag}.zip`);
      toast(t('downloadingToast'));
    } catch (err) {
      const msg = errorMessage(err);
      setDownloadError(msg);
      toast(msg, 'error');
    } finally {
      setDownloading(false);
    }
  };

  const readiness = readinessQuery.data;
  const taxCounts = readiness ? computeTaxAuditFilterCounts(readiness.items) : null;
  const filteredItems = readiness ? filterEnvelopesByTaxAuditFilter(readiness.items, taxFilter) : [];
  const hasCommercialForVy = Boolean(
    readiness?.items.some(
      (item) => item.sourceKind !== 'hr_contract' && item.sourceKind !== 'meeting_minutes',
    ),
  );
  const canDownload = Boolean(readiness && readiness.items.length > 0 && !readiness.truncated);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] min-w-0 overflow-y-auto sm:max-w-5xl"
        closeLabel={common('close')}
        data-testid="sign-audit-dossier-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <AuditHandoverPackBar
            dateFrom={dateFrom}
            dateTo={dateTo}
            locale={vyLanguage}
            orgLabel={orgSlug}
            readiness={readiness}
            vyResult={vyResult}
            onSelectPeriod={(nextFrom, nextTo) => {
              setDateFrom(nextFrom);
              setDateTo(nextTo);
              setVyState(null);
            }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => applyQuarter(0)}
            >
              {t('currentQuarterButton')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => applyQuarter(-1)}
            >
              {t('previousQuarterButton')}
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1.5">
              <Label htmlFor="sign-dossier-date-from">{t('dateFromLabel')}</Label>
              <Input
                id="sign-dossier-date-from"
                type="date"
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setVyState(null);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sign-dossier-date-to">{t('dateToLabel')}</Label>
              <Input
                id="sign-dossier-date-to"
                type="date"
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setVyState(null);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sign-dossier-status">{t('statusLabel')}</Label>
              <NativeSelect
                id="sign-dossier-status"
                value={status}
                onChange={(e) => {
                  setStatus((e.target.value as SignEnvelopeStatus | '') || '');
                  setVyState(null);
                }}
              >
                <NativeSelectOption value="">{t('statusAll')}</NativeSelectOption>
                {SIGN_ENVELOPE_STATUSES.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {tSign(`statuses.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sign-dossier-search">{t('searchLabel')}</Label>
              <Input
                id="sign-dossier-search"
                type="search"
                value={search}
                placeholder={t('searchPlaceholder')}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setVyState(null);
                }}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
            <div className="flex items-center gap-2.5">
              <Checkbox
                id="sign-dossier-include-confidential"
                checked={includeConfidential}
                onCheckedChange={(checked) => {
                  setIncludeConfidential(checked === true);
                  setVyState(null);
                }}
              />
              <Label htmlFor="sign-dossier-include-confidential" className="cursor-pointer text-xs font-normal">
                {t('includeConfidentialLabel')}
              </Label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={readinessQuery.isFetching}
                onClick={() => void readinessQuery.refetch()}
              >
                {t('refreshButton')}
              </Button>
              {canUseVy ? (
                <AiActionButton
                  aiModule="sign"
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  loading={vyMutation.isPending}
                  disabled={!hasCommercialForVy}
                  onClick={() =>
                    vyMutation.mutate({
                      key: vyRequestKey,
                      input: { ...vyFilters, language: vyLanguage },
                    })
                  }
                  data-testid="sign-audit-dossier-vy-btn"
                >
                  {t('vyCheckButton')}
                </AiActionButton>
              ) : null}
            </div>
          </div>

          {canUseVy && includeConfidential ? (
            <Alert data-testid="sign-audit-dossier-confidential-ai-note">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {t('taxMatrix.confidentialExcludedFromVy')}
              </AlertDescription>
            </Alert>
          ) : null}

          {canUseVy ? <AiMeter module="sign" /> : null}

          {readinessQuery.isError ? <ErrorText>{errorMessage(readinessQuery.error)}</ErrorText> : null}
          {downloadError ? <ErrorText>{downloadError}</ErrorText> : null}

          {readiness ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2" data-testid="sign-audit-dossier-summary">
                <Badge variant="outline">{t('summaryTotal', { count: String(readiness.totalMatched) })}</Badge>
                <Badge variant="success">{t('summaryReady', { count: String(readiness.readyCount) })}</Badge>
                <Badge variant="warning">{t('summaryIncomplete', { count: String(readiness.incompleteCount) })}</Badge>
                <Badge variant="destructive">{t('summaryAttention', { count: String(readiness.attentionCount) })}</Badge>
              </div>

              {taxCounts && readiness.items.length > 0 ? (
                <div className="space-y-1.5" data-testid="sign-audit-tax-matrix-filters">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{t('taxMatrix.filterLabel')}</span>
                    {taxFilter !== 'all' ? (
                      <span className="tabular-nums" data-testid="sign-audit-tax-filter-count">
                        {t('taxMatrix.showingFiltered', {
                          shown: String(filteredItems.length),
                          total: String(readiness.items.length),
                        })}
                      </span>
                    ) : null}
                  </div>
                  <div
                    role="group"
                    aria-label={t('taxMatrix.filterLabel')}
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    {TAX_MATRIX_FILTERS.map((filterKey) => {
                      const active = taxFilter === filterKey;
                      return (
                        <Button
                          key={filterKey}
                          type="button"
                          size="sm"
                          variant={active ? 'default' : 'outline'}
                          aria-pressed={active}
                          className="min-h-11 min-w-0 whitespace-normal px-2.5 text-left text-xs [overflow-wrap:anywhere]"
                          onClick={() => setTaxFilter(filterKey)}
                          data-testid={`sign-audit-tax-filter-${filterKey}`}
                        >
                          <span className="tabular-nums">
                            {t(`taxMatrix.filters.${filterKey}`, {
                              count: String(taxCounts[filterKey]),
                            })}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {readiness.truncated ? (
                <Alert variant="destructive">
                  <AlertDescription>
                    {t('truncatedWarning', {
                      count: String(readiness.totalMatched),
                      max: String(SIGN_DOSSIER_MAX_ENVELOPES),
                    })}
                  </AlertDescription>
                </Alert>
              ) : null}

              {vyResult ? (
                vyResult.ai === 'used' && (vyResult.summaryText || vyResult.findings.length > 0) ? (
                  <ProposalSurface proposed data-testid="sign-audit-dossier-vy-panel">
                    <div className="space-y-2.5">
                      <CoworkerAttribution
                        coworker="gm"
                        badgeLabel={t('vySuggestionBadge')}
                        badgeVariant="proposal"
                      />
                      {vyResult.summaryText ? (
                        <p className="text-sm text-foreground">{vyResult.summaryText}</p>
                      ) : null}
                      {vyResult.findings.length > 0 ? (
                        <ul className="space-y-2">
                          {vyResult.findings.map((finding, idx) => {
                            const matchedEnvelope = vyResult.readiness.items.find(
                              (item) => item.envelopeId === finding.envelopeId,
                            );
                            return (
                              <li
                                key={`${finding.envelopeId}-${idx}`}
                                className="rounded-lg border border-border bg-card p-2.5 text-xs"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <Badge variant={AI_SEVERITY_VARIANT[finding.severity]}>{finding.severity}</Badge>
                                  {matchedEnvelope ? (
                                    <Badge variant="outline">
                                      {matchedEnvelope.certificateCode
                                        ? `${matchedEnvelope.certificateCode} - ${matchedEnvelope.title}`
                                        : matchedEnvelope.title}
                                    </Badge>
                                  ) : null}
                                  <span className="font-medium text-foreground">{finding.title}</span>
                                </div>
                                <p className="mt-1 text-muted-foreground">{finding.recommendation}</p>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </div>
                  </ProposalSurface>
                ) : vyResult.ai === 'off' || vyResult.ai === 'budget' || vyResult.ai === 'busy' ? (
                  <Alert>
                    <AlertDescription>{t('vyOffNotice')}</AlertDescription>
                  </Alert>
                ) : vyResult.ai === 'failed' ? (
                  <Alert variant="destructive">
                    <AlertDescription>{t('vyFailedNotice')}</AlertDescription>
                  </Alert>
                ) : (
                  <Alert>
                    <AlertDescription>{t('vyEmptyNotice')}</AlertDescription>
                  </Alert>
                )
              ) : null}

              {readiness.items.length === 0 ? (
                <Empty title={t('emptyTitle')} />
              ) : filteredItems.length === 0 ? (
                <Empty title={t('taxMatrix.emptyFiltered')} />
              ) : (
                <Table
                  container={{ className: 'max-h-72 min-w-0 overflow-auto rounded-lg border border-border' }}
                  className="text-xs"
                >
                    <TableHeader className="sticky top-0 bg-muted/80 text-muted-foreground">
                      <TableRow>
                        <TableHead>{t('colEnvelope')}</TableHead>
                        <TableHead>{t('colCounterparty')}</TableHead>
                        <TableHead>{t('colValue')}</TableHead>
                        <TableHead>{t('taxMatrix.colHeader')}</TableHead>
                        <TableHead>{t('colReadiness')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody className="bg-card">
                      {filteredItems.map((item) => {
                        const kycBadge = kycBadgeMeta(item, (k) => t(k as never));
                        const matrix = item.taxAuditMatrix;
                        return (
                          <TableRow key={item.envelopeId} data-testid={`sign-dossier-row-${item.envelopeId}`}>
                            <TableCell className="min-w-0 py-2.5 align-top whitespace-normal [overflow-wrap:anywhere]">
                              <div className="font-medium text-foreground">{item.title}</div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-muted-foreground">
                                <Badge variant="outline">{tSign(`statuses.${item.status}`)}</Badge>
                                {item.certificateCode ? (
                                  <span className="font-mono">{item.certificateCode}</span>
                                ) : null}
                              </div>
                            </TableCell>
                            <TableCell className="min-w-0 py-2.5 align-top whitespace-normal [overflow-wrap:anywhere]">
                              <div className="text-foreground">
                                {item.counterpartyName ?? (
                                  <span className="text-muted-foreground">{t('noCounterparty')}</span>
                                )}
                              </div>
                              <div className="mt-0.5 font-mono text-muted-foreground">
                                {item.taxCode ?? t('missingTaxCode')}
                              </div>
                            </TableCell>
                            <TableCell className="min-w-0 py-2.5 align-top whitespace-normal tabular-nums [overflow-wrap:anywhere]">
                              <div className="text-foreground">
                                {item.contractValue
                                  ? `${f.number(item.contractValue)} ${item.currency}`
                                  : '-'}
                              </div>
                              {item.formulaTotal ? (
                                <div className="mt-0.5 text-muted-foreground">
                                  {t('formulaLabel', {
                                    amount: `${f.number(item.formulaTotal)} ${item.currency}`,
                                  })}
                                </div>
                              ) : null}
                            </TableCell>
                            <TableCell
                              className="min-w-0 py-2.5 align-top whitespace-normal [overflow-wrap:anywhere]"
                              data-testid={`sign-dossier-matrix-${item.envelopeId}`}
                            >
                              {matrix && matrix.applicable ? (
                                <div className="space-y-1.5">
                                  <Badge
                                    variant={taxMatrixScoreVariant(matrix.completeCount)}
                                    className="tabular-nums"
                                    data-testid={`sign-dossier-matrix-score-${item.envelopeId}`}
                                  >
                                    {t('taxMatrix.scoreBadge', {
                                      done: String(matrix.completeCount),
                                      total: String(matrix.totalCount),
                                    })}
                                  </Badge>
                                  <div className="flex flex-wrap gap-1">
                                    {TAX_PIECE_FIELDS.map(({ key, prop }) => {
                                      const piece = matrix[prop];
                                      const present = piece.status === 'present';
                                      const hintKey =
                                        piece.source === 'post_seal_sales_invoice_draft'
                                          ? 'taxMatrix.sourceHint.post_seal_sales_invoice_draft'
                                          : piece.source === 'post_seal_expense_bill_unverified'
                                            ? 'taxMatrix.sourceHint.post_seal_expense_bill_unverified'
                                            : piece.source === 'paid_installment_unverified'
                                              ? 'taxMatrix.sourceHint.paid_installment_unverified'
                                              : piece.source === 'attachment_invoice_unverified'
                                                ? 'taxMatrix.sourceHint.attachment_invoice_unverified'
                                                : piece.source === 'attachment_bank_proof_unverified'
                                                  ? 'taxMatrix.sourceHint.attachment_bank_proof_unverified'
                                                  : null;
                                      const fullLabel = t(`taxMatrix.pieces.${key}`);
                                      const statusLabel = hintKey
                                        ? t(hintKey)
                                        : present
                                          ? t('taxMatrix.statusPresent')
                                          : t('taxMatrix.statusMissing');
                                      const shortText = hintKey
                                        ? `${t(`taxMatrix.short.${key}`)} · ${t(hintKey)}`
                                        : `${present ? '✓' : '○'} ${t(`taxMatrix.short.${key}`)}`;
                                      return (
                                        <Badge
                                          key={key}
                                          variant={present ? 'success' : hintKey ? 'warning' : 'outline'}
                                          className="text-xs"
                                          data-testid={`sign-dossier-piece-${item.envelopeId}-${key}`}
                                        >
                                          <span aria-hidden="true">{shortText}</span>
                                          <span className="sr-only">
                                            {`${fullLabel}: ${statusLabel}`}
                                          </span>
                                        </Badge>
                                      );
                                    })}
                                  </div>
                                </div>
                              ) : (
                                <Badge variant="outline">{t('taxMatrix.notApplicable')}</Badge>
                              )}
                            </TableCell>
                            <TableCell className="min-w-0 py-2.5 align-top whitespace-normal [overflow-wrap:anywhere]">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={READINESS_BADGE_VARIANT[item.readinessStatus]}>
                                  {t(`readinessBadge.${item.readinessStatus}`)}
                                </Badge>
                                {kycBadge ? (
                                  <Badge variant={kycBadge.variant}>{kycBadge.label}</Badge>
                                ) : null}
                              </div>
                              {item.issues.length > 0 ? (
                                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                                  {item.issues.map((issue, iIdx) => (
                                    <li key={`${issue.code}-${iIdx}`}>{t(`issues.${issue.code}`)}</li>
                                  ))}
                                </ul>
                              ) : null}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
              )}
            </div>
          ) : null}
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {common('close')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            loading={downloading}
            disabled={!canDownload}
            onClick={() => void handleDownloadZip()}
            data-testid="sign-audit-dossier-download-btn"
          >
            {t('downloadZipButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
