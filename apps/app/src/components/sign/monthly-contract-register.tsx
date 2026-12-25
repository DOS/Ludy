// SPDX-License-Identifier: AGPL-3.0-only
// Wave 46C (Slice 151, #12699): Monthly & Quarterly Completed Contract Register Export drawer.
// Lets Vietnam SME accountants select any month or quarter over completed envelopes and export
// Excel-safe UTF-8 BOM CSV + clean 1-page printable audit binder sheet with verified SHA-256 hashes.
// Works 100% with AI off; optional Vy monthly register summary via metered sign.dossier.ai_readiness.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignAuditReadinessAiInput, SignAuditReadinessAiResult } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import {
  buildMonthlyRegisterCsv,
  buildMonthlyRegisterPrintHtml,
  buildMonthlyRegisterRows,
  collectCompletedRegisterYears,
  describeMonthlyRegisterPeriod,
  formatMonthlyRegisterHashStatus,
  getCurrentVietnamPeriod,
  monthlyRegisterCsvFilename,
  monthlyRegisterPrintFilename,
  pad2,
  shiftVietnamPeriod,
  type MonthlyRegisterHashInfo,
  type MonthlyRegisterHashStatus,
  type MonthlyRegisterLocale,
  type MonthlyRegisterPeriod,
  type MonthlyRegisterPeriodMode,
  type MonthlyRegisterRow,
} from '../../features/sign/monthly-contract-register.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import { signApi, type SignEnvelopeSummary } from '../../lib/sign-api.ts';
import {
  downloadBulkRosterCsv,
  openBulkRosterPrintableSheet,
} from '../../lib/sign-bulk-roster.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';

export {
  buildMonthlyRegisterCsv,
  buildMonthlyRegisterPrintHtml,
  buildMonthlyRegisterRows,
  collectCompletedRegisterYears,
  describeMonthlyRegisterPeriod,
  extractEnvelopeParties,
  formatMonthlyRegisterHashStatus,
  getCurrentVietnamPeriod,
  monthlyRegisterCsvFilename,
  monthlyRegisterPrintFilename,
  sanitizeMonthlyRegisterCsvCell,
  shiftVietnamPeriod,
  type MonthlyRegisterHashInfo,
  type MonthlyRegisterHashStatus,
  type MonthlyRegisterLocale,
  type MonthlyRegisterPeriod,
  type MonthlyRegisterPeriodMode,
  type MonthlyRegisterPeriodRange,
  type MonthlyRegisterRow,
} from '../../features/sign/monthly-contract-register.ts';

export interface MonthlyContractRegisterDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly envelopes: readonly SignEnvelopeSummary[];
  readonly slug?: string | undefined;
  readonly orgName?: string | null | undefined;
  readonly hasMore?: boolean | undefined;
  readonly canAskVy?: boolean | undefined;
  readonly initialHashes?: Readonly<Record<string, MonthlyRegisterHashInfo>> | undefined;
  readonly onVerifyEnvelopeOverride?: ((envelopeId: string) => Promise<MonthlyRegisterHashInfo>) | undefined;
  readonly onVySummaryOverride?: ((input: SignAuditReadinessAiInput) => Promise<SignAuditReadinessAiResult>) | undefined;
}

const MAX_VERIFY_BATCH = 50;
const VERIFY_CONCURRENCY = 4;

function hashBadgeVariant(
  status: MonthlyRegisterHashStatus,
): 'success' | 'warning' | 'destructive' | 'outline' {
  if (status === 'verified') return 'success';
  if (status === 'unverified') return 'warning';
  if (status === 'error') return 'destructive';
  return 'outline';
}

function shortenHash(sha256: string | null): string {
  if (!sha256) return '-';
  if (sha256.length <= 20) return sha256;
  return `${sha256.slice(0, 12)}...${sha256.slice(-8)}`;
}

async function fetchEnvelopeHashInfo(
  envelopeId: string,
  override?: (envelopeId: string) => Promise<MonthlyRegisterHashInfo>,
): Promise<MonthlyRegisterHashInfo> {
  if (override) {
    return override(envelopeId);
  }
  const verify = await signApi.verifyEnvelope(envelopeId);
  const sealed = verify.files.sealedSha256?.trim() || null;
  const source = verify.files.sourceSha256?.trim() || null;
  const sha256 = sealed ?? source;
  const hashKind: 'sealed' | 'source' | 'none' = sealed ? 'sealed' : source ? 'source' : 'none';
  return {
    sha256,
    hashKind,
    verified: Boolean(verify.valid && sha256),
    status: verify.valid && sha256 ? 'verified' : 'unverified',
  };
}

interface ScopedVyRegisterSummary {
  readonly slug: string;
  readonly periodKey: string;
  readonly result: SignAuditReadinessAiResult;
}

export function MonthlyContractRegisterDrawer({
  open,
  onOpenChange,
  envelopes,
  slug,
  orgName,
  hasMore = false,
  canAskVy = true,
  initialHashes,
  onVerifyEnvelopeOverride,
  onVySummaryOverride,
}: MonthlyContractRegisterDrawerProps) {
  const t = useTranslations('sign.monthlyRegister');
  const common = useTranslations('common');
  const f = useFormat();
  const rawLocale = useLocale();
  const locale: MonthlyRegisterLocale = rawLocale === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const [period, setPeriod] = useState<MonthlyRegisterPeriod>(() => getCurrentVietnamPeriod('month'));
  const [searchText, setSearchText] = useState('');
  const [hashMap, setHashMap] = useState<Record<string, MonthlyRegisterHashInfo>>(() =>
    initialHashes ? { ...initialHashes } : {},
  );
  const [verifyingHashes, setVerifyingHashes] = useState(false);
  const [vyState, setVyState] = useState<ScopedVyRegisterSummary | null>(null);
  const vyReqSeqRef = useRef(0);
  const verifySeqRef = useRef(0);

  const normalizedSlug = slug ?? '';

  useEffect(() => {
    vyReqSeqRef.current += 1;
    verifySeqRef.current += 1;
    setVerifyingHashes(false);
    setVyState(null);
    setHashMap(initialHashes ? { ...initialHashes } : {});
    setSearchText('');
  }, [normalizedSlug, initialHashes]);

  const availableYears = useMemo(() => {
    const years = new Set(collectCompletedRegisterYears(envelopes));
    years.add(period.year);
    return [...years].sort((a, b) => b - a);
  }, [envelopes, period.year]);
  const periodRange = useMemo(() => describeMonthlyRegisterPeriod(period, locale), [period, locale]);
  const rows = useMemo(
    () => buildMonthlyRegisterRows(envelopes, period, locale, hashMap, searchText),
    [envelopes, period, locale, hashMap, searchText],
  );

  const verifiedCount = useMemo(
    () => rows.filter((r) => r.hashStatus === 'verified' && Boolean(r.sha256)).length,
    [rows],
  );

  const uniquePartiesCount = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) {
      for (const p of row.partyList) set.add(p.toLowerCase());
    }
    return set.size;
  }, [rows]);

  const aiAvailability = useAiAvailability('sign', { enabled: open && canAskVy });
  const aiUnavailable = aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop';
  const vyBlockedReason = !canAskVy
    ? t('vyViewerBlockedReason')
    : aiUnavailable
      ? t('vyAiOffNotice')
      : null;

  const activeVyResult =
    vyState && vyState.slug === normalizedSlug && vyState.periodKey === periodRange.key
      ? vyState.result
      : null;

  const vyMutation = useMutation({
    mutationFn: async (vars: {
      input: SignAuditReadinessAiInput;
      slug: string;
      periodKey: string;
      reqId: number;
    }) => {
      const result = onVySummaryOverride
        ? await onVySummaryOverride(vars.input)
        : await signApi.analyzeDossierReadiness(vars.input);
      return { result, slug: vars.slug, periodKey: vars.periodKey, reqId: vars.reqId };
    },
    onSuccess: ({ result, slug: resSlug, periodKey, reqId }) => {
      if (reqId !== vyReqSeqRef.current) return;
      setVyState({ slug: resSlug, periodKey, result });
    },
    onError: (err, vars) => {
      if (vars.reqId !== vyReqSeqRef.current) return;
      toast(errorMessage(err) || t('vyUnavailableToast'), 'error');
    },
  });

  const ensureHashesVerified = async (
    targetRows: readonly MonthlyRegisterRow[],
  ): Promise<Record<string, MonthlyRegisterHashInfo> | null> => {
    const missingIds = targetRows
      .filter((r) => {
        const entry = hashMap[r.envelopeId];
        return !entry || entry.status === 'pending' || entry.status === 'error';
      })
      .map((r) => r.envelopeId)
      .slice(0, MAX_VERIFY_BATCH);

    if (missingIds.length === 0) {
      return hashMap;
    }

    const seq = ++verifySeqRef.current;
    setVerifyingHashes(true);
    const merged: Record<string, MonthlyRegisterHashInfo> = { ...hashMap };
    try {
      for (let i = 0; i < missingIds.length; i += VERIFY_CONCURRENCY) {
        if (seq !== verifySeqRef.current) return null;
        const chunk = missingIds.slice(i, i + VERIFY_CONCURRENCY);
        const results = await Promise.all(
          chunk.map(async (id) => {
            try {
              const info = await fetchEnvelopeHashInfo(id, onVerifyEnvelopeOverride);
              return [id, info] as const;
            } catch {
              const fallback: MonthlyRegisterHashInfo = {
                sha256: null,
                hashKind: 'none',
                verified: false,
                status: 'error',
              };
              return [id, fallback] as const;
            }
          }),
        );
        for (const [id, info] of results) {
          merged[id] = info;
        }
      }
      if (seq !== verifySeqRef.current) return null;
      setHashMap(merged);
      return merged;
    } finally {
      if (seq === verifySeqRef.current) {
        setVerifyingHashes(false);
      }
    }
  };

  const handleVerifyHashesClick = async () => {
    if (rows.length === 0 || verifyingHashes) return;
    const updated = await ensureHashesVerified(rows);
    if (!updated) return;
    const count = rows.filter((r) => updated[r.envelopeId]?.status === 'verified').length;
    toast(t('verifyHashesDoneToast', { verified: String(count), total: String(rows.length) }), 'success');
  };

  const handleExportCsv = async () => {
    if (rows.length === 0 || verifyingHashes) return;
    const resolvedMap = await ensureHashesVerified(rows);
    if (!resolvedMap) return;
    const resolvedRows = buildMonthlyRegisterRows(envelopes, period, locale, resolvedMap, searchText);
    const csv = buildMonthlyRegisterCsv(resolvedRows, locale);
    const filename = monthlyRegisterCsvFilename(periodRange.key);
    downloadBulkRosterCsv(filename, csv);
    toast(t('exportCsvSuccess', { count: String(resolvedRows.length) }), 'success');
  };

  const handlePrintSheet = async () => {
    if (rows.length === 0 || verifyingHashes) return;
    const resolvedMap = await ensureHashesVerified(rows);
    if (!resolvedMap) return;
    const resolvedRows = buildMonthlyRegisterRows(envelopes, period, locale, resolvedMap, searchText);
    const html = buildMonthlyRegisterPrintHtml({
      periodRange,
      rows: resolvedRows,
      orgName,
      generatedAtLabel: f.dateTime(new Date().toISOString()),
      locale,
      vySummaryText: activeVyResult?.summaryText ?? null,
    });
    const opened = openBulkRosterPrintableSheet(html, monthlyRegisterPrintFilename(periodRange.key));
    toast(opened ? t('printOpenedToast') : t('printFallbackToast'), 'success');
  };

  const handleAskVySummary = () => {
    if (vyBlockedReason || rows.length === 0) return;
    const reqId = ++vyReqSeqRef.current;
    vyMutation.mutate({
      slug: normalizedSlug,
      periodKey: periodRange.key,
      reqId,
      input: {
        dateFrom: periodRange.dateFrom,
        dateTo: periodRange.dateTo,
        status: 'completed',
        language: locale,
      },
    });
  };

  const applyPreset = (mode: MonthlyRegisterPeriodMode, offset: number) => {
    setPeriod(shiftVietnamPeriod(getCurrentVietnamPeriod(mode), offset));
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={common('close')}
        className="w-full overflow-y-auto sm:max-w-3xl"
        data-testid="sign-monthly-register-drawer"
      >
        <SheetHeader>
          <SheetTitle>{t('drawerTitle')}</SheetTitle>
          <SheetDescription>{t('drawerDescription')}</SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          {hasMore ? (
            <Alert data-testid="sign-monthly-register-truncated-note">
              <AlertDescription>{t('truncatedNote')}</AlertDescription>
            </Alert>
          ) : null}

          <div className="space-y-3 rounded-lg border border-border bg-card p-3">
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label={t('presetsAria')}
              data-testid="sign-monthly-register-presets"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                onClick={() => applyPreset('month', 0)}
                data-testid="sign-monthly-register-preset-this-month"
              >
                {t('presetThisMonth')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                onClick={() => applyPreset('month', -1)}
                data-testid="sign-monthly-register-preset-last-month"
              >
                {t('presetLastMonth')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                onClick={() => applyPreset('quarter', 0)}
                data-testid="sign-monthly-register-preset-this-quarter"
              >
                {t('presetThisQuarter')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                onClick={() => applyPreset('quarter', -1)}
                data-testid="sign-monthly-register-preset-last-quarter"
              >
                {t('presetLastQuarter')}
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-mode`}>{t('modeLabel')}</Label>
                <NativeSelect
                  id={`${idPrefix}-mode`}
                  value={period.mode}
                  onChange={(event) => {
                    const nextMode = event.target.value as MonthlyRegisterPeriodMode;
                    setPeriod((prev) => ({ ...prev, mode: nextMode }));
                  }}
                  className="min-h-11 w-full"
                  data-testid="sign-monthly-register-mode-select"
                >
                  <NativeSelectOption value="month">{t('modeMonth')}</NativeSelectOption>
                  <NativeSelectOption value="quarter">{t('modeQuarter')}</NativeSelectOption>
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-year`}>{t('yearLabel')}</Label>
                <NativeSelect
                  id={`${idPrefix}-year`}
                  value={String(period.year)}
                  onChange={(event) => {
                    const nextYear = Number.parseInt(event.target.value, 10);
                    if (Number.isFinite(nextYear)) {
                      setPeriod((prev) => ({ ...prev, year: nextYear }));
                    }
                  }}
                  className="min-h-11 w-full"
                  data-testid="sign-monthly-register-year-select"
                >
                  {availableYears.map((yr) => (
                    <NativeSelectOption key={yr} value={String(yr)}>
                      {String(yr)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              {period.mode === 'month' ? (
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-month`}>{t('monthLabel')}</Label>
                  <NativeSelect
                    id={`${idPrefix}-month`}
                    value={String(period.month)}
                    onChange={(event) => {
                      const nextMonth = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(nextMonth) && nextMonth >= 1 && nextMonth <= 12) {
                        const nextQ = (Math.floor((nextMonth - 1) / 3) + 1) as 1 | 2 | 3 | 4;
                        setPeriod((prev) => ({ ...prev, month: nextMonth, quarter: nextQ }));
                      }
                    }}
                    className="min-h-11 w-full"
                    data-testid="sign-monthly-register-month-select"
                  >
                    {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                      <NativeSelectOption key={m} value={String(m)}>
                        {t('monthOption', { month: pad2(m) })}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              ) : (
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-quarter`}>{t('quarterLabel')}</Label>
                  <NativeSelect
                    id={`${idPrefix}-quarter`}
                    value={String(period.quarter)}
                    onChange={(event) => {
                      const nextQ = Number.parseInt(event.target.value, 10) as 1 | 2 | 3 | 4;
                      if (nextQ >= 1 && nextQ <= 4) {
                        setPeriod((prev) => ({ ...prev, quarter: nextQ, month: (nextQ - 1) * 3 + 1 }));
                      }
                    }}
                    className="min-h-11 w-full"
                    data-testid="sign-monthly-register-quarter-select"
                  >
                    {([1, 2, 3, 4] as const).map((q) => (
                      <NativeSelectOption key={q} value={String(q)}>
                        {t('quarterOption', { quarter: String(q) })}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
              <div className="w-full sm:w-64">
                <Input
                  type="search"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                  placeholder={t('searchPlaceholder')}
                  aria-label={t('searchPlaceholder')}
                  className="min-h-11 w-full"
                  data-testid="sign-monthly-register-search-input"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  disabled={rows.length === 0 || verifyingHashes}
                  loading={verifyingHashes}
                  onClick={() => {
                    void handleVerifyHashesClick();
                  }}
                  data-testid="sign-monthly-register-verify-btn"
                >
                  {t('verifyHashesButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11"
                  disabled={rows.length === 0 || verifyingHashes}
                  onClick={() => {
                    void handleExportCsv();
                  }}
                  data-testid="sign-monthly-register-export-csv-btn"
                >
                  {t('exportCsvButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  disabled={rows.length === 0 || verifyingHashes}
                  onClick={() => {
                    void handlePrintSheet();
                  }}
                  data-testid="sign-monthly-register-print-btn"
                >
                  {t('printButton')}
                </Button>
              </div>
            </div>
          </div>

          <div
            className="grid grid-cols-1 gap-2 sm:grid-cols-3"
            data-testid="sign-monthly-register-kpis"
          >
            <Card>
              <CardContent className="p-3">
                <p className="text-xs text-muted-foreground">{t('kpiCompleted')}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
                  {rows.length}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-3">
                <p className="text-xs text-muted-foreground">{t('kpiVerified')}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
                  {verifiedCount}/{rows.length}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-3">
                <p className="text-xs text-muted-foreground">{t('kpiParties')}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
                  {uniquePartiesCount}
                </p>
              </CardContent>
            </Card>
          </div>

          <div
            className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3"
            data-testid="sign-monthly-register-vy-box"
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">{t('vyHeading')}</p>
                <p className="text-xs text-muted-foreground">{t('vyHint')}</p>
              </div>
              <AiActionButton
                aiModule="sign"
                blockedReason={vyBlockedReason}
                variant="outline"
                className="min-h-11 shrink-0"
                loading={vyMutation.isPending}
                disabled={rows.length === 0}
                onClick={handleAskVySummary}
                data-testid="sign-monthly-register-vy-btn"
              >
                {t('vySummaryButton')}
              </AiActionButton>
            </div>

            {vyBlockedReason ? (
              <p
                className="text-xs text-muted-foreground"
                data-testid="sign-monthly-register-ai-off-notice"
              >
                {vyBlockedReason}
              </p>
            ) : null}

            {activeVyResult ? (
              <ProposalSurface proposed data-testid="sign-monthly-register-vy-proposal">
                <div className="space-y-2">
                  <CoworkerAttribution coworker="gm" title={t('vyProposalTitle')} />
                  {activeVyResult.summaryText ? (
                    <p className="whitespace-pre-wrap text-xs text-foreground [overflow-wrap:anywhere]">
                      {activeVyResult.summaryText}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t('vyNoSummaryNote')}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11"
                      onClick={() => {
                        vyReqSeqRef.current += 1;
                        setVyState(null);
                      }}
                      data-testid="sign-monthly-register-vy-dismiss-btn"
                    >
                      {t('vyDismissButton')}
                    </Button>
                  </div>
                </div>
              </ProposalSurface>
            ) : null}
          </div>

          <p className="sr-only" role="status" aria-live="polite">
            {verifyingHashes ? t('verifyingStatus') : ''}
          </p>

          {rows.length === 0 ? (
            <Alert data-testid="sign-monthly-register-empty">
              <AlertDescription>
                {t('emptyPeriod', { period: periodRange.label })}
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <div
                className="space-y-2 sm:hidden"
                data-testid="sign-monthly-register-mobile-list"
              >
                {rows.map((row) => (
                  <div
                    key={row.envelopeId}
                    className="space-y-2 rounded-lg border border-border bg-card p-3"
                    data-testid={`sign-monthly-register-card-${row.envelopeId}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                          {row.title}
                        </p>
                        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {row.parties || '-'}
                        </p>
                      </div>
                      <Badge variant={hashBadgeVariant(row.hashStatus)}>
                        {formatMonthlyRegisterHashStatus(row.hashStatus, locale)}
                      </Badge>
                    </div>
                    <div className="space-y-1 text-xs text-muted-foreground">
                      <p className="tabular-nums">
                        {t('completedLabel', {
                          date: row.completedAt ? f.dateTime(row.completedAt) : '-',
                        })}
                      </p>
                      <p className="font-mono break-all">
                        SHA-256: {shortenHash(row.sha256)}
                      </p>
                    </div>
                    {slug ? (
                      <Link
                        to="/$slug/sign/envelopes/$id"
                        params={{ slug, id: row.envelopeId }}
                        onClick={() => onOpenChange(false)}
                        className={cn(
                          buttonVariants({ variant: 'outline', size: 'sm' }),
                          'min-h-11 w-full',
                        )}
                      >
                        {t('viewEnvelopeButton')}
                      </Link>
                    ) : null}
                  </div>
                ))}
              </div>

              <div
                className="hidden overflow-x-auto rounded-lg border border-border sm:block"
                data-testid="sign-monthly-register-table"
              >
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('colTitle')}</TableHead>
                      <TableHead>{t('colParties')}</TableHead>
                      <TableHead>{t('colCompleted')}</TableHead>
                      <TableHead>{t('colHash')}</TableHead>
                      <TableHead className="text-right">{t('colActions')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((row) => (
                      <TableRow key={row.envelopeId}>
                        <TableCell className="font-medium">
                          <div>{row.title}</div>
                          {row.certificateCode ? (
                            <div className="font-mono text-xs text-muted-foreground">
                              {row.certificateCode}
                            </div>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {row.parties || '-'}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                          {row.completedAt ? f.dateTime(row.completedAt) : '-'}
                        </TableCell>
                        <TableCell>
                          <div className="space-y-1">
                            <Badge variant={hashBadgeVariant(row.hashStatus)}>
                              {formatMonthlyRegisterHashStatus(row.hashStatus, locale)}
                            </Badge>
                            <div className="font-mono text-xs text-muted-foreground">
                              {shortenHash(row.sha256)}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          {slug ? (
                            <Link
                              to="/$slug/sign/envelopes/$id"
                              params={{ slug, id: row.envelopeId }}
                              onClick={() => onOpenChange(false)}
                              className={cn(
                                buttonVariants({ variant: 'ghost', size: 'sm' }),
                                'min-h-11',
                              )}
                            >
                              {t('viewEnvelopeButton')}
                            </Link>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
