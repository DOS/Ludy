// SPDX-License-Identifier: AGPL-3.0-only
// Circular 45/2013/TT-BTC Capitalization Guard Panel + 1-Click Reclassification Proposal Flow (Issue #10817).
// Surfaces direct-expensed >= 30M fixed asset candidates (TK 211/213) and 10M-30M prepaid/CCDC candidates (TK 242)
// returned by finance.fixed_asset.capitalization_guard, with offline bitemporal legal citation inspection via
// @ludy/l10n-vn, autonomous Ly classification badges (100% deterministic fallback when AI is off; zero "Hỏi Ly"
// chat UI per DESIGN.md 1.1 / #1210), fail-closed RBAC, and human-approved journal voucher proposal handoff.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  JOURNAL_VOUCHER_COMMAND,
  vietnamToday,
  type CapitalizationAiVerdict,
  type CapitalizationGuardCandidate,
  type CapitalizationGuardReport,
  type CapitalizationLegalRefId,
  type CapitalizationReclassificationProposal,
  type CapitalizationSeverity,
} from '@ludy/kernel-contract';
import {
  money,
  resolveLegalCitation,
  sum,
  type LegalCitationStatus,
  type ResolvedLegalCitation,
} from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../entity-switcher.tsx';
import { CoworkerAttribution } from '../proposal-surface.tsx';
import { CardSkeleton, ErrorText, LoadError, MoneyText, PeekSheet } from '../ui.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import type { FixedAssetKind } from '../../lib/fixed-assets.ts';
import { formatDate, formatMoney } from '../../lib/format.ts';
import { canEnterVoucher } from '../../lib/vouchers.ts';

export const CAPITALIZATION_GUARD_ANCHOR_ID = 'capitalization-guard';

export type CapitalizationSeverityFilter = 'all' | CapitalizationSeverity;

export interface CapitalizationAssetPrefill {
  readonly kind: FixedAssetKind;
  readonly name: string;
  readonly cost: string;
  readonly assetAccount: string;
  readonly accumulatedAccount: string;
  readonly expenseAccount: string;
  readonly startMonth: string;
  readonly months: string;
  readonly candidateKey: string;
  readonly reclassificationDate: string;
  readonly proposalId?: string | undefined;
}

/** Fail-closed RBAC check: never authorize while org role is still loading or unknown. */
export function isAuthorizedForReclassification(
  role: string | null | undefined,
  orgLoaded: boolean,
): boolean {
  if (!orgLoaded) return false;
  return canEnterVoucher(role);
}

/** Deterministic fingerprint of a guard report so opt-in AI enrichment never runs redundantly. */
export function computeCandidateFingerprint(
  report: Pick<CapitalizationGuardReport, 'legalEntityId' | 'fromDate' | 'toDate' | 'candidates'>,
): string {
  const keys = report.candidates.map((c) => `${c.candidateKey}:${c.netAmount}`).join('|');
  return `${report.legalEntityId}:${report.fromDate}:${report.toDate}:${keys}`;
}

/** Verifies an AI-enriched report matches the active base scan's entity, date span, and exact candidate keys. */
export function reportMatchesScope(
  a: Pick<CapitalizationGuardReport, 'legalEntityId' | 'fromDate' | 'toDate' | 'candidates'>,
  b: Pick<CapitalizationGuardReport, 'legalEntityId' | 'fromDate' | 'toDate' | 'candidates'>,
): boolean {
  if (a.legalEntityId !== b.legalEntityId || a.fromDate !== b.fromDate || a.toDate !== b.toDate) {
    return false;
  }
  if (a.candidates.length !== b.candidates.length) return false;
  return a.candidates.every((c, index) => c.candidateKey === b.candidates[index]?.candidateKey);
}

/** Pure decimal.js check verifying a reclassification voucher draft is balanced (debit === credit > 0) and requires human approval. */
export function isBalancedReclassificationDraft(
  proposal: CapitalizationReclassificationProposal,
): boolean {
  if (proposal.command !== JOURNAL_VOUCHER_COMMAND) return false;
  if (proposal.requiresHumanApproval !== true) return false;
  const lines = proposal.input.lines;
  if (lines.length < 2) return false;

  try {
    const expectedAmount = money(proposal.amount);
    if (!expectedAmount.greaterThan(0)) return false;

    for (const line of lines) {
      const debit = money(line.debit);
      const credit = money(line.credit);
      if (debit.lessThan(0) || credit.lessThan(0)) return false;
      const hasDebit = debit.greaterThan(0);
      const hasCredit = credit.greaterThan(0);
      if (hasDebit === hasCredit) return false;
    }

    const totalDebit = sum(lines.map((l) => l.debit));
    const totalCredit = sum(lines.map((l) => l.credit));
    return totalDebit.equals(totalCredit) && totalDebit.equals(expectedAmount);
  } catch {
    return false;
  }
}

/** Computes actual Debit and Credit line totals via decimal.js so any discrepancy is surfaced faithfully in preview tables. */
export function computeProposalTotals(
  proposal: CapitalizationReclassificationProposal,
): { totalDebit: string; totalCredit: string } {
  try {
    const totalDebit = sum(proposal.input.lines.map((l) => l.debit)).toFixed();
    const totalCredit = sum(proposal.input.lines.map((l) => l.credit)).toFixed();
    return { totalDebit, totalCredit };
  } catch {
    return { totalDebit: proposal.amount, totalCredit: proposal.amount };
  }
}

/** Compact display reference for the underlying source document or journal line. */
export function formatCandidateDocumentRef(
  candidate: Pick<CapitalizationGuardCandidate, 'invoiceSeries' | 'invoiceNumber' | 'entryId' | 'lineNo'>,
): string {
  const num = candidate.invoiceNumber?.trim() ?? '';
  if (num !== '') {
    const series = candidate.invoiceSeries?.trim() ?? '';
    return series !== '' ? `${series}-${num}` : num;
  }
  return `${candidate.entryId.slice(0, 8)}#L${candidate.lineNo}`;
}

/** Safely resolves a bitemporal Vietnamese tax-law citation as of the candidate's posting date. */
export function resolveCandidateLegalCitation(
  legalRefId: CapitalizationLegalRefId,
  entryDate: string,
): ResolvedLegalCitation | null {
  try {
    return resolveLegalCitation(legalRefId, entryDate);
  } catch {
    try {
      return resolveLegalCitation(legalRefId, vietnamToday());
    } catch {
      return null;
    }
  }
}

/** Builds a reviewable prefill payload for AssetFormPanel from a capitalization candidate. */
export function buildAssetPrefillFromCandidate(
  candidate: CapitalizationGuardCandidate,
  proposalId?: string,
): CapitalizationAssetPrefill {
  const suggestedAssetAccount = candidate.reclassificationProposal.suggestedAssetAccount.trim();
  const isPrepaid = suggestedAssetAccount.startsWith('242');
  const kind: FixedAssetKind = isPrepaid ? 'prepaid_cost' : 'fixed_asset';
  const isIntangible = suggestedAssetAccount.startsWith('213') || suggestedAssetAccount === '2113';
  const accumulatedAccount = isPrepaid ? '' : isIntangible ? '2143' : '2141';
  const rawName = candidate.description.trim() || candidate.sanitizedDescription.trim();
  const reclassificationDate = candidate.reclassificationProposal.input.date;
  const startMonth = reclassificationDate.slice(0, 7);
  const months =
    candidate.classification.usefulLifeMonths !== null
      ? String(candidate.classification.usefulLifeMonths)
      : isPrepaid
        ? '24'
        : '36';

  return {
    kind,
    name: rawName.slice(0, 500),
    cost: candidate.reclassificationProposal.amount,
    assetAccount: suggestedAssetAccount,
    accumulatedAccount,
    expenseAccount: candidate.reclassificationProposal.originalExpenseAccount.trim(),
    startMonth,
    months,
    candidateKey: candidate.candidateKey,
    reclassificationDate,
    ...(proposalId ? { proposalId } : {}),
  };
}

export function filterCandidatesBySeverity(
  candidates: readonly CapitalizationGuardCandidate[],
  filter: CapitalizationSeverityFilter,
): readonly CapitalizationGuardCandidate[] {
  if (filter === 'all') return candidates;
  return candidates.filter((c) => c.severity === filter);
}

function legalStatusVariant(
  status: LegalCitationStatus,
): 'success' | 'brand' | 'warning' | 'secondary' {
  if (status === 'effective') return 'success';
  if (status === 'amended') return 'brand';
  if (status === 'superseded') return 'warning';
  return 'secondary';
}

function verdictBadgeVariant(
  verdict: CapitalizationAiVerdict,
  isAi: boolean,
): 'proposal' | 'destructive' | 'warning' | 'secondary' {
  if (isAi) return 'proposal';
  if (verdict === 'tscd_211_213') return 'destructive';
  if (verdict === 'prepaid_242') return 'warning';
  return 'secondary';
}

interface ActiveLegalDrawerState {
  readonly candidateKey: string;
  readonly legalRefId: CapitalizationLegalRefId;
  readonly entryDate: string;
  readonly resolved: ResolvedLegalCitation;
}

interface ActiveReclassDrawerState {
  readonly candidate: CapitalizationGuardCandidate;
  readonly idempotencyKey: string;
}

export interface CapitalizationGuardPanelProps {
  slug: string;
  canReclassify: boolean;
  period?: string | undefined;
  fullYear?: string | undefined;
  highlighted?: boolean | undefined;
  onClearPeriod?: (() => void) | undefined;
  onOpenAssetPrefill?: ((prefill: CapitalizationAssetPrefill) => void) | undefined;
}

export function CapitalizationGuardPanel({
  slug,
  canReclassify,
  period,
  fullYear,
  highlighted = false,
  onClearPeriod,
  onOpenAssetPrefill,
}: CapitalizationGuardPanelProps) {
  const t = useTranslations('fixedAssets.capitalizationGuard');
  const root = useTranslations();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const entity = useChosenEntity();
  const ai = useAiAvailability('finance');

  const headingId = useId();
  const legalSheetId = useId();
  const reclassSheetId = useId();
  const sectionRef = useRef<HTMLElement | null>(null);
  const legalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const reclassTriggerRef = useRef<HTMLButtonElement | null>(null);
  const activeScope = `${entity.legalEntityId ?? ''}|${period ?? ''}|${fullYear ?? ''}`;
  const activeScopeRef = useRef(activeScope);
  activeScopeRef.current = activeScope;

  const [severityFilter, setSeverityFilter] = useState<CapitalizationSeverityFilter>('all');
  const [legalDrawer, setLegalDrawer] = useState<ActiveLegalDrawerState | null>(null);
  const [reclassDrawer, setReclassDrawer] = useState<ActiveReclassDrawerState | null>(null);
  const [submittedProposals, setSubmittedProposals] = useState<Readonly<Record<string, string>>>({});

  const dateFilter = useMemo(() => {
    if (period) return { period };
    if (fullYear && /^(20\d{2}|2100)$/.test(fullYear)) {
      return { fromDate: `${fullYear}-01-01`, toDate: `${fullYear}-12-31` };
    }
    return {};
  }, [period, fullYear]);

  const baseInput = useMemo(
    () => ({
      ...dateFilter,
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      includeAi: false,
      language: locale as 'vi' | 'en',
    }),
    [dateFilter, entity.legalEntityId, locale],
  );

  // Fast deterministic scan always runs first with zero AI tokens; refreshes on SSE journal_entry hints and window focus.
  const baseQuery = useQuery({
    ...orpc.fixedAssets.capitalizationGuard.queryOptions({ input: baseInput }),
    enabled: entity.ready,
    staleTime: 60_000,
  });

  const baseReport = baseQuery.data;
  const candidateFingerprint = useMemo(
    () => (baseReport ? computeCandidateFingerprint(baseReport) : ''),
    [baseReport],
  );

  // Opt-in Ly AI enrichment runs ONLY when AI is ready, candidates exist, and the base report is not already AI-enriched.
  const shouldFetchAi =
    entity.ready &&
    ai.status === 'ready' &&
    baseReport !== undefined &&
    baseReport.candidates.length > 0 &&
    baseReport.ai !== 'used' &&
    candidateFingerprint !== '';

  const aiInput = useMemo(
    () => ({
      ...dateFilter,
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      includeAi: true,
      language: locale as 'vi' | 'en',
    }),
    [dateFilter, entity.legalEntityId, locale],
  );

  const aiQueryOptions = orpc.fixedAssets.capitalizationGuard.queryOptions({ input: aiInput });
  const aiQuery = useQuery({
    ...aiQueryOptions,
    queryKey: [...aiQueryOptions.queryKey, candidateFingerprint] as const,
    enabled: shouldFetchAi,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  // Never show stale AI enrichment from a prior entity, date span, or outdated candidate list (e.g. after base clears to 0).
  const report: CapitalizationGuardReport | undefined =
    shouldFetchAi &&
    aiQuery.data &&
    baseReport &&
    baseReport.candidates.length > 0 &&
    reportMatchesScope(aiQuery.data, baseReport)
      ? aiQuery.data
      : baseReport;

  const requestMutation = useMutation(
    orpc.inbox.request.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.fixedAssets.capitalizationGuard.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() });
      },
    }),
  );
  const requestResetRef = useRef(requestMutation.reset);
  requestResetRef.current = requestMutation.reset;

  // Reset transient drawers, mutation state, and submitted cache when switching legal entity, period, or year.
  useEffect(() => {
    setLegalDrawer(null);
    setReclassDrawer(null);
    setSeverityFilter('all');
    setSubmittedProposals({});
    requestResetRef.current();
  }, [entity.legalEntityId, period, fullYear]);

  // Scroll into view cleanly when navigated via #capitalization-guard deep-link.
  useEffect(() => {
    if (!highlighted) return;
    if (typeof sectionRef.current?.scrollIntoView === 'function') {
      sectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [highlighted]);

  const openLegalSheet = (
    candidate: CapitalizationGuardCandidate,
    trigger: HTMLButtonElement | null,
  ) => {
    const resolved = resolveCandidateLegalCitation(candidate.legalRefId, candidate.entryDate);
    if (!resolved) return;
    setReclassDrawer(null);
    legalTriggerRef.current = trigger;
    setLegalDrawer({
      candidateKey: candidate.candidateKey,
      legalRefId: candidate.legalRefId,
      entryDate: candidate.entryDate,
      resolved,
    });
  };

  const openReclassSheet = (
    candidate: CapitalizationGuardCandidate,
    trigger: HTMLButtonElement | null,
  ) => {
    if (!canReclassify) return;
    setLegalDrawer(null);
    reclassTriggerRef.current = trigger;
    requestMutation.reset();
    setReclassDrawer({
      candidate,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSubmitReclassification = () => {
    if (!reclassDrawer || !canReclassify || !entity.ready) return;
    const candidateKey = reclassDrawer.candidate.candidateKey;
    const proposal = reclassDrawer.candidate.reclassificationProposal;
    if (!isBalancedReclassificationDraft(proposal)) return;
    const submittedScope = activeScopeRef.current;
    requestMutation.mutate(
      {
        command: JOURNAL_VOUCHER_COMMAND,
        idempotencyKey: reclassDrawer.idempotencyKey,
        input: {
          ...proposal.input,
          ...(proposal.input.legalEntityId
            ? { legalEntityId: proposal.input.legalEntityId }
            : entity.legalEntityId
              ? { legalEntityId: entity.legalEntityId }
              : {}),
        },
      },
      {
        onSuccess: (data) => {
          if (activeScopeRef.current !== submittedScope) return;
          setSubmittedProposals((prev) => ({
            ...prev,
            [candidateKey]: data.proposalId,
          }));
        },
      },
    );
  };

  const handleAssetHandoff = (candidate: CapitalizationGuardCandidate, proposalId?: string) => {
    setReclassDrawer(null);
    onOpenAssetPrefill?.(buildAssetPrefillFromCandidate(candidate, proposalId));
  };

  if (baseQuery.isError) {
    return (
      <section
        id={CAPITALIZATION_GUARD_ANCHOR_ID}
        ref={sectionRef}
        aria-labelledby={headingId}
        className="mb-4"
        data-testid="capitalization-guard-panel"
      >
        <h2 id={headingId} className="sr-only">
          {t('title')}
        </h2>
        <LoadError
          error={baseQuery.error}
          refetch={baseQuery.refetch}
          isFetching={baseQuery.isFetching}
        />
      </section>
    );
  }

  if (baseQuery.isPending || !report) {
    if (!entity.ready) return null;
    return (
      <section
        id={CAPITALIZATION_GUARD_ANCHOR_ID}
        ref={sectionRef}
        aria-labelledby={headingId}
        className="mb-4"
        data-testid="capitalization-guard-panel"
      >
        <h2 id={headingId} className="sr-only">
          {t('title')}
        </h2>
        <CardSkeleton />
      </section>
    );
  }

  const hasCandidates = report.candidates.length > 0;
  const visibleCandidates = filterCandidatesBySeverity(report.candidates, severityFilter);
  const aiUsed = report.ai === 'used';
  const activeReclassProposal = reclassDrawer?.candidate.reclassificationProposal ?? null;
  const activeReclassBalanced = activeReclassProposal
    ? isBalancedReclassificationDraft(activeReclassProposal)
    : false;
  const activeReclassTotals = activeReclassProposal
    ? computeProposalTotals(activeReclassProposal)
    : null;
  const activeCreatedProposalId = reclassDrawer
    ? (submittedProposals[reclassDrawer.candidate.candidateKey] ?? null)
    : null;

  return (
    <section
      id={CAPITALIZATION_GUARD_ANCHOR_ID}
      ref={sectionRef}
      aria-labelledby={headingId}
      className={cn(
        'mb-4 rounded-xl border p-4 transition-colors',
        hasCandidates
          ? report.summary.tscdCount > 0
            ? 'border-destructive/30 bg-destructive/5'
            : 'border-warning/40 bg-warning/5'
          : 'border-border bg-card',
        highlighted && 'ring-2 ring-warning/60',
      )}
      data-testid="capitalization-guard-panel"
      data-candidate-count={String(report.summary.totalCandidates)}
      data-ai-state={report.ai}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className="text-sm font-semibold text-foreground">
              {t('title')}
            </h2>
            <Badge variant="outline" className="h-auto max-w-full whitespace-normal text-left">
              {report.regime.toUpperCase()}
            </Badge>
            {hasCandidates && report.summary.tscdCount > 0 && (
              <Badge
                variant="destructive"
                className="h-auto max-w-full whitespace-normal text-left tabular-nums"
                data-testid="cap-guard-high-count"
              >
                {t('badges.highCount', { count: String(report.summary.tscdCount) })}
              </Badge>
            )}
            {hasCandidates && report.summary.prepaidCount > 0 && (
              <Badge
                variant="warning"
                className="h-auto max-w-full whitespace-normal text-left tabular-nums"
                data-testid="cap-guard-medium-count"
              >
                {t('badges.mediumCount', { count: String(report.summary.prepaidCount) })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('subtitle', {
              from: formatDate(report.fromDate, locale),
              to: formatDate(report.toDate, locale),
            })}
          </p>
        </div>
        {period && onClearPeriod && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 max-w-full whitespace-normal"
            onClick={onClearPeriod}
            data-testid="cap-guard-clear-period"
          >
            {t('showFullYear')}
          </Button>
        )}
      </div>

      {!hasCandidates ? (
        <div
          role="status"
          className="mt-3 rounded-lg border border-success/30 bg-success/10 p-3 text-xs text-foreground"
          data-testid="capitalization-guard-empty"
        >
          <p className="font-medium text-success">{t('emptyTitle')}</p>
          <p className="mt-1 text-muted-foreground">{t('emptyHint')}</p>
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/80 p-3">
            <div className="min-w-0 flex-1">
              {aiUsed ? (
                <CoworkerAttribution
                  coworker="finance"
                  badgeLabel={t('aiBadge')}
                  badgeVariant="proposal"
                  source={t('aiSource')}
                  tag="ai"
                />
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="secondary" data-testid="cap-guard-deterministic-badge">
                    {t('ruleBadge')}
                  </Badge>
                  <span>{aiQuery.isFetching ? t('aiLoading') : t('ruleSource')}</span>
                </div>
              )}
            </div>
            <div className="text-right">
              <span className="block text-xs text-muted-foreground">{t('totalAtRisk')}</span>
              <MoneyText
                className="text-sm font-semibold text-foreground"
                data-testid="cap-guard-total-at-risk"
              >
                {formatMoney(report.summary.totalAtRiskVnd, locale, 'VND')}
              </MoneyText>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center gap-2"
            role="group"
            aria-label={t('filterLabel')}
            data-testid="cap-guard-severity-filter"
          >
            {(
              [
                {
                  key: 'all',
                  count: report.candidates.length,
                  label: t('filters.all', { count: String(report.candidates.length) }),
                },
                {
                  key: 'high',
                  count: report.summary.tscdCount,
                  label: t('filters.high', { count: String(report.summary.tscdCount) }),
                },
                {
                  key: 'medium',
                  count: report.summary.prepaidCount,
                  label: t('filters.medium', { count: String(report.summary.prepaidCount) }),
                },
              ] as const
            ).map((item) => {
              const active = severityFilter === item.key;
              return (
                <Button
                  key={item.key}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  disabled={!active && item.count === 0}
                  className="min-h-11 max-w-full whitespace-normal"
                  onClick={() => setSeverityFilter(item.key)}
                  data-testid={`cap-guard-filter-${item.key}`}
                >
                  {item.label}
                </Button>
              );
            })}
          </div>

          {!canReclassify && (
            <p className="text-xs text-muted-foreground" data-testid="cap-guard-readonly-notice">
              {t('readOnlyNotice')}
            </p>
          )}

          <ul className="space-y-2.5" data-testid="cap-guard-candidate-list">
            {visibleCandidates.map((candidate) => {
              const resolvedCitation = resolveCandidateLegalCitation(
                candidate.legalRefId,
                candidate.entryDate,
              );
              const isAiClassification = candidate.classification.source === 'ai';
              const createdProposalId = submittedProposals[candidate.candidateKey] ?? null;
              const docRef = formatCandidateDocumentRef(candidate);
              const legalExpanded = legalDrawer?.candidateKey === candidate.candidateKey;
              const reclassExpanded =
                reclassDrawer?.candidate.candidateKey === candidate.candidateKey;

              return (
                <li
                  key={candidate.candidateKey}
                  className="rounded-lg border border-border bg-card p-3"
                  data-testid={`cap-guard-row-${candidate.candidateKey}`}
                  data-severity={candidate.severity}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={candidate.severity === 'high' ? 'destructive' : 'warning'}
                          className="h-auto max-w-full whitespace-normal text-left"
                        >
                          {candidate.severity === 'high' ? t('severity.high') : t('severity.medium')}
                        </Badge>
                        <Badge
                          variant={verdictBadgeVariant(
                            candidate.classification.verdict,
                            isAiClassification,
                          )}
                          className="h-auto max-w-full whitespace-normal text-left"
                          data-testid={`cap-guard-verdict-${candidate.candidateKey}`}
                          data-classification-source={candidate.classification.source}
                        >
                          {isAiClassification
                            ? t('lyVerdictTag', {
                                verdict: t(`verdicts.${candidate.classification.verdict}`),
                              })
                            : t(`verdicts.${candidate.classification.verdict}`)}
                        </Badge>
                        {candidate.classification.usefulLifeMonths !== null && (
                          <Badge
                            variant="outline"
                            className="h-auto max-w-full whitespace-normal text-left tabular-nums"
                            data-testid={`cap-guard-months-${candidate.candidateKey}`}
                          >
                            {t('suggestedMonths', {
                              months: String(candidate.classification.usefulLifeMonths),
                            })}
                          </Badge>
                        )}
                      </div>

                      <p className="break-words text-sm font-medium text-foreground">
                        {candidate.description}
                      </p>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span className="font-mono text-foreground">
                          {t('accountLabel', { code: candidate.accountCode })}
                        </span>
                        <span className="tabular-nums">
                          {t('dateLabel', { date: formatDate(candidate.entryDate, locale) })}
                        </span>
                        <span className="font-mono break-all">
                          {t('docRefLabel', { ref: docRef })}
                        </span>
                        {candidate.partyName && (
                          <span className="break-words">{candidate.partyName}</span>
                        )}
                      </div>

                      <p className="text-xs text-muted-foreground">
                        {candidate.classification.reason}
                      </p>
                    </div>

                    <div className="shrink-0 text-right">
                      <MoneyText
                        className="text-sm font-semibold text-foreground"
                        data-testid={`cap-guard-amount-${candidate.candidateKey}`}
                      >
                        {formatMoney(candidate.netAmount, locale, 'VND')}
                      </MoneyText>
                      <span className="mt-0.5 block font-mono text-xs text-muted-foreground">
                        {t('suggestedEntryShort', {
                          debit: candidate.reclassificationProposal.suggestedAssetAccount,
                          credit: candidate.reclassificationProposal.originalExpenseAccount,
                        })}
                      </span>
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
                    {resolvedCitation ? (
                      <button
                        type="button"
                        aria-expanded={legalExpanded}
                        aria-controls={legalExpanded ? legalSheetId : undefined}
                        onClick={(event) => openLegalSheet(candidate, event.currentTarget)}
                        data-testid={`cap-guard-legal-btn-${candidate.candidateKey}`}
                        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-left text-xs font-medium text-foreground whitespace-normal break-words transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                      >
                        <span>{resolvedCitation.citation.shortCode}</span>
                        <span className="sr-only">
                          {' '}
                          ({t('legalCitationInspectHint')})
                        </span>
                      </button>
                    ) : (
                      <span className="text-xs text-muted-foreground">{candidate.legalRefId}</span>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      {createdProposalId && (
                        <>
                          <Badge variant="success" data-testid={`cap-guard-proposed-badge-${candidate.candidateKey}`}>
                            {t('proposedBadge')}
                          </Badge>
                          <Link
                            to="/$slug/inbox/$id"
                            params={{ slug, id: createdProposalId }}
                            className="inline-flex min-h-11 items-center text-xs font-medium text-link underline"
                            data-testid={`cap-guard-proposal-link-${candidate.candidateKey}`}
                          >
                            {t('viewProposal')}
                          </Link>
                          {canReclassify && onOpenAssetPrefill && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 max-w-full whitespace-normal"
                              onClick={() => handleAssetHandoff(candidate, createdProposalId)}
                              data-testid={`cap-guard-row-handoff-${candidate.candidateKey}`}
                            >
                              {t('handoffToAssetRegister')}
                            </Button>
                          )}
                        </>
                      )}

                      {canReclassify && !createdProposalId && (
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          aria-expanded={reclassExpanded}
                          aria-controls={reclassExpanded ? reclassSheetId : undefined}
                          className="min-h-11 max-w-full whitespace-normal"
                          onClick={(event) => openReclassSheet(candidate, event.currentTarget)}
                          data-testid={`cap-guard-reclass-btn-${candidate.candidateKey}`}
                        >
                          {t('createProposalButton')}
                        </Button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>

          {report.summary.truncated && (
            <p className="text-xs text-muted-foreground" data-testid="cap-guard-truncated-note">
              {t('truncatedNotice', { count: String(report.candidates.length) })}
            </p>
          )}
        </div>
      )}

      {/* Bitemporal Legal Citation Inspection PeekSheet */}
      <PeekSheet
        open={legalDrawer !== null}
        onClose={() => setLegalDrawer(null)}
        peekId="capitalization-legal-citation"
        title={legalDrawer ? legalDrawer.resolved.citation.shortCode : t('legalDrawerTitle')}
        description={
          legalDrawer
            ? locale === 'en'
              ? legalDrawer.resolved.citation.titleEn
              : legalDrawer.resolved.citation.titleVi
            : undefined
        }
        badges={
          legalDrawer ? (
            <Badge variant={legalStatusVariant(legalDrawer.resolved.status)}>
              {t(`legalStatus.${legalDrawer.resolved.status}`)}
            </Badge>
          ) : undefined
        }
        closeLabel={root('common.close')}
        finalFocus={() => (legalTriggerRef.current?.isConnected ? legalTriggerRef.current : true)}
        data-testid="cap-guard-legal-sheet"
      >
        {legalDrawer && (
          <div id={legalSheetId} className="space-y-4 text-sm">
            <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-foreground">{t('legalAsOfDate')}</span>
                <span className="font-mono font-medium text-foreground tabular-nums">
                  {formatDate(legalDrawer.entryDate, locale)}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-foreground">{t('legalEffectiveRange')}</span>
                <span className="font-mono text-foreground tabular-nums">
                  {formatDate(legalDrawer.resolved.citation.effectiveFrom, locale)}
                  {' - '}
                  {legalDrawer.resolved.citation.effectiveTo
                    ? formatDate(legalDrawer.resolved.citation.effectiveTo, locale)
                    : t('legalEffectiveOpen')}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-foreground">{t('legalOfficialSource')}</span>
                <span className="text-right text-foreground">
                  {legalDrawer.resolved.citation.officialSourceLabel}
                </span>
              </div>
            </div>

            <div className="space-y-1.5">
              <h3 className="text-xs font-semibold text-muted-foreground">{t('legalSummaryHeading')}</h3>
              <p className="leading-relaxed text-foreground">
                {locale === 'en'
                  ? legalDrawer.resolved.citation.summaryEn
                  : legalDrawer.resolved.citation.summaryVi}
              </p>
            </div>

            {(locale === 'en'
              ? legalDrawer.resolved.citation.amendedNoteEn
              : legalDrawer.resolved.citation.amendedNoteVi) && (
              <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-foreground">
                <p className="font-medium text-warning">{t('legalAmendedHeading')}</p>
                <p className="mt-1 leading-relaxed">
                  {locale === 'en'
                    ? legalDrawer.resolved.citation.amendedNoteEn
                    : legalDrawer.resolved.citation.amendedNoteVi}
                </p>
              </div>
            )}

            {legalDrawer.resolved.activeCitation &&
              legalDrawer.resolved.activeCitation.id !== legalDrawer.resolved.citation.id && (
                <div className="rounded-lg border border-border bg-card p-3 text-xs">
                  <p className="font-medium text-foreground">{t('legalActiveReplacement')}</p>
                  <p className="mt-1 font-mono text-foreground">
                    {legalDrawer.resolved.activeCitation.shortCode}
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    {locale === 'en'
                      ? legalDrawer.resolved.activeCitation.summaryEn
                      : legalDrawer.resolved.activeCitation.summaryVi}
                  </p>
                </div>
              )}

            <p className="text-xs text-muted-foreground">{t('legalOfflineProvenance')}</p>
          </div>
        )}
      </PeekSheet>

      {/* Human-Approved 1-Click Reclassification Proposal PeekSheet */}
      <PeekSheet
        open={reclassDrawer !== null}
        onClose={() => setReclassDrawer(null)}
        peekId="capitalization-reclassification-proposal"
        title={t('reclassDrawerTitle')}
        description={t('reclassDrawerIntro')}
        closeLabel={root('common.close')}
        finalFocus={() => (reclassTriggerRef.current?.isConnected ? reclassTriggerRef.current : true)}
        data-testid="cap-guard-reclass-sheet"
        actions={
          reclassDrawer && !activeCreatedProposalId ? (
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                className="min-h-11"
                disabled={requestMutation.isPending}
                onClick={() => setReclassDrawer(null)}
              >
                {root('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="default"
                className="min-h-11 max-w-full whitespace-normal"
                loading={requestMutation.isPending}
                disabled={
                  !canReclassify ||
                  !activeReclassBalanced ||
                  requestMutation.isPending ||
                  !entity.ready
                }
                onClick={handleSubmitReclassification}
                data-testid="cap-guard-submit-proposal-btn"
              >
                {t('submitProposalButton')}
              </Button>
            </div>
          ) : (
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              {reclassDrawer && activeCreatedProposalId && onOpenAssetPrefill && (
                <Button
                  type="button"
                  variant="default"
                  className="min-h-11 max-w-full whitespace-normal"
                  onClick={() => handleAssetHandoff(reclassDrawer.candidate, activeCreatedProposalId)}
                  data-testid="cap-guard-handoff-asset-btn"
                >
                  {t('handoffToAssetRegister')}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setReclassDrawer(null)}
              >
                {root('common.close')}
              </Button>
            </div>
          )
        }
      >
        {reclassDrawer && activeReclassProposal && (
          <div id={reclassSheetId} className="space-y-4 text-sm">
            {activeCreatedProposalId ? (
              <Alert role="status" data-testid="cap-guard-proposal-created">
                <AlertDescription className="space-y-2">
                  <p>{t('proposalCreatedMessage')}</p>
                  <div className="flex flex-wrap items-center gap-3">
                    <Link
                      to="/$slug/inbox/$id"
                      params={{ slug, id: activeCreatedProposalId }}
                      className="inline-flex min-h-11 items-center font-medium text-link underline"
                      data-testid="cap-guard-created-proposal-link"
                    >
                      {t('viewProposal')}
                    </Link>
                  </div>
                </AlertDescription>
              </Alert>
            ) : (
              <>
                <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs space-y-1.5">
                  <p className="break-words text-sm font-medium text-foreground">
                    {reclassDrawer.candidate.description}
                  </p>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-foreground">{t('voucherDateLabel')}</span>
                    <span className="font-mono text-foreground tabular-nums">
                      {formatDate(activeReclassProposal.input.date, locale)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-foreground">{t('originalAccountLabel')}</span>
                    <span className="font-mono text-foreground">
                      {activeReclassProposal.originalExpenseAccount}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-foreground">{t('targetAccountLabel')}</span>
                    <span className="font-mono font-semibold text-foreground">
                      {activeReclassProposal.suggestedAssetAccount}
                    </span>
                  </div>
                </div>

                <div className="space-y-1">
                  <h3 className="text-xs font-semibold text-muted-foreground">
                    {t('voucherDescriptionLabel')}
                  </h3>
                  <p
                    className="rounded-md border border-border bg-background p-2.5 text-xs text-foreground break-words"
                    data-testid="cap-guard-draft-description"
                  >
                    {activeReclassProposal.input.description}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-muted-foreground">
                      {t('balancedLinesTitle')}
                    </h3>
                    <Badge variant={activeReclassBalanced ? 'success' : 'destructive'}>
                      {activeReclassBalanced ? t('balancedBadge') : t('unbalancedBadge')}
                    </Badge>
                  </div>
                  <div className="overflow-x-auto rounded-lg border border-border">
                    <Table className="text-xs" data-testid="cap-guard-draft-lines">
                      <TableHeader className="bg-muted/40">
                        <TableRow>
                          <TableHead scope="col">{t('columns.account')}</TableHead>
                          <TableHead scope="col" className="text-right">
                            {t('columns.debit')}
                          </TableHead>
                          <TableHead scope="col" className="text-right">
                            {t('columns.credit')}
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {activeReclassProposal.input.lines.map((line, index) => (
                          <TableRow key={`${line.account}-${index}`}>
                            <TableCell className="font-mono text-foreground">{line.account}</TableCell>
                            <TableCell className="text-right tabular-nums text-foreground">
                              {formatMoney(line.debit, locale, 'VND')}
                            </TableCell>
                            <TableCell className="text-right tabular-nums text-foreground">
                              {formatMoney(line.credit, locale, 'VND')}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                      <TableFooter>
                        <TableRow>
                          <TableHead scope="row" className="font-semibold text-foreground">
                            {t('columns.total')}
                          </TableHead>
                          <TableCell className="text-right font-semibold tabular-nums text-foreground">
                            {formatMoney(
                              activeReclassTotals?.totalDebit ?? activeReclassProposal.amount,
                              locale,
                              'VND',
                            )}
                          </TableCell>
                          <TableCell className="text-right font-semibold tabular-nums text-foreground">
                            {formatMoney(
                              activeReclassTotals?.totalCredit ?? activeReclassProposal.amount,
                              locale,
                              'VND',
                            )}
                          </TableCell>
                        </TableRow>
                      </TableFooter>
                    </Table>
                  </div>
                </div>

                {activeReclassProposal.roundedToWholeVnd && (
                  <p className="text-xs text-muted-foreground" data-testid="cap-guard-rounding-note">
                    {t('roundedToWholeVndNote', {
                      exact: formatMoney(reclassDrawer.candidate.netAmount, locale, 'VND'),
                      rounded: formatMoney(activeReclassProposal.amount, locale, 'VND'),
                    })}
                  </p>
                )}

                <Alert>
                  <AlertDescription className="text-xs">{t('humanApprovalNotice')}</AlertDescription>
                </Alert>

                {!activeReclassBalanced && <ErrorText>{t('unbalancedError')}</ErrorText>}
                {requestMutation.error && <ErrorText>{errorMessage(requestMutation.error)}</ErrorText>}
              </>
            )}
          </div>
        )}
      </PeekSheet>
    </section>
  );
}
