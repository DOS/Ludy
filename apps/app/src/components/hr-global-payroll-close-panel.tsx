// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 40 S40-3 (#11629, docs/plan/payroll.md section 42):
// Global Mode Payroll Close Panel inside /hr/payroll (`isGlobalPack(org)`).
// Surfaces: run currency badge, Voluntary Deduction Rules drawer trigger, 1-click English payslip PDF
// download (`hr.payroll.line.payslipPdf`), step-up-MFA generic CSV bank payout export
// (`hr.payroll.bank_file.exportCsv`), Core Multi-Currency Finance GL posting proposal, and
// Ly's 3 deterministic llmCost:0 check badges (`global_missing_payout_details`,
// `global_net_variance_outlier`, `global_vn_statutory_leak_guard`) + task-framed metered brief
// (`hr.payroll.globalBrief`) with 100% AI-off deterministic fallback.
// Strictly obeys #1210 (DESIGN.md 1.1): zero "Ask Ly" / "Hỏi Ly" buttons, zero coworker chat drawers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  HrBankFileCsvExportResult,
  HrGlobalPayrollAiStatusResult,
  HrGlobalPayrollBriefResult,
  HrGlobalPayrollCheckCode,
  HrGlobalPayrollDeterministicCheck,
  PayrollSettlement,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText, LoadError, Notice } from './ui.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import {
  downloadBase64File,
  downloadTextFile,
  hrCurrencyMinorUnits,
  normalizeHrCurrency,
  useHrMoney,
} from '../lib/hr-currency.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_INPUT = 'max-md:min-h-11';
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

export interface HrGlobalClosePayLineOption {
  id: string;
  employeeName: string;
  kind: string;
  status: string;
  net?: string | null | undefined;
}

export interface HrGlobalPayrollClosePanelProps {
  id?: string | undefined;
  runId: string | null;
  month?: string | undefined;
  runStatus?: string | undefined;
  currency?: string | undefined;
  orgSlug?: string | undefined;
  isOwnerOrAdmin?: boolean | undefined;
  lines?: ReadonlyArray<HrGlobalClosePayLineOption> | undefined;
  onOpenDeductionRules?: (() => void) | undefined;
  /** Optional overrides for SSR and unit tests. */
  briefOverride?: HrGlobalPayrollBriefResult | undefined;
  aiStatusOverride?: HrGlobalPayrollAiStatusResult | undefined;
  settlementOverride?: PayrollSettlement | undefined;
  csvResultOverride?: HrBankFileCsvExportResult | undefined;
}

function checkBadgeVariant(
  check: HrGlobalPayrollDeterministicCheck,
): 'success' | 'warning' | 'destructive' {
  if (check.count === 0) return 'success';
  if (check.code === 'global_vn_statutory_leak_guard') return 'destructive';
  return check.severity === 'warn' ? 'warning' : 'success';
}

function checkStatusKey(check: HrGlobalPayrollDeterministicCheck): 'clear' | 'attention' {
  return check.count === 0 ? 'clear' : 'attention';
}

function checkOrder(code: HrGlobalPayrollCheckCode): number {
  if (code === 'global_missing_payout_details') return 0;
  if (code === 'global_net_variance_outlier') return 1;
  return 2;
}

export function HrGlobalPayrollClosePanel({
  id = 'hr-global-payroll-close',
  runId,
  month,
  runStatus,
  currency: currencyProp,
  orgSlug = '',
  isOwnerOrAdmin = false,
  lines = [],
  onOpenDeductionRules,
  briefOverride,
  aiStatusOverride,
  settlementOverride,
  csvResultOverride,
}: HrGlobalPayrollClosePanelProps) {
  const t = useTranslations('hrPayroll.globalClose');
  const financeName = useCoworkerNames().finance;
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const uid = useId();
  const activeCurrency = normalizeHrCurrency(currencyProp ?? briefOverride?.currency);
  const hrMoney = useHrMoney(activeCurrency);
  const minorUnits = hrCurrencyMinorUnits(activeCurrency);

  const calculatedLines = lines.filter((l) => l.kind === 'pay' && l.status === 'calculated');
  const [selectedLineId, setSelectedLineId] = useState<string>('');
  const resolvedLineId = calculatedLines.some((l) => l.id === selectedLineId)
    ? selectedLineId
    : (calculatedLines[0]?.id ?? '');

  const [paymentNote, setPaymentNote] = useState('');
  const [csvResult, setCsvResult] = useState<HrBankFileCsvExportResult | null>(
    csvResultOverride ?? null,
  );
  const [downloadedPdfName, setDownloadedPdfName] = useState<string | null>(null);
  const [glIdempotencyKey, setGlIdempotencyKey] = useState(() => crypto.randomUUID());

  const isApproved = runStatus !== undefined && runStatus !== 'draft';

  const aiStatusQ = useQuery({
    ...orpc.hr.payroll.globalAiStatus.queryOptions({ input: {} }),
    enabled: Boolean(runId) && isOwnerOrAdmin && aiStatusOverride === undefined,
    ...ONCE,
  });

  const settlementQ = useQuery({
    ...orpc.hr.payroll.settlement.queryOptions({ input: { runId: runId ?? '' } }),
    enabled: Boolean(runId) && isApproved && settlementOverride === undefined,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  const briefMut = useMutation({
    mutationFn: () => {
      if (!runId) throw new Error('missing runId');
      return client.hr.payroll.globalBrief({ runId, lang });
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  // Reset Ly's cached check badges whenever the run's status or line figures change so stale "clear" badges never linger.
  const runFingerprint = `${runId ?? ''}|${runStatus ?? ''}|${lines.map((l) => `${l.id}:${l.status}:${l.net ?? ''}`).join(',')}`;
  const prevFingerprintRef = useRef(runFingerprint);
  const resetBriefRef = useRef(briefMut.reset);
  resetBriefRef.current = briefMut.reset;
  useEffect(() => {
    if (prevFingerprintRef.current === runFingerprint) return;
    prevFingerprintRef.current = runFingerprint;
    resetBriefRef.current();
  }, [runFingerprint]);

  const payslipPdfMut = useMutation({
    mutationFn: (lineId: string) => client.hr.payroll.lines.payslipPdf({ lineId }),
    onMutate: () => {
      setDownloadedPdfName(null);
      return { startedOrg: getCurrentOrg() };
    },
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      downloadBase64File(res.filename, res.contentType, res.pdfBase64);
      setDownloadedPdfName(res.filename);
      toast(t('payslipPdfDownloaded', { filename: res.filename }), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const csvExportMut = useMutation({
    mutationFn: () => {
      if (!runId) throw new Error('missing runId');
      const trimmedNote = paymentNote.trim();
      return client.hr.payroll.bankFileExportCsv({
        runId,
        ...(trimmedNote !== '' ? { paymentNote: trimmedNote } : {}),
      });
    },
    onMutate: () => {
      setCsvResult(null);
      return { startedOrg: getCurrentOrg() };
    },
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      downloadTextFile(res.filename, res.contentType, res.csv);
      setCsvResult(res);
      toast(t('csvExportSuccessToast', { filename: res.filename }), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (!isStepUpRequired(err)) {
        toast(errorMessage(err), 'error');
      }
    },
  });

  const glPostMut = useMutation({
    mutationFn: () => {
      if (!runId) throw new Error('missing runId');
      return client.inbox.request({
        command: 'finance.payroll_posting.record',
        idempotencyKey: glIdempotencyKey,
        input: { runId },
      });
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setGlIdempotencyKey(crypto.randomUUID());
      toast(t('glPostSubmittedToast'), 'success');
    },
    onSettled: () => void queryClient.invalidateQueries(),
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  if (!isOwnerOrAdmin) return null;

  const aiStatus = aiStatusOverride ?? aiStatusQ.data;
  const brief = briefOverride ?? briefMut.data ?? null;
  const settlement = settlementOverride ?? settlementQ.data;
  const sortedChecks = brief
    ? [...brief.checks].sort((a, b) => checkOrder(a.code) - checkOrder(b.code))
    : [];
  const csvStepUp = isStepUpRequired(csvExportMut.error);

  return (
    <Card
      id={id}
      tabIndex={-1}
      padding="md"
      className="mb-6 block space-y-5 outline-none print:hidden"
      aria-labelledby={`${uid}-heading`}
      data-testid="hr-global-payroll-close-panel"
    >
      {/* Header & Run Currency Badge */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={`${uid}-heading`} className="text-base font-semibold text-foreground">
              {t('title')}
            </h2>
            <Badge variant="brand" data-testid="hr-global-mode-badge">
              {t('globalModeBadge')}
            </Badge>
            <Badge variant="outline" data-testid="hr-global-close-currency-badge">
              {t('currencyBadge', { currency: activeCurrency, decimals: String(minorUnits) })}
            </Badge>
            {month && (
              <Badge variant="secondary" data-testid="hr-global-close-month-badge">
                {month}
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle', { finance: financeName })}</p>
        </div>

        {isOwnerOrAdmin && onOpenDeductionRules && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={onOpenDeductionRules}
            data-testid="hr-global-close-open-rules"
          >
            {t('manageDeductionRulesBtn')}
          </Button>
        )}
      </div>

      {!runId ? (
        <Alert data-testid="hr-global-close-no-run">
          <AlertTitle>{t('noRunTitle')}</AlertTitle>
          <AlertDescription>{t('noRunHint')}</AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-4">
          {/* Action Grid: English Payslip PDF, Step-Up CSV Bank Payout Export, Multi-Currency Finance GL Posting */}
          <div className="grid gap-4 lg:grid-cols-3">
            {/* 1. English Payslip PDF Download */}
            <section
              className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3.5"
              aria-labelledby={`${uid}-pdf-heading`}
              data-testid="hr-global-close-pdf-card"
            >
              <div className="space-y-2">
                <h3 id={`${uid}-pdf-heading`} className="text-sm font-semibold text-foreground">
                  {t('pdfCardTitle')}
                </h3>
                <p className="text-xs text-muted-foreground">{t('pdfCardHint')}</p>
                {calculatedLines.length > 0 ? (
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-pdf-line`} className="text-xs text-muted-foreground">
                      {t('pdfEmployeeLabel')}
                    </Label>
                    <NativeSelect
                      id={`${uid}-pdf-line`}
                      value={resolvedLineId}
                      onChange={(e) => setSelectedLineId(e.target.value)}
                      className={`w-full ${PHONE_SELECT}`}
                      data-testid="hr-global-payslip-line-select"
                    >
                      {calculatedLines.map((line) => (
                        <NativeSelectOption key={line.id} value={line.id}>
                          {line.employeeName}
                          {line.net ? ` (${hrMoney.format(line.net, activeCurrency)})` : ''}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                ) : (
                  <p className="text-xs text-subtle-foreground" data-testid="hr-global-pdf-open-run-hint">
                    {t('pdfOpenRunHint')}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={`w-full ${PHONE_TARGET}`}
                  loading={payslipPdfMut.isPending}
                  disabled={!resolvedLineId || payslipPdfMut.isPending}
                  onClick={() => {
                    if (resolvedLineId) payslipPdfMut.mutate(resolvedLineId);
                  }}
                  data-testid="hr-global-payslip-pdf-btn"
                >
                  {t('downloadPayslipPdfBtn')}
                </Button>
                {downloadedPdfName && (
                  <Notice>{t('payslipPdfDownloaded', { filename: downloadedPdfName })}</Notice>
                )}
                {payslipPdfMut.error && <ErrorText>{errorMessage(payslipPdfMut.error)}</ErrorText>}
              </div>
            </section>

            {/* 2. Step-Up-MFA Generic CSV Bank Payout Export */}
            <section
              className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3.5"
              aria-labelledby={`${uid}-csv-heading`}
              data-testid="hr-global-close-csv-card"
            >
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <h3 id={`${uid}-csv-heading`} className="text-sm font-semibold text-foreground">
                    {t('csvCardTitle')}
                  </h3>
                  <Badge variant="outline">{t('mfaRequiredBadge')}</Badge>
                </div>
                <p className="text-xs text-muted-foreground">{t('csvCardHint')}</p>
                {isApproved ? (
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-csv-note`} className="text-xs text-muted-foreground">
                      {t('csvNoteLabel')}
                    </Label>
                    <Input
                      id={`${uid}-csv-note`}
                      value={paymentNote}
                      maxLength={140}
                      placeholder={t('csvNotePlaceholder', { month: month ?? '' })}
                      onChange={(e) => setPaymentNote(e.target.value)}
                      className={PHONE_INPUT}
                      data-testid="hr-global-csv-note-input"
                    />
                  </div>
                ) : (
                  <p className="text-xs text-subtle-foreground" data-testid="hr-global-csv-approve-first">
                    {t('approveFirstForCsvHint')}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={`w-full ${PHONE_TARGET}`}
                  loading={csvExportMut.isPending}
                  disabled={!isApproved || csvExportMut.isPending}
                  onClick={() => csvExportMut.mutate()}
                  data-testid="hr-global-csv-export-btn"
                >
                  {t('exportCsvBtn')}
                </Button>
                {csvStepUp && (
                  <div data-testid="hr-global-csv-step-up">
                    <StepUpPrompt
                      action={t('exportCsvBtn')}
                      onVerified={() => csvExportMut.mutate()}
                      onCancel={() => csvExportMut.reset()}
                    />
                  </div>
                )}
                {csvExportMut.error && !csvStepUp && (
                  <ErrorText>{errorMessage(csvExportMut.error)}</ErrorText>
                )}
                {csvResult && (
                  <div
                    className="rounded-md border border-border bg-card p-2 text-xs text-foreground"
                    data-testid="hr-global-csv-result"
                  >
                    <p className="font-medium">
                      {t('csvExportSummary', {
                        count: String(csvResult.rowCount),
                        total: hrMoney.format(csvResult.totalAmount, csvResult.currency),
                      })}
                    </p>
                    {csvResult.missingBankCount !== undefined && csvResult.missingBankCount > 0 && (
                      <p className="mt-0.5 text-warning" data-testid="hr-global-csv-missing-warning">
                        {t('csvMissingBankWarning', {
                          count: String(csvResult.missingBankCount),
                        })}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* 3. Core Multi-Currency Finance GL Posting */}
            <section
              className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3.5"
              aria-labelledby={`${uid}-gl-heading`}
              data-testid="hr-global-close-gl-card"
            >
              <div className="space-y-2">
                <h3 id={`${uid}-gl-heading`} className="text-sm font-semibold text-foreground">
                  {t('glCardTitle')}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {t('glCardHint', { currency: activeCurrency })}
                </p>
                {!isApproved && (
                  <p className="text-xs text-subtle-foreground" data-testid="hr-global-gl-approve-first">
                    {t('approveFirstForGlHint')}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                {isApproved && settlementOverride === undefined && settlementQ.isError ? (
                  <LoadError
                    error={settlementQ.error}
                    refetch={settlementQ.refetch}
                    isFetching={settlementQ.isFetching}
                  />
                ) : settlement?.posting.status === 'posted' ? (
                  <Badge variant="success" data-testid="hr-global-gl-status">
                    {t('glPostedBadge')}
                  </Badge>
                ) : settlement?.posting.status === 'pending' && settlement.posting.proposalId ? (
                  <div className="flex flex-wrap items-center gap-2" data-testid="hr-global-gl-status">
                    <Badge variant="warning">{t('glPendingBadge')}</Badge>
                    {orgSlug && (
                      <Link
                        to="/$slug/inbox/$id"
                        params={{ slug: orgSlug, id: settlement.posting.proposalId }}
                        className="inline-flex min-h-11 items-center text-xs text-link underline"
                        data-testid="hr-global-gl-proposal-link"
                      >
                        {t('openInboxProposalLink')}
                      </Link>
                    )}
                  </div>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={`w-full ${PHONE_TARGET}`}
                    loading={glPostMut.isPending}
                    disabled={
                      !isApproved ||
                      !settlement ||
                      (settlementOverride === undefined && (settlementQ.isPending || settlementQ.isError)) ||
                      glPostMut.isPending
                    }
                    onClick={() => glPostMut.mutate()}
                    data-testid="hr-global-gl-post-btn"
                  >
                    {t('postGlBtn')}
                  </Button>
                )}
                {glPostMut.error && <ErrorText>{errorMessage(glPostMut.error)}</ErrorText>}
              </div>
            </section>
          </div>

          {/* Ly 3 Deterministic Checks (llmCost: 0) + Task-Framed Metered Brief (#1210 compliant) */}
          <section
            className="space-y-3 rounded-lg border border-border bg-card p-4"
            aria-labelledby={`${uid}-ly-heading`}
            data-testid="hr-global-ly-checks-section"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 id={`${uid}-ly-heading`} className="text-sm font-semibold text-foreground">
                    {t('lySectionTitle', { finance: financeName })}
                  </h3>
                  <Badge variant="secondary" data-testid="hr-global-ly-deterministic-badge">
                    {t('lyZeroCostChecksBadge')}
                  </Badge>
                  {aiStatus?.aiStopped && (
                    <Badge variant="outline" data-testid="hr-global-ly-ai-off-badge">
                      {t('lyAiOffBadge')}
                    </Badge>
                  )}
                  {!aiStatus?.aiStopped && aiStatus?.aiBudgetSpent && (
                    <Badge variant="warning" data-testid="hr-global-ly-ai-budget-badge">
                      {t('lyAiBudgetBadge')}
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">{t('lySectionHint', { finance: financeName })}</p>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                loading={briefMut.isPending}
                disabled={briefMut.isPending}
                onClick={() => briefMut.mutate()}
                data-testid="hr-global-ly-run-check-btn"
              >
                {brief ? t('lyRefreshCheckBtn', { finance: financeName }) : t('lyRunCheckBtn', { finance: financeName })}
              </Button>
            </div>

            {briefMut.error && <ErrorText>{errorMessage(briefMut.error)}</ErrorText>}

            {brief && (
              <div className="space-y-3" data-testid="hr-global-ly-brief-result">
                {/* 3 Deterministic Check Badges */}
                <div className="grid gap-2.5 sm:grid-cols-3" data-testid="hr-global-ly-check-badges">
                  {sortedChecks.map((check) => {
                    const summaryText = lang === 'vi' ? check.summaryVi : check.summaryEn;
                    return (
                      <div
                        key={check.code}
                        className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3"
                        data-testid={`hr-global-check-${check.code}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-xs font-semibold text-foreground">
                            {t(`checks.${check.code}`)}
                          </span>
                          <Badge variant={checkBadgeVariant(check)}>
                            {check.count === 0
                              ? t(`checkStatus.${checkStatusKey(check)}`)
                              : t('checkFlagCount', { count: String(check.count) })}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">{summaryText}</p>
                        {check.aliases.length > 0 && (
                          <p className="text-xs text-subtle-foreground" data-testid={`hr-global-check-aliases-${check.code}`}>
                            {t('checkAliasesLabel', { aliases: check.aliases.join(', ') })}
                          </p>
                        )}
                        {check.code === 'global_missing_payout_details' && check.count > 0 && orgSlug && (
                          <Link
                            to="/$slug/hr/employees"
                            params={{ slug: orgSlug }}
                            className="inline-flex min-h-11 items-center text-xs font-medium text-link underline"
                            data-testid="hr-global-missing-payout-employees-link"
                          >
                            {t('fixMissingPayoutDetailsLink')}
                          </Link>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Task-Framed Brief Summary & Advisory State */}
                <div
                  className="space-y-2 rounded-md border border-border bg-muted/20 p-3 text-sm"
                  data-testid="hr-global-ly-brief-card"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={brief.ai.ok ? 'proposal' : 'secondary'}
                      data-testid="hr-global-ly-brief-mode-badge"
                    >
                      {brief.ai.ok
                        ? t('aiDraftReviewBadge')
                        : t(`aiReasons.${brief.ai.reason}`)}
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      {t('humanApprovalRequiredNote')}
                    </span>
                  </div>
                  <p className="text-sm text-foreground" data-testid="hr-global-ly-brief-summary">
                    {brief.summary}
                  </p>
                  {brief.highlights.length > 0 && (
                    <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                      {brief.highlights.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  )}
                  {brief.nextActions.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <p className="text-xs font-medium text-foreground">{t('nextActionsTitle')}</p>
                      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                        {brief.nextActions.map((act, idx) => (
                          <li key={idx}>{act}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </Card>
  );
}
