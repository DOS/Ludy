// SPDX-License-Identifier: AGPL-3.0-only
// Wave 46C (Slice 151, #12699): Monthly & Quarterly Completed Contract Register Export drawer.
// Pages through all completed envelopes for the org, lets Vietnam SME accountants select any month
// or quarter, verifies SHA-256 hashes (requiring sealed PDFs for standard envelopes), and exports
// Excel-safe UTF-8 BOM CSV + clean 1-page printable audit binder sheet in 1 click.
// Works 100% with AI off; optional Vy monthly register summary via metered sign.dossier.ai_readiness.
import { useMutation, useQuery } from '@tanstack/react-query';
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
  classifyVerifyEnvelopeResult,
  collectCompletedRegisterYears,
  describeMonthlyRegisterPeriod,
  fetchCompletedRegisterEnvelopes,
  formatMonthlyRegisterHashKind,
  formatMonthlyRegisterHashStatus,
  formatVyRegisterNote,
  formatVySeverityLabel,
  getCurrentVietnamPeriod,
  monthlyRegisterCsvFilename,
  monthlyRegisterPrintFilename,
  pad2,
  shiftVietnamPeriod,
  verifyRegisterBatch,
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
import { signApi, type SignEnvelopeSummary, type SignObligationRenewalListItem } from '../../lib/sign-api.ts';
import {
  BULK_ROSTER_PRINT_REVOKE_MS,
  downloadBulkRosterCsv,
  openBulkRosterPrintableSheet,
} from '../../lib/sign-bulk-roster.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';
import { QuarterlyPackPreviewCard } from './quarterly-pack-preview.tsx';
import {
  fetchQuarterEnvelopeMsts,
  type QuarterlyPackSignerLike,
} from '../../features/sign/quarterly-pack-index.ts';

export {
  buildMonthlyRegisterCsv,
  buildMonthlyRegisterPrintHtml,
  buildMonthlyRegisterRows,
  classifyVerifyEnvelopeResult,
  collectCompletedRegisterYears,
  describeMonthlyRegisterPeriod,
  extractEnvelopeParties,
  fetchCompletedRegisterEnvelopes,
  formatMonthlyRegisterHashKind,
  formatMonthlyRegisterHashStatus,
  formatVyRegisterNote,
  formatVySeverityLabel,
  getCurrentVietnamPeriod,
  monthlyRegisterCsvFilename,
  monthlyRegisterPrintFilename,
  sanitizeMonthlyRegisterCsvCell,
  shiftVietnamPeriod,
  verifyRegisterBatch,
  type CompletedRegisterFetchResult,
  type CompletedRegisterPage,
  type MonthlyRegisterHashInfo,
  type MonthlyRegisterHashKind,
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
  /** Optional static envelopes override (used in SSR/unit tests); when omitted, pages all completed envelopes from API. */
  readonly envelopes?: readonly SignEnvelopeSummary[] | undefined;
  readonly slug?: string | undefined;
  readonly orgName?: string | null | undefined;
  readonly orgTaxCode?: string | null | undefined;
  readonly orgTaxCodeLoading?: boolean | undefined;
  readonly orgTaxCodeUnknown?: boolean | undefined;
  readonly hasMore?: boolean | undefined;
  readonly canAskVy?: boolean | undefined;
  readonly initialHashes?: Readonly<Record<string, MonthlyRegisterHashInfo>> | undefined;
  readonly initialMsts?: Readonly<Record<string, string | null | undefined>> | undefined;
  readonly renewals?: readonly SignObligationRenewalListItem[] | undefined;
  readonly initialVyResult?: SignAuditReadinessAiResult | null | undefined;
  readonly onGetEnvelopeOverride?:
    | ((envelopeId: string) => Promise<{ signers?: readonly QuarterlyPackSignerLike[] | undefined }>)
    | undefined;
  readonly onVerifyEnvelopeOverride?: ((envelopeId: string, sourceKind: string) => Promise<MonthlyRegisterHashInfo>) | undefined;
  readonly onVySummaryOverride?: ((input: SignAuditReadinessAiInput) => Promise<SignAuditReadinessAiResult>) | undefined;
}

const VY_FINDING_SEVERITY_VARIANT = {
  info: 'secondary',
  warn: 'warning',
  critical: 'destructive',
} as const;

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
  sourceKind: string,
  override?: (envelopeId: string, sourceKind: string) => Promise<MonthlyRegisterHashInfo>,
): Promise<MonthlyRegisterHashInfo> {
  if (override) {
    return override(envelopeId, sourceKind);
  }
  const verify = await signApi.verifyEnvelope(envelopeId);
  return classifyVerifyEnvelopeResult(verify, sourceKind);
}

interface ScopedVyRegisterSummary {
  readonly slug: string;
  readonly periodKey: string;
  readonly result: SignAuditReadinessAiResult;
}

export function MonthlyContractRegisterDrawer({
  open,
  onOpenChange,
  envelopes: envelopesOverride,
  slug,
  orgName,
  orgTaxCode,
  orgTaxCodeLoading = false,
  orgTaxCodeUnknown = false,
  hasMore: hasMoreOverride,
  canAskVy = true,
  initialHashes,
  initialMsts,
  renewals: renewalsOverride,
  initialVyResult = null,
  onGetEnvelopeOverride,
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
  const verifyingRef = useRef(false);

  const normalizedSlug = slug ?? '';

  const completedQuery = useQuery({
    queryKey: ['sign', 'monthly-register', 'completed', normalizedSlug],
    queryFn: () => fetchCompletedRegisterEnvelopes((input) => signApi.listEnvelopes(input)),
    enabled: open && envelopesOverride === undefined,
    staleTime: 30_000,
    retry: false,
  });

  const renewalsSupported = typeof signApi.listRenewalEnvelopes === 'function';
  const renewalsQuery = useQuery({
    queryKey: ['sign', 'monthly-register', 'renewals', normalizedSlug],
    queryFn: () => signApi.listRenewalEnvelopes({ limit: 100 }),
    enabled: open && envelopesOverride === undefined && renewalsOverride === undefined && renewalsSupported,
    staleTime: 60_000,
    retry: false,
  });

  const renewals: readonly SignObligationRenewalListItem[] =
    renewalsOverride !== undefined ? renewalsOverride : (renewalsQuery.data?.items ?? []);
  const valuesStatus =
    renewalsOverride !== undefined || envelopesOverride !== undefined || !renewalsSupported
      ? 'ready'
      : renewalsQuery.isLoading
        ? 'loading'
        : renewalsQuery.isError
          ? 'error'
          : renewals.length >= 100
            ? 'partial'
            : 'ready';

  const envelopes: readonly SignEnvelopeSummary[] =
    envelopesOverride !== undefined ? envelopesOverride : (completedQuery.data?.items ?? []);
  const truncated =
    envelopesOverride !== undefined
      ? Boolean(hasMoreOverride)
      : Boolean(completedQuery.data?.truncated);
  const isLoadingEnvelopes = envelopesOverride === undefined && completedQuery.isLoading;
  const loadError =
    envelopesOverride === undefined && completedQuery.isError
      ? errorMessage(completedQuery.error) || t('loadError')
      : null;

  useEffect(() => {
    vyReqSeqRef.current += 1;
    verifySeqRef.current += 1;
    verifyingRef.current = false;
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

  // Full period rows (unfiltered by quick search) drive KPI totals, CSV export, and audit print sheet.
  const periodRows = useMemo(
    () => buildMonthlyRegisterRows(envelopes, period, locale, hashMap, ''),
    [envelopes, period, locale, hashMap],
  );

  // Quick-search filtered rows drive the on-screen preview table.
  const visibleRows = useMemo(
    () =>
      searchText.trim()
        ? buildMonthlyRegisterRows(envelopes, period, locale, hashMap, searchText)
        : periodRows,
    [envelopes, period, locale, hashMap, searchText, periodRows],
  );

  // Full quarter rows drive SHA-256 verification and signer roleLabel MST lookup for the Quarterly Pack.
  const quarterRows = useMemo(
    () =>
      period.mode === 'quarter'
        ? periodRows
        : buildMonthlyRegisterRows(
            envelopes,
            { ...period, mode: 'quarter' },
            locale,
            hashMap,
            '',
          ),
    [envelopes, period, locale, hashMap, periodRows],
  );

  const quarterCommercialIds = useMemo(
    () =>
      quarterRows
        .filter((r) => r.envelope.sourceKind !== 'hr_contract')
        .map((r) => r.envelopeId),
    [quarterRows],
  );
  const quarterMstLookupKey = quarterCommercialIds.join(',');
  const canLoadEnvelopeMsts =
    typeof onGetEnvelopeOverride === 'function' || typeof signApi.getEnvelope === 'function';

  const quarterMstsQuery = useQuery({
    queryKey: [
      'sign',
      'monthly-register',
      'quarter-msts',
      normalizedSlug,
      period.year,
      period.quarter,
      quarterMstLookupKey,
      orgTaxCode ?? '',
    ],
    queryFn: ({ signal }) =>
      fetchQuarterEnvelopeMsts(
        quarterCommercialIds,
        (id) =>
          onGetEnvelopeOverride
            ? onGetEnvelopeOverride(id)
            : signApi.getEnvelope(id, normalizedSlug || undefined),
        { orgTaxCode, signal },
      ),
    enabled:
      open &&
      !orgTaxCodeLoading &&
      !orgTaxCodeUnknown &&
      initialMsts === undefined &&
      (envelopesOverride === undefined || onGetEnvelopeOverride !== undefined) &&
      canLoadEnvelopeMsts &&
      quarterCommercialIds.length > 0,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const resolvedMstByEnvelopeId =
    initialMsts !== undefined ? initialMsts : quarterMstsQuery.data?.mstByEnvelopeId;
  const uncheckedMstIds =
    initialMsts !== undefined
      ? undefined
      : quarterMstsQuery.isError
        ? quarterCommercialIds
        : quarterMstsQuery.data?.failedEnvelopeIds;
  const mstLoading =
    orgTaxCodeLoading ||
    (!orgTaxCodeUnknown &&
      initialMsts === undefined &&
      (envelopesOverride === undefined || onGetEnvelopeOverride !== undefined) &&
      canLoadEnvelopeMsts &&
      quarterCommercialIds.length > 0 &&
      quarterMstsQuery.isLoading);

  const verifiedCount = useMemo(
    () => periodRows.filter((r) => r.hashStatus === 'verified' && Boolean(r.sha256)).length,
    [periodRows],
  );

  const uniquePartiesCount = useMemo(() => {
    const set = new Set<string>();
    for (const row of periodRows) {
      for (const p of row.partyList) set.add(p.toLowerCase());
    }
    return set.size;
  }, [periodRows]);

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
      : initialVyResult;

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

  const actionsDisabled = isLoadingEnvelopes || Boolean(loadError) || periodRows.length === 0 || verifyingHashes;

  const ensureHashesVerified = async (
    targetRows: readonly MonthlyRegisterRow[],
  ): Promise<Record<string, MonthlyRegisterHashInfo> | null> => {
    if (verifyingRef.current) return null;
    verifyingRef.current = true;
    const seq = ++verifySeqRef.current;
    setVerifyingHashes(true);
    try {
      const merged = await verifyRegisterBatch(
        targetRows,
        hashMap,
        (id, sourceKind) => fetchEnvelopeHashInfo(id, sourceKind, onVerifyEnvelopeOverride),
        { shouldContinue: () => seq === verifySeqRef.current },
      );
      if (merged && seq === verifySeqRef.current) {
        setHashMap(merged);
      }
      return merged;
    } finally {
      if (seq === verifySeqRef.current) {
        verifyingRef.current = false;
        setVerifyingHashes(false);
      }
    }
  };

  const handleVerifyHashesClick = async () => {
    if (actionsDisabled) return;
    const updated = await ensureHashesVerified(periodRows);
    if (!updated) return;
    const verified = periodRows.filter((r) => updated[r.envelopeId]?.status === 'verified').length;
    const unverified = periodRows.length - verified;
    toast(
      unverified > 0
        ? t('verifyHashesPartialToast', {
            verified: String(verified),
            total: String(periodRows.length),
            unverified: String(unverified),
          })
        : t('verifyHashesDoneToast', { verified: String(verified), total: String(periodRows.length) }),
      unverified > 0 ? 'error' : 'success',
    );
  };

  const handleExportCsv = async () => {
    if (actionsDisabled) return;
    const resolvedMap = await ensureHashesVerified(periodRows);
    if (!resolvedMap) return;
    const resolvedRows = buildMonthlyRegisterRows(envelopes, period, locale, resolvedMap, '');
    const unverified = resolvedRows.filter((r) => r.hashStatus !== 'verified').length;
    const csv = buildMonthlyRegisterCsv(resolvedRows, locale, { truncated });
    const filename = monthlyRegisterCsvFilename(periodRange.key, undefined, truncated);
    downloadBulkRosterCsv(filename, csv);
    if (truncated) {
      toast(t('exportCsvPartialToast', { count: String(resolvedRows.length) }), 'error');
    } else if (unverified > 0) {
      toast(
        t('exportCsvUnverifiedToast', {
          count: String(resolvedRows.length),
          unverified: String(unverified),
        }),
        'error',
      );
    } else {
      toast(t('exportCsvSuccess', { count: String(resolvedRows.length) }), 'success');
    }
  };

  const handlePrintSheet = async () => {
    if (actionsDisabled) return;
    // Open a blank tab synchronously during the click gesture so async hash verification does not lose popup activation.
    const preOpenedWin =
      typeof window !== 'undefined' && typeof window.open === 'function'
        ? window.open('', '_blank')
        : null;
    if (preOpenedWin) {
      preOpenedWin.opener = null;
    }
    try {
      const resolvedMap = await ensureHashesVerified(periodRows);
      if (!resolvedMap) {
        preOpenedWin?.close();
        return;
      }
      const resolvedRows = buildMonthlyRegisterRows(envelopes, period, locale, resolvedMap, '');
      const unverified = resolvedRows.filter((r) => r.hashStatus !== 'verified').length;
      const html = buildMonthlyRegisterPrintHtml({
        periodRange,
        rows: resolvedRows,
        orgName,
        generatedAtLabel: f.dateTime(new Date().toISOString()),
        locale,
        vySummaryText: formatVyRegisterNote(activeVyResult, locale, resolvedRows.length),
        truncated,
      });
      if (preOpenedWin && !preOpenedWin.closed) {
        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        preOpenedWin.location.href = url;
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, BULK_ROSTER_PRINT_REVOKE_MS);
        toast(
          unverified > 0
            ? t('printUnverifiedToast', { unverified: String(unverified) })
            : t('printOpenedToast'),
          unverified > 0 ? 'error' : 'success',
        );
        return;
      }
      const opened = openBulkRosterPrintableSheet(
        html,
        monthlyRegisterPrintFilename(periodRange.key, undefined, truncated),
      );
      if (opened) {
        toast(
          unverified > 0
            ? t('printUnverifiedToast', { unverified: String(unverified) })
            : t('printOpenedToast'),
          unverified > 0 ? 'error' : 'success',
        );
      } else {
        toast(
          unverified > 0
            ? t('printFallbackUnverifiedToast', { unverified: String(unverified) })
            : t('printFallbackToast'),
          unverified > 0 ? 'error' : 'success',
        );
      }
    } catch (err) {
      preOpenedWin?.close();
      toast(errorMessage(err), 'error');
    }
  };

  const handleAskVySummary = () => {
    if (vyBlockedReason || isLoadingEnvelopes || Boolean(loadError) || periodRows.length === 0) return;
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
          {loadError ? <ErrorText>{loadError}</ErrorText> : null}

          {isLoadingEnvelopes ? (
            <p className="text-sm text-muted-foreground" role="status" data-testid="sign-monthly-register-loading">
              {t('loadingStatus')}
            </p>
          ) : null}

          {truncated ? (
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
                  disabled={actionsDisabled}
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
                  disabled={actionsDisabled}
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
                  disabled={actionsDisabled}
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
                  {periodRows.length}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-3">
                <p className="text-xs text-muted-foreground">{t('kpiVerified')}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
                  {verifiedCount}/{periodRows.length}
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

          {!isLoadingEnvelopes && !loadError ? (
            <QuarterlyPackPreviewCard
              envelopes={envelopes}
              period={period}
              locale={locale}
              orgName={orgName}
              orgTaxCode={orgTaxCode}
              orgTaxCodeUnknown={orgTaxCodeUnknown}
              hashMap={hashMap}
              renewals={renewals}
              mstByEnvelopeId={resolvedMstByEnvelopeId}
              uncheckedMstIds={uncheckedMstIds}
              truncated={truncated}
              valuesStatus={valuesStatus}
              mstLoading={mstLoading}
              disabled={verifyingHashes}
              onEnsureHashesVerified={() => ensureHashesVerified(quarterRows)}
            />
          ) : null}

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
                disabled={isLoadingEnvelopes || Boolean(loadError) || periodRows.length === 0}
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
              activeVyResult.ai === 'off' || activeVyResult.ai === 'budget' ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="sign-monthly-register-vy-budget-notice"
                >
                  {t('vyAiOffNotice')}
                </p>
              ) : activeVyResult.ai === 'busy' || activeVyResult.ai === 'failed' ? (
                <div data-testid="sign-monthly-register-vy-failed-notice">
                  <ErrorText>{t('vyUnavailableToast')}</ErrorText>
                </div>
              ) : activeVyResult.readiness.items.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="sign-monthly-register-vy-none-reviewed"
                >
                  {t('vyNoneReviewedNotice', { total: String(periodRows.length) })}
                </p>
              ) : activeVyResult.ai === 'empty' ||
                (!activeVyResult.summaryText?.trim() && activeVyResult.findings.length === 0) ? (
                <div className="space-y-1" data-testid="sign-monthly-register-vy-empty-notice">
                  {activeVyResult.readiness.items.length < periodRows.length ||
                  activeVyResult.readiness.truncated ? (
                    <p className="text-xs text-muted-foreground" data-testid="sign-monthly-register-vy-coverage">
                      {t('vyCoverageNotice', {
                        reviewed: String(activeVyResult.readiness.items.length),
                        total: String(periodRows.length),
                      })}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">{t('vyNoSummaryNote')}</p>
                </div>
              ) : (
                <ProposalSurface proposed data-testid="sign-monthly-register-vy-proposal">
                  <div className="space-y-2">
                    <CoworkerAttribution coworker="gm" title={t('vyProposalTitle')} />
                    {activeVyResult.readiness.items.length < periodRows.length ||
                    activeVyResult.readiness.truncated ? (
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid="sign-monthly-register-vy-coverage"
                      >
                        {t('vyCoverageNotice', {
                          reviewed: String(activeVyResult.readiness.items.length),
                          total: String(periodRows.length),
                        })}
                      </p>
                    ) : null}
                    {activeVyResult.summaryText?.trim() ? (
                      <p className="whitespace-pre-wrap text-xs text-foreground [overflow-wrap:anywhere]">
                        {activeVyResult.summaryText}
                      </p>
                    ) : null}
                    {activeVyResult.findings.length > 0 ? (
                      <ul
                        className="space-y-1.5"
                        data-testid="sign-monthly-register-vy-findings"
                      >
                        {activeVyResult.findings.map((finding, idx) => (
                          <li
                            key={`${finding.envelopeId}-${idx}`}
                            className="rounded border border-border bg-card p-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant={VY_FINDING_SEVERITY_VARIANT[finding.severity]}>
                                {formatVySeverityLabel(finding.severity, locale)}
                              </Badge>
                              <span className="font-medium text-foreground [overflow-wrap:anywhere]">{finding.title}</span>
                            </div>
                            <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
                              {finding.recommendation}
                            </p>
                          </li>
                        ))}
                      </ul>
                    ) : null}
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
              )
            ) : null}
          </div>

          <p className="sr-only" role="status" aria-live="polite">
            {verifyingHashes ? t('verifyingStatus') : ''}
          </p>

          {!isLoadingEnvelopes && !loadError && visibleRows.length === 0 ? (
            <Alert data-testid="sign-monthly-register-empty">
              <AlertDescription>
                {periodRows.length > 0
                  ? t('emptySearch')
                  : truncated
                    ? t('emptyPeriodTruncated', { period: periodRange.label })
                    : t('emptyPeriod', { period: periodRange.label })}
              </AlertDescription>
            </Alert>
          ) : null}

          {!isLoadingEnvelopes && !loadError && visibleRows.length > 0 ? (
            <>
              <div
                className="space-y-2 sm:hidden"
                data-testid="sign-monthly-register-mobile-list"
              >
                {visibleRows.map((row) => (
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
                        SHA-256 ({formatMonthlyRegisterHashKind(row.hashKind, locale)}): {shortenHash(row.sha256)}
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
                    {visibleRows.map((row) => (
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
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant={hashBadgeVariant(row.hashStatus)}>
                                {formatMonthlyRegisterHashStatus(row.hashStatus, locale)}
                              </Badge>
                              <span className="text-xs text-muted-foreground">
                                {formatMonthlyRegisterHashKind(row.hashKind, locale)}
                              </span>
                            </div>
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
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
