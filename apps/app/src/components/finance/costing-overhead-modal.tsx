// SPDX-License-Identifier: AGPL-3.0-only
// Interactive Overhead Allocation Preview Modal (Wave 30-4, Refs #13359):
// Allocates unassigned operating overhead (VN 641/642, Global 6100-6300) across projects,
// contracts, or departments using revenue_share, direct_cost_share, or manual_pct.
// Uses decimal.js (@ludy/l10n-vn) for live tie-out verification, works 100% with AI off
// (optional metered AI note never blocks core flow), and creates unposted PKT proposals
// linked directly to the Inbox approval queue (/$slug/inbox/$id). Never auto-posts.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  COST_OBJECT_KINDS,
  COSTING_OVERHEAD_METHODS,
  isInternationalRegime,
  type CostObjectKind,
  type CostingOverheadAccountPoolOut,
  type CostingOverheadMethod,
  type CostingOverheadPreviewOut,
  type CostingOverheadProposeOut,
  type CostingProjectPnlBucketOut,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { MoneyText, TableSkeleton } from '../ui.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  OVERHEAD_MANUAL_TARGETS_MAX,
  OVERHEAD_NOTE_MAX,
  buildOverheadPreviewQueryInput,
  computeLiveManualAllocations,
  computeManualPctSummary,
  isValidOverheadMonth,
  seedManualTargetsFromBuckets,
  splitEqualPercentages,
  validateOverheadNote,
  verifyOverheadPreviewTieOut,
  type OverheadManualTargetDraft,
} from '../../lib/costing-overhead.ts';
import { formatMoney } from '../../lib/format.ts';
import { toast } from '../../lib/toast.ts';

export function OverheadPreviewTable({
  preview,
  tieOut,
  locale,
  currency,
}: {
  preview: CostingOverheadPreviewOut;
  tieOut: ReturnType<typeof verifyOverheadPreviewTieOut>;
  locale: 'vi' | 'en';
  currency: string;
}) {
  const t = useTranslations('financeCosting');
  const isManualPct = preview.method === 'manual_pct';
  return (
    <section className="space-y-2" aria-label={t('projects.overhead.previewTitle')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold text-foreground">
          {t('projects.overhead.previewTitle')}
        </h2>
        <Badge
          variant={tieOut.reconciled ? 'success' : 'destructive'}
          data-testid="overhead-tieout-badge"
        >
          {tieOut.reconciled
            ? t('projects.overhead.tieOutReconciled')
            : t('projects.overhead.tieOutMismatch', {
                diff: formatMoney(tieOut.tieOutDiff, locale, currency),
              })}
        </Badge>
      </div>

      <div className="accounting-table-region">
        <Table
          container={{
            tabIndex: 0,
            role: 'region',
            'aria-label': t('projects.overhead.previewTableLabel'),
            className: 'max-h-[300px] overflow-auto rounded-md border focus-visible:ring-2 focus-visible:ring-ring',
          }}
          data-testid="overhead-preview-table"
        >
          <TableHeader className="sticky top-0 z-10 bg-muted [&_th]:bg-muted">
            <TableRow>
              <TableHead scope="col">{t('projects.overhead.columns.object')}</TableHead>
              <TableHead scope="col" className="text-right">{t('projects.overhead.columns.basis')}</TableHead>
              <TableHead scope="col" className="text-right">{t('projects.overhead.columns.weightPct')}</TableHead>
              <TableHead scope="col" className="text-right">{t('projects.overhead.columns.allocated')}</TableHead>
              <TableHead scope="col">{t('projects.overhead.columns.accounts')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {preview.allocations.map((line) => (
              <TableRow
                key={`${line.costObjectKind}:${line.costObjectCode}`}
                data-testid={`overhead-alloc-row-${line.costObjectCode}`}
              >
                <TableCell className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <Badge variant="outline">
                      {t(`projects.kindNames.${line.costObjectKind}`)}
                    </Badge>
                    <span className="font-mono text-xs text-foreground [overflow-wrap:anywhere]">
                      {line.costObjectCode}
                    </span>
                  </div>
                </TableCell>
                <TableCell className="text-right">
                  {isManualPct ? (
                    <span className="font-mono tabular-nums" data-testid={`overhead-alloc-basis-${line.costObjectCode}`}>
                      {t('stats.marginPctValue', { pct: line.basisAmount })}
                    </span>
                  ) : (
                    <MoneyText>{formatMoney(line.basisAmount, locale, currency)}</MoneyText>
                  )}
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {t('stats.marginPctValue', { pct: line.weightPct })}
                </TableCell>
                <TableCell className="text-right font-medium">
                  <MoneyText>{formatMoney(line.totalAllocated, locale, currency)}</MoneyText>
                </TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {line.byAccount
                    .map((acc) => `${acc.accountCode}: ${formatMoney(acc.amount, locale, currency)}`)
                    .join(', ')}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter>
            <TableRow data-testid="overhead-preview-total-row">
              <TableCell className="font-semibold">{t('projects.overhead.totalRowLabel')}</TableCell>
              <TableCell className="text-right font-mono text-xs tabular-nums" data-testid="overhead-preview-total-basis">
                {isManualPct
                  ? t('stats.marginPctValue', { pct: preview.totalBasis })
                  : formatMoney(preview.totalBasis, locale, currency)}
              </TableCell>
              <TableCell className="text-right font-mono tabular-nums">100.00%</TableCell>
              <TableCell className="text-right font-semibold" data-testid="overhead-preview-total-allocated">
                <MoneyText>{formatMoney(tieOut.sumAllocations, locale, currency)}</MoneyText>
              </TableCell>
              <TableCell className="font-mono text-xs text-muted-foreground">
                {preview.postingDate}
              </TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      </div>
    </section>
  );
}

interface CachedPool {
  month: string;
  legalEntityId: string | undefined;
  slug: string | undefined;
  totalOverhead: string;
  sourceAccounts: readonly CostingOverheadAccountPoolOut[];
}

export function CostingOverheadModal({
  open,
  onOpenChange,
  slug,
  legalEntityId,
  initialMonth,
  monthOptions,
  currency,
  canPropose,
  seedBuckets,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  slug: string | undefined;
  legalEntityId: string | undefined;
  initialMonth: string;
  monthOptions: readonly string[];
  currency: string;
  canPropose: boolean;
  seedBuckets: readonly CostingProjectPnlBucketOut[];
}) {
  const t = useTranslations('financeCosting');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const nextRowKeyRef = useRef(1);
  const proposeSeqRef = useRef(0);

  const [month, setMonth] = useState(initialMonth);
  const [method, setMethod] = useState<CostingOverheadMethod>('revenue_share');
  const [manualTargets, setManualTargets] = useState<OverheadManualTargetDraft[]>(() =>
    seedManualTargetsFromBuckets(seedBuckets),
  );
  const [debouncedManualTargets, setDebouncedManualTargets] = useState<OverheadManualTargetDraft[]>(() =>
    seedManualTargetsFromBuckets(seedBuckets),
  );
  const [note, setNote] = useState('');
  const [cachedPool, setCachedPool] = useState<CachedPool | null>(null);
  const [proposedResult, setProposedResult] = useState<CostingOverheadProposeOut | null>(null);
  const [aiNoteKey, setAiNoteKey] = useState<string | null>(null);

  const prevOpenRef = useRef(false);
  const prevScopeRef = useRef<{ slug: string | undefined; legalEntityId: string | undefined }>({
    slug,
    legalEntityId,
  });

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedManualTargets(manualTargets);
    }, 250);
    return () => clearTimeout(timer);
  }, [manualTargets]);

  const manualSummary = useMemo(() => computeManualPctSummary(manualTargets), [manualTargets]);
  const debouncedManualSummary = useMemo(
    () => computeManualPctSummary(debouncedManualTargets),
    [debouncedManualTargets],
  );
  const noteCheck = validateOverheadNote(note);

  // Exclude optional `note` from previewInput so typing a note never triggers ledger re-queries or clears the table.
  const previewInput = useMemo(
    () =>
      buildOverheadPreviewQueryInput({
        month,
        method,
        legalEntityId,
        manualTargets: method === 'manual_pct' ? debouncedManualTargets : undefined,
      }),
    [month, method, legalEntityId, debouncedManualTargets],
  );
  const proposeInput = useMemo(
    () =>
      buildOverheadPreviewQueryInput({
        month,
        method,
        legalEntityId,
        note,
        manualTargets: method === 'manual_pct' ? manualTargets : undefined,
      }),
    [month, method, legalEntityId, note, manualTargets],
  );
  const previewInputKey = useMemo(() => JSON.stringify(previewInput), [previewInput]);
  const proposeScopeKey = useMemo(
    () => JSON.stringify({ slug, legalEntityId, month, method, manualTargets }),
    [slug, legalEntityId, month, method, manualTargets],
  );

  const activeContextRef = useRef({
    open,
    slug,
    legalEntityId,
    month,
    proposeScopeKey,
  });
  activeContextRef.current = {
    open,
    slug,
    legalEntityId,
    month,
    proposeScopeKey,
  };

  interface ProposeVars {
    input: typeof proposeInput;
    slug: string | undefined;
    legalEntityId: string | undefined;
    month: string;
    scopeKey: string;
    seq: number;
  }

  const proposeMutation = useMutation({
    mutationFn: (vars: ProposeVars) => orpc.financeCosting.overheadPropose.call(vars.input),
    onSuccess: async (result, vars) => {
      void queryClient.invalidateQueries({ queryKey: orpc.financeCosting.overheadPreview.key() });
      const cur = activeContextRef.current;
      if (
        !cur.open ||
        vars.seq !== proposeSeqRef.current ||
        cur.slug !== vars.slug ||
        cur.legalEntityId !== vars.legalEntityId ||
        cur.month !== vars.month ||
        cur.proposeScopeKey !== vars.scopeKey
      ) {
        return;
      }
      setProposedResult(result);
      toast(
        result.replayed
          ? t('projects.overhead.proposeReplayedTitle')
          : t('projects.overhead.proposeSuccessTitle'),
        'success',
      );
    },
    onError: (err, vars) => {
      const cur = activeContextRef.current;
      if (
        !cur.open ||
        vars.seq !== proposeSeqRef.current ||
        cur.slug !== vars.slug ||
        cur.legalEntityId !== vars.legalEntityId ||
        cur.month !== vars.month ||
        cur.proposeScopeKey !== vars.scopeKey
      ) {
        return;
      }
      toast(errorMessage(err), 'error');
    },
  });
  const resetPropose = proposeMutation.reset;

  useEffect(() => {
    const scopeChanged =
      prevScopeRef.current.slug !== slug || prevScopeRef.current.legalEntityId !== legalEntityId;
    if (scopeChanged) {
      prevScopeRef.current = { slug, legalEntityId };
      proposeSeqRef.current += 1;
      const seeded = seedManualTargetsFromBuckets(seedBuckets);
      setMonth(initialMonth);
      setMethod('revenue_share');
      setManualTargets(seeded);
      setDebouncedManualTargets(seeded);
      setNote('');
      setCachedPool(null);
      setProposedResult(null);
      setAiNoteKey(null);
      resetPropose();
    } else if (open && !prevOpenRef.current) {
      proposeSeqRef.current += 1;
      const seeded = seedManualTargetsFromBuckets(seedBuckets);
      setMonth(initialMonth);
      setMethod('revenue_share');
      setManualTargets(seeded);
      setDebouncedManualTargets(seeded);
      setNote('');
      setProposedResult(null);
      setAiNoteKey(null);
      resetPropose();
    }
    prevOpenRef.current = open;
  }, [open, slug, legalEntityId, initialMonth, seedBuckets, resetPropose]);

  const manualTargetsSettled =
    method !== 'manual_pct' ||
    JSON.stringify(manualTargets) === JSON.stringify(debouncedManualTargets);

  const canQueryServerPreview =
    open &&
    isValidOverheadMonth(month) &&
    (method !== 'manual_pct' || (debouncedManualSummary.isExact100 && !debouncedManualSummary.hasErrors));

  const previewQuery = useQuery({
    ...orpc.financeCosting.overheadPreview.queryOptions({ input: previewInput }),
    enabled: canQueryServerPreview,
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => (query.state.data?.existingProposalId ? 30_000 : false),
  });

  const preview = previewQuery.data;

  useEffect(() => {
    if (!preview || preview.month !== month) return;
    if (legalEntityId && preview.legalEntityId !== legalEntityId) return;
    setCachedPool({
      month: preview.month,
      legalEntityId,
      slug,
      totalOverhead: preview.totalOverhead,
      sourceAccounts: preview.sourceAccounts,
    });
  }, [preview, month, legalEntityId, slug]);

  const scopeMatchedPool =
    cachedPool &&
    cachedPool.month === month &&
    cachedPool.legalEntityId === legalEntityId &&
    cachedPool.slug === slug
      ? cachedPool
      : null;

  const tieOut = useMemo(() => (preview ? verifyOverheadPreviewTieOut(preview) : null), [preview]);

  const liveManualPreview = useMemo(() => {
    if (method !== 'manual_pct' || !scopeMatchedPool) return null;
    if (manualSummary.isExact100 && !manualSummary.hasErrors && preview) return null;
    return computeLiveManualAllocations(
      scopeMatchedPool.totalOverhead,
      currency,
      manualTargets,
      scopeMatchedPool.sourceAccounts,
    );
  }, [method, scopeMatchedPool, manualSummary.isExact100, manualSummary.hasErrors, preview, currency, manualTargets]);

  const aiAvailability = useAiAvailability('finance', { enabled: open });
  const aiNoteEnabled =
    open &&
    canQueryServerPreview &&
    Boolean(preview) &&
    aiNoteKey === previewInputKey &&
    (aiAvailability.status === 'ready' || aiAvailability.status === 'unknown');

  const aiNoteQuery = useQuery({
    ...orpc.financeCosting.overheadNote.queryOptions({
      input: { ...previewInput, lang: locale },
    }),
    enabled: aiNoteEnabled,
    staleTime: Infinity,
    retry: false,
  });

  const handleAddTarget = () => {
    if (manualTargets.length >= OVERHEAD_MANUAL_TARGETS_MAX) return;
    const key = `custom-${nextRowKeyRef.current}`;
    nextRowKeyRef.current += 1;
    proposeSeqRef.current += 1;
    setManualTargets((prev) => [
      ...prev,
      { key, kind: 'project', code: '', id: null, manualPct: '0.00' },
    ]);
    setProposedResult(null);
    resetPropose();
  };

  const handleRemoveTarget = (key: string) => {
    proposeSeqRef.current += 1;
    setManualTargets((prev) => prev.filter((item) => item.key !== key));
    setProposedResult(null);
    resetPropose();
  };

  const handleEqualSplit = () => {
    if (manualTargets.length === 0) return;
    proposeSeqRef.current += 1;
    const shares = splitEqualPercentages(manualTargets.length);
    setManualTargets((prev) =>
      prev.map((item, idx) => ({ ...item, manualPct: shares[idx] ?? '0.00' })),
    );
    setProposedResult(null);
    resetPropose();
  };

  const patchTarget = (key: string, patch: Partial<OverheadManualTargetDraft>) => {
    proposeSeqRef.current += 1;
    setManualTargets((prev) =>
      prev.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );
    setProposedResult(null);
    resetPropose();
  };

  const activeProposalId = proposedResult?.proposalId ?? preview?.existingProposalId ?? null;
  const blockedByExistingEntry = Boolean(preview?.existingEntryId);
  const blockedByPeriodLock = Boolean(preview?.periodLocked);
  const blockedByExistingProposal = Boolean(!proposedResult && preview?.existingProposalId);
  const isProposing = proposeMutation.isPending;

  const canSubmitProposal = Boolean(
    canPropose &&
      canQueryServerPreview &&
      manualTargetsSettled &&
      noteCheck === 'ok' &&
      preview &&
      tieOut?.reconciled &&
      !previewQuery.isFetching &&
      !blockedByPeriodLock &&
      !blockedByExistingEntry &&
      !blockedByExistingProposal &&
      !isProposing &&
      !proposedResult,
  );

  const handleSubmitProposal = () => {
    if (!canSubmitProposal) return;
    proposeSeqRef.current += 1;
    proposeMutation.mutate({
      input: proposeInput,
      slug,
      legalEntityId,
      month,
      scopeKey: proposeScopeKey,
      seq: proposeSeqRef.current,
    });
  };

  const deterministicFallbackText = preview
    ? t('projects.overhead.aiNoteDeterministicFallback', {
        month: preview.month,
        total: formatMoney(preview.totalOverhead, locale, currency),
        method: t(`projects.overhead.methods.${preview.method}`),
        count: String(preview.allocations.length),
      })
    : '';

  const aiNoteData = aiNoteKey === previewInputKey ? aiNoteQuery.data : undefined;
  const usingAiNote =
    aiAvailability.status !== 'off' &&
    aiAvailability.status !== 'budgetStop' &&
    aiNoteData?.ai === 'used' &&
    Boolean(aiNoteData.note);
  const shownNoteText = usingAiNote && aiNoteData ? aiNoteData.note : aiNoteData?.note || deterministicFallbackText;
  const sourceAccountsList = preview?.sourceAccounts ?? scopeMatchedPool?.sourceAccounts ?? [];
  const totalOverheadDisplay = preview?.totalOverhead ?? scopeMatchedPool?.totalOverhead ?? null;
  const isIntlPool = preview ? isInternationalRegime(preview.regime) : false;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="sm:max-w-3xl"
        data-testid="costing-overhead-modal"
      >
        <DialogHeader>
          <DialogTitle className="text-balance">{t('projects.overhead.title')}</DialogTitle>
          <DialogDescription>{t('projects.overhead.description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
            <label className="block min-w-0 text-xs">
              <span className="mb-1 block font-medium text-muted-foreground">
                {t('projects.overhead.monthLabel')}
              </span>
              <NativeSelect
                value={month}
                disabled={isProposing}
                aria-label={t('projects.overhead.monthLabel')}
                className="w-full min-h-11 pointer-coarse:min-h-11 [&_select]:min-h-11 [&_select]:pointer-coarse:min-h-11"
                data-testid="overhead-month-select"
                onChange={(e) => {
                  proposeSeqRef.current += 1;
                  setMonth(e.target.value);
                  setProposedResult(null);
                  setAiNoteKey(null);
                  resetPropose();
                }}
              >
                {monthOptions.map((m) => (
                  <NativeSelectOption key={m} value={m}>
                    {t('monthOption', { month: String(Number(m.slice(5))), year: m.slice(0, 4) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>

            <div className="min-w-0">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">
                {t('projects.overhead.methodLabel')}
              </span>
              <div
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label={t('projects.overhead.methodLabel')}
              >
                {COSTING_OVERHEAD_METHODS.map((m) => (
                  <Button
                    key={m}
                    type="button"
                    size="sm"
                    variant={method === m ? 'secondary' : 'outline'}
                    disabled={isProposing}
                    aria-pressed={method === m}
                    className="min-h-11 pointer-coarse:min-h-11"
                    data-testid={`overhead-method-${m}`}
                    onClick={() => {
                      proposeSeqRef.current += 1;
                      setMethod(m);
                      setProposedResult(null);
                      setAiNoteKey(null);
                      resetPropose();
                      if (m === 'manual_pct' && manualTargets.length === 0) {
                        const seeded = seedManualTargetsFromBuckets(seedBuckets);
                        setManualTargets(seeded);
                        setDebouncedManualTargets(seeded);
                      }
                    }}
                  >
                    {t(`projects.overhead.methods.${m}`)}
                  </Button>
                ))}
              </div>
            </div>
          </div>

          <label className="block min-w-0 text-xs">
            <span className="mb-1 block font-medium text-muted-foreground">
              {t('projects.overhead.noteLabel')}
            </span>
            <Input
              value={note}
              disabled={isProposing}
              maxLength={OVERHEAD_NOTE_MAX + 10}
              placeholder={t('projects.overhead.notePlaceholder')}
              aria-invalid={noteCheck !== 'ok' || undefined}
              className="min-h-11 pointer-coarse:min-h-11"
              data-testid="overhead-note-input"
              onChange={(e) => {
                setNote(e.target.value);
                setProposedResult(null);
                resetPropose();
              }}
            />
            {noteCheck !== 'ok' && (
              <span role="alert" className="mt-1 block text-xs text-destructive" data-testid="overhead-note-error">
                {t(`projects.overhead.noteErrors.${noteCheck}`)}
              </span>
            )}
          </label>

          {totalOverheadDisplay !== null && sourceAccountsList.length > 0 && (
            <div
              className="rounded-md border border-border bg-muted/25 p-3"
              data-testid="overhead-source-pool"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t('projects.overhead.sourcePoolTitle')}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('projects.overhead.sourceAccountsLabel')}:{' '}
                    <span className="font-mono">
                      {sourceAccountsList
                        .map((a) => `${a.accountCode} (${formatMoney(a.amount, locale, currency)})`)
                        .join(', ')}
                    </span>
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-muted-foreground">{t('projects.overhead.sourcePoolTotal')}</p>
                  <p className="text-sm font-semibold text-foreground" data-testid="overhead-pool-total">
                    <MoneyText>{formatMoney(totalOverheadDisplay, locale, currency)}</MoneyText>
                  </p>
                </div>
              </div>
              {isIntlPool && (
                <p className="mt-1 font-mono text-xs text-muted-foreground">
                  {t('projects.globalAccountsHint')}
                </p>
              )}
            </div>
          )}

          {method === 'manual_pct' && (
            <section
              aria-label={t('projects.overhead.manualTargetsTitle')}
              className="space-y-2.5 rounded-md border border-border p-3"
              data-testid="overhead-manual-targets"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-foreground">
                  {t('projects.overhead.manualTargetsTitle')}
                </h2>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 pointer-coarse:min-h-11"
                    disabled={isProposing || manualTargets.length === 0}
                    onClick={handleEqualSplit}
                    data-testid="overhead-manual-equal-split"
                  >
                    {t('projects.overhead.manualEqualSplit')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 pointer-coarse:min-h-11"
                    disabled={isProposing || manualTargets.length >= OVERHEAD_MANUAL_TARGETS_MAX}
                    onClick={handleAddTarget}
                    data-testid="overhead-manual-add"
                  >
                    {t('projects.overhead.manualAddTarget')}
                  </Button>
                </div>
              </div>

              {manualTargets.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="overhead-manual-empty">
                  {t('projects.overhead.manualEmptyHint')}
                </p>
              ) : (
                <div className="space-y-2">
                  {manualTargets.map((row, idx) => {
                    const rowErr = manualSummary.errors[row.key];
                    const rowLabel = `#${String(idx + 1)}`;
                    return (
                      <div key={row.key} className="space-y-1 rounded-md border border-border/70 p-2">
                        <div className="grid gap-2 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,7rem)_auto] sm:items-end">
                          <label className="block min-w-0 text-xs">
                            <span className="mb-1 block text-muted-foreground">
                              {t('projects.overhead.manualKindLabel')}
                            </span>
                            <NativeSelect
                              value={row.kind}
                              disabled={isProposing}
                              aria-label={`${t('projects.overhead.manualKindLabel')} ${rowLabel}`}
                              className="w-full min-h-11 pointer-coarse:min-h-11 [&_select]:min-h-11 [&_select]:pointer-coarse:min-h-11"
                              data-testid={`overhead-manual-kind-${row.key}`}
                              onChange={(e) =>
                                patchTarget(row.key, {
                                  kind: e.target.value as CostObjectKind,
                                  id: e.target.value === 'project' ? row.id : null,
                                })
                              }
                            >
                              {COST_OBJECT_KINDS.map((k) => (
                                <NativeSelectOption key={k} value={k}>
                                  {t(`projects.kindNames.${k}`)}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </label>

                          <label className="block min-w-0 text-xs">
                            <span className="mb-1 block text-muted-foreground">
                              {t('projects.overhead.manualCodeLabel')}
                            </span>
                            <Input
                              value={row.code}
                              disabled={isProposing}
                              aria-label={`${t('projects.overhead.manualCodeLabel')} ${rowLabel}`}
                              className="min-h-11 font-mono uppercase pointer-coarse:min-h-11"
                              data-testid={`overhead-manual-code-${row.key}`}
                              onChange={(e) =>
                                patchTarget(row.key, {
                                  code: e.target.value.toUpperCase(),
                                  id: null,
                                })
                              }
                            />
                          </label>

                          <label className="block min-w-0 text-xs">
                            <span className="mb-1 block text-muted-foreground">
                              {t('projects.overhead.manualPctLabel')}
                            </span>
                            <Input
                              inputMode="decimal"
                              value={row.manualPct}
                              disabled={isProposing}
                              aria-label={`${t('projects.overhead.manualPctLabel')} ${rowLabel}`}
                              className="min-h-11 font-mono tabular-nums pointer-coarse:min-h-11"
                              data-testid={`overhead-manual-pct-${row.key}`}
                              onChange={(e) => patchTarget(row.key, { manualPct: e.target.value })}
                            />
                          </label>

                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isProposing}
                            className="min-h-11 text-destructive hover:text-destructive pointer-coarse:min-h-11"
                            aria-label={`${t('projects.overhead.manualRemoveTarget')} ${row.code || ''}`.trim()}
                            data-testid={`overhead-manual-remove-${row.key}`}
                            onClick={() => handleRemoveTarget(row.key)}
                          >
                            {t('projects.overhead.manualRemoveTarget')}
                          </Button>
                        </div>
                        {rowErr && (
                          <p role="alert" className="text-xs text-destructive" data-testid={`overhead-manual-err-${row.key}`}>
                            {t(`projects.overhead.manualErrors.${rowErr}`)}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
                  <span data-testid="overhead-manual-sum">
                    {t('projects.overhead.manualSumLabel')}: {manualSummary.sumPct}%
                  </span>
                  <span className="text-muted-foreground" data-testid="overhead-manual-remaining">
                    {t('projects.overhead.manualRemainingLabel')}: {manualSummary.remainingPct}%
                  </span>
                </div>
                <Badge
                  variant={manualSummary.isExact100 && !manualSummary.hasErrors ? 'success' : 'destructive'}
                  data-testid="overhead-manual-sum-badge"
                >
                  {manualSummary.isExact100 && !manualSummary.hasErrors
                    ? t('projects.overhead.manualExactBadge')
                    : t('projects.overhead.manualInvalidBadge')}
                </Badge>
              </div>
            </section>
          )}

          {proposedResult && (
            <Alert
              className="border-success/50 bg-success/10"
              role="status"
              data-testid="overhead-propose-success"
            >
              <AlertTitle>
                {proposedResult.replayed
                  ? t('projects.overhead.proposeReplayedTitle')
                  : t('projects.overhead.proposeSuccessTitle')}
              </AlertTitle>
              <AlertDescription className="mt-1 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs">{t('projects.overhead.proposeSuccessDesc')}</span>
                {slug && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-11 pointer-coarse:min-h-11"
                    nativeButton={false}
                    render={<Link to="/$slug/inbox/$id" params={{ slug, id: proposedResult.proposalId }} />}
                    data-testid="overhead-open-inbox-link"
                  >
                    {t('projects.overhead.openInboxProposal')}
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}

          {preview?.periodLocked && (
            <Alert variant="destructive" role="alert" data-testid="overhead-locked-warning">
              <AlertDescription>
                {t('projects.overhead.periodLockedWarning', {
                  lockedThrough: preview.lockedThrough ?? preview.to,
                })}
              </AlertDescription>
            </Alert>
          )}

          {blockedByExistingEntry && (
            <Alert variant="destructive" role="alert" data-testid="overhead-existing-entry-warning">
              <AlertDescription>{t('projects.overhead.existingEntryWarning')}</AlertDescription>
            </Alert>
          )}

          {blockedByExistingProposal && activeProposalId && (
            <Alert className="border-warning/50 bg-warning/10" role="status" data-testid="overhead-existing-proposal-warning">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs">{t('projects.overhead.existingProposalWarning')}</span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 pointer-coarse:min-h-11"
                    disabled={previewQuery.isFetching}
                    data-testid="overhead-refresh-existing-proposal"
                    onClick={() => void previewQuery.refetch()}
                  >
                    {t('projects.overhead.refreshPreview')}
                  </Button>
                  {slug && (
                    <Link
                      to="/$slug/inbox/$id"
                      params={{ slug, id: activeProposalId }}
                      className="inline-flex min-h-11 items-center text-xs font-medium text-link underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid="overhead-open-existing-proposal"
                    >
                      {t('projects.overhead.openExistingProposal')}
                    </Link>
                  )}
                </div>
              </AlertDescription>
            </Alert>
          )}

          {canQueryServerPreview && previewQuery.isError && (
            <Alert variant="destructive" role="alert" data-testid="overhead-preview-error">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span className="[overflow-wrap:anywhere]">{errorMessage(previewQuery.error)}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 pointer-coarse:min-h-11"
                  onClick={() => void previewQuery.refetch()}
                >
                  {t('projects.overhead.refreshPreview')}
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {canQueryServerPreview && previewQuery.isPending && !preview && (
            <div data-testid="overhead-preview-skeleton">
              <TableSkeleton columns={5} rows={4} rowClassName="min-h-11 py-2" />
            </div>
          )}

          {preview && tieOut && (
            <OverheadPreviewTable
              preview={preview}
              tieOut={tieOut}
              locale={locale}
              currency={currency}
            />
          )}

          {!preview && liveManualPreview && (
            <section className="space-y-2" aria-label={t('projects.overhead.previewTitle')} data-testid="overhead-live-manual-preview">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">{t('projects.overhead.previewLiveHint')}</p>
                <Badge variant={liveManualPreview.reconciled ? 'secondary' : 'destructive'}>
                  {liveManualPreview.reconciled
                    ? t('projects.overhead.tieOutReconciled')
                    : t('projects.overhead.tieOutMismatch', {
                        diff: formatMoney(liveManualPreview.diff, locale, currency),
                      })}
                </Badge>
              </div>
              <div className="accounting-table-region">
                <Table
                  container={{
                    tabIndex: 0,
                    role: 'region',
                    'aria-label': t('projects.overhead.previewTableLabel'),
                    className: 'max-h-[260px] overflow-auto rounded-md border',
                  }}
                >
                  <TableHeader className="sticky top-0 z-10 bg-muted [&_th]:bg-muted">
                    <TableRow>
                      <TableHead scope="col">{t('projects.overhead.columns.object')}</TableHead>
                      <TableHead scope="col" className="text-right">{t('projects.overhead.columns.weightPct')}</TableHead>
                      <TableHead scope="col" className="text-right">{t('projects.overhead.columns.allocated')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {liveManualPreview.rows.map((row) => (
                      <TableRow key={row.key}>
                        <TableCell className="font-mono text-xs [overflow-wrap:anywhere]">
                          {t(`projects.kindNames.${row.kind}`)}: {row.code || '--'}
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums">
                          {t('stats.marginPctValue', { pct: row.weightPct })}
                        </TableCell>
                        <TableCell className="text-right">
                          <MoneyText>{formatMoney(row.totalAllocated, locale, currency)}</MoneyText>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                  <TableFooter>
                    <TableRow>
                      <TableCell className="font-semibold">{t('projects.overhead.totalRowLabel')}</TableCell>
                      <TableCell className="text-right font-mono tabular-nums">100.00%</TableCell>
                      <TableCell className="text-right font-semibold">
                        <MoneyText>{formatMoney(liveManualPreview.totalAllocated, locale, currency)}</MoneyText>
                      </TableCell>
                    </TableRow>
                  </TableFooter>
                </Table>
              </div>
            </section>
          )}

          {preview && (
            <section
              className="space-y-2 rounded-md border border-border bg-muted/20 p-3"
              aria-label={t('projects.overhead.aiNoteTitle')}
              data-testid="overhead-ai-note-section"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('projects.overhead.aiNoteTitle')}
                  </span>
                  <Badge
                    variant={usingAiNote ? 'proposal' : 'secondary'}
                    data-testid="overhead-ai-note-badge"
                  >
                    {usingAiNote
                      ? t('projects.overhead.aiNoteBadgeAi')
                      : t('projects.overhead.aiNoteBadgeDeterministic')}
                  </Badge>
                </div>

                {(aiAvailability.status === 'ready' || aiAvailability.status === 'unknown') && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 pointer-coarse:min-h-11"
                    disabled={aiNoteQuery.isFetching}
                    data-testid="overhead-ai-note-generate"
                    onClick={() => {
                      if (aiNoteKey === previewInputKey) {
                        void aiNoteQuery.refetch();
                      } else {
                        setAiNoteKey(previewInputKey);
                      }
                    }}
                  >
                    {aiNoteQuery.isFetching
                      ? t('projects.overhead.aiNoteLoading')
                      : t('projects.overhead.aiNoteGenerateAction')}
                  </Button>
                )}
              </div>

              <p className={cn('text-xs text-foreground [overflow-wrap:anywhere]')} data-testid="overhead-ai-note-text">
                {shownNoteText}
              </p>

              <p className="text-xs text-muted-foreground" data-testid="overhead-ai-note-disclaimer">
                {usingAiNote && aiNoteData?.disclaimer
                  ? aiNoteData.disclaimer
                  : aiAvailability.status === 'off'
                    ? t('projects.overhead.aiNoteOffHint')
                    : aiAvailability.status === 'budgetStop'
                      ? t('projects.overhead.aiNoteBudgetFallback')
                      : t('projects.overhead.aiNoteTaintedDisclaimer')}
              </p>
            </section>
          )}

          {proposeMutation.isError && (
            <Alert variant="destructive" role="alert" data-testid="overhead-propose-error">
              <AlertDescription className="[overflow-wrap:anywhere]">
                {errorMessage(proposeMutation.error)}
              </AlertDescription>
            </Alert>
          )}

          {!canPropose && (
            <p className="text-xs text-muted-foreground" data-testid="overhead-viewer-hint">
              {t('projects.overhead.viewerReadOnlyHint')}
            </p>
          )}
        </div>

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <p className="text-xs text-muted-foreground">{t('projects.overhead.proposeNote')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 pointer-coarse:min-h-11"
              onClick={() => onOpenChange(false)}
            >
              {common('close')}
            </Button>
            {canPropose && (
              <Button
                type="button"
                className="min-h-11 pointer-coarse:min-h-11"
                disabled={!canSubmitProposal}
                data-testid="overhead-propose-submit"
                onClick={handleSubmitProposal}
              >
                {t('projects.overhead.proposeAction')}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
