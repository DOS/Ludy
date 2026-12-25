// SPDX-License-Identifier: AGPL-3.0-only
// Capitalization Guard Panel + 1-Click Reclassification Proposal Flow (Issues #10817, #12440).
// Surfaces direct-expensed fixed asset candidates (VN 211/213 or Global 1500/1600) and prepaid/tool
// candidates (VN 242 or Global 1300) returned by finance.fixed_asset.capitalization_guard, with offline
// bitemporal legal citation inspection for VN orgs via @ludy/l10n-vn, international accounting policy
// guidance for Global orgs, autonomous Ly classification badges (100% deterministic fallback when AI is
// off; zero "Hỏi Ly" chat UI per DESIGN.md 1.1 / #1210), fail-closed RBAC + orgMatchesSlug guard,
// and human-approved journal voucher proposal handoff.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  JOURNAL_VOUCHER_COMMAND,
  isGlobalPack,
  isInternationalRegime,
  type CapitalizationAiVerdict,
  type CapitalizationGuardCandidate,
  type CapitalizationGuardReport,
  type CapitalizationReclassificationProposal,
  type CapitalizationSeverity,
} from '@ludy/kernel-contract';
import {
  money,
  resolveLegalCitation,
  sum,
  type LegalCitationId,
} from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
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
import { normalizeOrgCurrency, useOrgCurrency } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  buildCapitalizationGuardCsv,
  capitalizationGuardCsvFilename,
  computeCapitalizationFilteredRiskTotals,
  downloadCapitalizationGuardCsv,
  resolveCapitalizationDocRef,
  selectCapitalizationCandidates,
  type CapitalizationGuardSortOrder,
} from '../../lib/capitalization-guard-csv.ts';
import type { FixedAssetKind } from '../../lib/fixed-assets.ts';
import { formatDate, formatMoney } from '../../lib/format.ts';
import { scrollBehavior } from '../../lib/media.ts';
import { canEnterVoucher } from '../../lib/vouchers.ts';
import { LegalArticleDrawer, LegalCitationBadge } from './legal-article-drawer.tsx';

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

/** Compact display reference for the underlying source document or journal line (never exposes raw UUIDs). */
export function formatCandidateDocumentRef(
  candidate: Pick<CapitalizationGuardCandidate, 'invoiceSeries' | 'invoiceNumber' | 'lineNo'>,
  journalLineFallback?: string,
): string {
  return resolveCapitalizationDocRef(candidate, journalLineFallback);
}

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Deterministic RFC-4122 v5-formatted UUID scoped to (legalEntityId, candidateKey, reclassificationDate) so retries never duplicate proposals. */
export function buildReclassificationIdempotencyKey(
  legalEntityId: string | null | undefined,
  candidateKey: string,
  reclassificationDate: string,
): string {
  const seed = `cap-reclass:${legalEntityId?.trim() || 'org'}:${candidateKey.trim()}:${reclassificationDate.trim()}`;
  const h1 = fnv1a32(`a:${seed}`, 0x811c9dc5);
  const h2 = fnv1a32(`b:${seed}`, 0x9e3779b9);
  const h3 = fnv1a32(`c:${seed}`, 0x85ebca6b);
  const h4 = fnv1a32(`d:${seed}`, 0xc2b2ae35);

  const p1 = h1.toString(16).padStart(8, '0');
  const p2 = ((h2 >>> 16) & 0xffff).toString(16).padStart(4, '0');
  const p3 = (0x5000 | (h2 & 0x0fff)).toString(16).padStart(4, '0');
  const p4 = (0x8000 | ((h3 >>> 16) & 0x3fff)).toString(16).padStart(4, '0');
  const p5 = ((h3 & 0xffff).toString(16).padStart(4, '0') + h4.toString(16).padStart(8, '0')).slice(0, 12);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

/** Safely reads optional backend-surfaced pendingProposalId without coupling to contract rollouts. */
export function candidatePendingProposalId(candidate: CapitalizationGuardCandidate): string | null {
  if ('pendingProposalId' in candidate && typeof candidate.pendingProposalId === 'string') {
    const trimmed = candidate.pendingProposalId.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/** Builds a reviewable prefill payload for AssetFormPanel from a capitalization candidate (VN and Global COA). */
export function buildAssetPrefillFromCandidate(
  candidate: CapitalizationGuardCandidate,
  proposalId?: string,
): CapitalizationAssetPrefill {
  const suggestedAssetAccount = candidate.reclassificationProposal.suggestedAssetAccount.trim();
  const isGlobalPrepaid = suggestedAssetAccount.startsWith('1300');
  const isVnPrepaid = suggestedAssetAccount.startsWith('242');
  const isPrepaid = isGlobalPrepaid || isVnPrepaid;
  const kind: FixedAssetKind = isPrepaid ? 'prepaid_cost' : 'fixed_asset';
  const isGlobalTangible = suggestedAssetAccount.startsWith('1500');
  const isGlobalIntangible = suggestedAssetAccount.startsWith('1600');
  const isVnIntangible = suggestedAssetAccount.startsWith('213') || suggestedAssetAccount === '2113';
  const accumulatedAccount = isPrepaid
    ? ''
    : isGlobalIntangible
      ? '1610'
      : isGlobalTangible
        ? '1510'
        : isVnIntangible
          ? '2143'
          : '2141';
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
  readonly legalRefId: LegalCitationId;
  readonly asOfDate: string;
}

interface ActiveReclassDrawerState {
  readonly candidate: CapitalizationGuardCandidate;
  readonly idempotencyKey: string;
}

export interface CapitalizationGuardPanelProps {
  slug: string;
  canReclassify: boolean;
  isGlobalOrg?: boolean | undefined;
  period?: string | undefined;
  fullYear?: string | undefined;
  highlighted?: boolean | undefined;
  onClearPeriod?: (() => void) | undefined;
  onOpenAssetPrefill?: ((prefill: CapitalizationAssetPrefill) => void) | undefined;
}

export function CapitalizationGuardPanel({
  slug,
  canReclassify,
  isGlobalOrg: isGlobalOrgProp,
  period,
  fullYear,
  highlighted = false,
  onClearPeriod,
  onOpenAssetPrefill,
}: CapitalizationGuardPanelProps) {
  const t = useTranslations('fixedAssets.capitalizationGuard');
  const root = useTranslations();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const contextCurrency = useOrgCurrency();
  const entity = useChosenEntity();
  const ai = useAiAvailability('finance');

  // Always keep org.get enabled (deduplicated by TanStack Query) so orgMatchesSlug/orgMismatchedSlug
  // recover immediately on org switches even when a caller supplies isGlobalOrgProp.
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak stale cached Global/VN pack or currency across an org switch.
  const orgMatchesSlug = org.data?.slug === slug;
  const orgMismatchedSlug = org.data != null && org.data.slug !== slug;
  const effectiveCanReclassify = canReclassify && !orgMismatchedSlug;
  const bookCurrency =
    orgMatchesSlug && org.data?.baseCurrency
      ? normalizeOrgCurrency(org.data.baseCurrency)
      : contextCurrency;

  const headingId = useId();
  const legalSheetId = useId();
  const reclassSheetId = useId();
  const searchInputId = useId();
  const sortSelectId = useId();
  const sectionRef = useRef<HTMLElement | null>(null);
  const legalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const reclassTriggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activeScope = `${slug}|${entity.legalEntityId ?? ''}|${period ?? ''}|${fullYear ?? ''}`;
  const activeScopeRef = useRef(activeScope);
  activeScopeRef.current = activeScope;

  const [severityFilter, setSeverityFilter] = useState<CapitalizationSeverityFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortOrder, setSortOrder] = useState<CapitalizationGuardSortOrder>('exposure_desc');
  const [csvStatus, setCsvStatus] = useState<{
    readonly kind: 'exported' | 'failed';
    readonly count: number;
    readonly seq: number;
  } | null>(null);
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

  const baseCandidateByKey = useMemo(
    () => new Map((baseReport?.candidates ?? []).map((c) => [c.candidateKey, c])),
    [baseReport],
  );

  const resolvePendingProposalId = (candidate: CapitalizationGuardCandidate): string | null => {
    const local = submittedProposals[candidate.candidateKey];
    if (local) return local;
    const baseCandidate = baseCandidateByKey.get(candidate.candidateKey);
    if (baseCandidate && 'pendingProposalId' in baseCandidate) {
      return candidatePendingProposalId(baseCandidate);
    }
    return candidatePendingProposalId(candidate);
  };

  const requestMutation = useMutation(
    orpc.inbox.request.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: orpc.fixedAssets.capitalizationGuard.key(),
          predicate: (query) =>
            (query.queryKey[1] as { input?: { includeAi?: unknown } } | undefined)?.input?.includeAi !== true,
        });
        void queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() });
      },
    }),
  );
  const requestResetRef = useRef(requestMutation.reset);
  requestResetRef.current = requestMutation.reset;

  // Reset transient drawers, filters, sort, CSV status, mutation state, and submitted cache when switching org, legal entity, period, or year.
  useEffect(() => {
    setLegalDrawer(null);
    setReclassDrawer(null);
    setSeverityFilter('all');
    setSearchQuery('');
    setSortOrder('exposure_desc');
    setCsvStatus(null);
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
    }
    setSubmittedProposals({});
    requestResetRef.current();
  }, [slug, entity.legalEntityId, period, fullYear]);

  // Scroll into view cleanly when navigated via #capitalization-guard deep-link.
  useEffect(() => {
    if (!highlighted) return;
    if (typeof sectionRef.current?.scrollIntoView === 'function') {
      sectionRef.current.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    }
  }, [highlighted]);

  const openLegalSheet = (
    candidateKey: string,
    legalRefId: LegalCitationId,
    asOfDate: string,
    trigger: HTMLButtonElement | null,
  ) => {
    setReclassDrawer(null);
    legalTriggerRef.current = trigger;
    setLegalDrawer({
      candidateKey,
      legalRefId,
      asOfDate,
    });
  };

  const openReclassSheet = (
    candidate: CapitalizationGuardCandidate,
    trigger: HTMLButtonElement | null,
  ) => {
    if (!effectiveCanReclassify) return;
    if (resolvePendingProposalId(candidate)) return;
    setLegalDrawer(null);
    reclassTriggerRef.current = trigger;
    requestMutation.reset();
    const scopedEntityId = candidate.reclassificationProposal.input.legalEntityId ?? entity.legalEntityId;
    setReclassDrawer({
      candidate,
      idempotencyKey: buildReclassificationIdempotencyKey(
        scopedEntityId,
        candidate.candidateKey,
        candidate.reclassificationProposal.input.date,
      ),
    });
  };

  const handleSubmitReclassification = () => {
    if (!reclassDrawer || !effectiveCanReclassify || !entity.ready) return;
    const candidateKey = reclassDrawer.candidate.candidateKey;
    if (resolvePendingProposalId(reclassDrawer.candidate)) return;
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
    if (orgMismatchedSlug) return;
    setReclassDrawer(null);
    onOpenAssetPrefill?.(buildAssetPrefillFromCandidate(candidate, proposalId));
  };

  const orgIsGlobal =
    isGlobalOrgProp !== undefined
      ? isGlobalOrgProp && !orgMismatchedSlug
      : orgMatchesSlug && isGlobalPack(org.data);
  const isGlobal =
    orgIsGlobal ||
    (!orgMismatchedSlug &&
      report !== undefined &&
      (isInternationalRegime(report.regime) || report.localizationPack === 'global'));
  const panelTitle = isGlobal ? t('global.title') : t('title');

  const visibleCandidates = useMemo(() => {
    if (!report) return [];
    return selectCapitalizationCandidates(report.candidates, {
      severity: severityFilter,
      query: searchQuery,
      sortOrder,
      journalLineLabel: (lineNo) => t('journalLineRef', { line: String(lineNo) }),
    });
  }, [report, severityFilter, searchQuery, sortOrder, t]);

  const filteredTotals = useMemo(() => {
    if (!report) return null;
    return computeCapitalizationFilteredRiskTotals({
      allCandidates: report.candidates,
      visibleCandidates,
      reportTotalAtRisk: report.summary.totalAtRiskVnd,
      bookCurrency,
    });
  }, [report, visibleCandidates, bookCurrency]);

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
          {panelTitle}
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
          {panelTitle}
        </h2>
        <CardSkeleton />
      </section>
    );
  }

  const isIntlChart = isInternationalRegime(report.regime);
  const regimeLabel =
    ACCOUNTING_STANDARD_META[report.regime]?.shortLabel ?? report.regime.toUpperCase();
  const policyStandardLabel = isIntlChart ? regimeLabel : t('global.policyStandardFallback');
  const expensePrefixesLabel = isIntlChart ? '6100/6200/6300/1220' : '641/642/627/154';
  const fixedAssetAccountsLabel = isIntlChart ? '1500/1600' : '211/213';
  const prepaidAccountLabel = isIntlChart ? '1300' : '242';
  const tscdThresholdText = formatMoney(report.thresholds.tscdMinVnd, locale, bookCurrency);
  const prepaidMinText = formatMoney(report.thresholds.prepaidMinVnd, locale, bookCurrency);
  const hasCandidates = report.candidates.length > 0;
  const hasActiveFilters = severityFilter !== 'all' || searchQuery.trim() !== '';
  const aiUsed = report.ai === 'used';
  const activeReclassProposal = reclassDrawer?.candidate.reclassificationProposal ?? null;
  const activeReclassBalanced = activeReclassProposal
    ? isBalancedReclassificationDraft(activeReclassProposal)
    : false;
  const activeReclassTotals = activeReclassProposal
    ? computeProposalTotals(activeReclassProposal)
    : null;
  const activeCreatedProposalId = reclassDrawer
    ? resolvePendingProposalId(reclassDrawer.candidate)
    : null;

  const resolveSeverityLabel = (severity: CapitalizationSeverity): string =>
    severity === 'high'
      ? isGlobal
        ? t('global.severity.high', { threshold: tscdThresholdText })
        : t('severity.high')
      : isGlobal
        ? t('global.severity.medium', {
            min: prepaidMinText,
            max: tscdThresholdText,
          })
        : t('severity.medium');

  const resolveVerdictLabel = (candidate: CapitalizationGuardCandidate): string =>
    isGlobal
      ? candidate.classification.verdict === 'tscd_211_213'
        ? t('global.verdicts.tscd_211_213', { accounts: fixedAssetAccountsLabel })
        : candidate.classification.verdict === 'prepaid_242'
          ? t('global.verdicts.prepaid_242', { account: prepaidAccountLabel })
          : t('global.verdicts.valid_period_service')
      : t(`verdicts.${candidate.classification.verdict}`);

  const resolvePolicyRefLabel = (candidate: CapitalizationGuardCandidate): string => {
    if (isGlobal) {
      return candidate.kind === 'tscd_candidate'
        ? t('global.policyRef.fixedAsset', {
            standard: policyStandardLabel,
            threshold: tscdThresholdText,
          })
        : t('global.policyRef.prepaid', {
            standard: policyStandardLabel,
            min: prepaidMinText,
          });
    }
    try {
      return (
        resolveLegalCitation(candidate.legalRefId, candidate.entryDate)?.citation.shortCode ??
        candidate.legalRefId
      );
    } catch {
      return candidate.legalRefId;
    }
  };

  const handleClearFilters = () => {
    setSeverityFilter('all');
    setSearchQuery('');
    setCsvStatus(null);
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
      if (typeof searchInputRef.current.focus === 'function') {
        searchInputRef.current.focus();
      }
    }
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug) return;
    // Read live input value synchronously at click time so rapid typing + export never lags behind React state.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : searchQuery;
    const liveCandidates = selectCapitalizationCandidates(report.candidates, {
      severity: severityFilter,
      query: liveQuery,
      sortOrder,
      journalLineLabel: (lineNo) => t('journalLineRef', { line: String(lineNo) }),
    });
    if (liveCandidates.length === 0) return;

    const liveTotals = computeCapitalizationFilteredRiskTotals({
      allCandidates: report.candidates,
      visibleCandidates: liveCandidates,
      reportTotalAtRisk: report.summary.totalAtRiskVnd,
      bookCurrency,
    });

    const csv = buildCapitalizationGuardCsv({
      report,
      candidates: liveCandidates,
      totals: liveTotals,
      bookCurrency,
      journalLineLabel: (lineNo) => t('journalLineRef', { line: String(lineNo) }),
      labels: {
        headers: {
          entryDate: t('csv.headers.entryDate'),
          documentRef: t('csv.headers.documentRef'),
          party: t('csv.headers.party'),
          expenseAccount: t('csv.headers.expenseAccount'),
          suggestedAssetAccount: t('csv.headers.suggestedAssetAccount'),
          description: t('csv.headers.description'),
          severity: t('csv.headers.severity'),
          verdict: t('csv.headers.verdict'),
          classificationSource: t('csv.headers.classificationSource'),
          usefulLifeMonths: t('csv.headers.usefulLifeMonths'),
          currency: t('csv.headers.currency'),
          netAmount: t('csv.headers.netAmount'),
          reclassificationAmount: t('csv.headers.reclassificationAmount'),
          policyRef: t('csv.headers.policyRef'),
          proposalStatus: t('csv.headers.proposalStatus'),
          reason: t('csv.headers.reason'),
        },
        sources: {
          ai: t('csv.sources.ai'),
          deterministic: t('csv.sources.deterministic'),
        },
        summaryRows: {
          filteredSubtotal: t('csv.summaryRows.filteredSubtotal', {
            count: String(liveCandidates.length),
          }),
          totalReportRisk: t('csv.summaryRows.totalReportRisk', {
            count: String(report.summary.totalCandidates),
          }),
          truncatedWarning: report.summary.truncated
            ? t('csv.summaryRows.truncatedWarning', { count: String(report.candidates.length) })
            : undefined,
        },
        severityLabel: resolveSeverityLabel,
        verdictLabel: resolveVerdictLabel,
        policyRefLabel: resolvePolicyRefLabel,
        proposalStatusLabel: (candidate) =>
          resolvePendingProposalId(candidate)
            ? t('csv.proposalStatuses.pending')
            : t('csv.proposalStatuses.notProposed'),
      },
    });

    const filename = capitalizationGuardCsvFilename({
      orgSlug: slug,
      fromDate: report.fromDate,
      toDate: report.toDate,
      severity: severityFilter,
      partial: report.summary.truncated,
    });

    if (downloadCapitalizationGuardCsv(filename, csv)) {
      setCsvStatus((prev) => ({
        kind: 'exported',
        count: liveCandidates.length,
        seq: (prev?.seq ?? 0) + 1,
      }));
    } else {
      setCsvStatus((prev) => ({
        kind: 'failed',
        count: 0,
        seq: (prev?.seq ?? 0) + 1,
      }));
    }
  };

  const csvDisabled = !orgMatchesSlug || visibleCandidates.length === 0;
  const csvButtonLabel = report.summary.truncated
    ? t('csv.exportPartialButton')
    : t('csv.exportButton');
  const csvButtonAria = report.summary.truncated
    ? t('csv.exportPartialButtonAria', {
        count: String(visibleCandidates.length),
        total: String(report.candidates.length),
      })
    : t('csv.exportButtonAria', { count: String(visibleCandidates.length) });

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
      data-pack={isGlobal ? 'global' : 'vn'}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className="text-sm font-semibold text-foreground">
              {panelTitle}
            </h2>
            <Badge variant="outline" className="h-auto max-w-full whitespace-normal text-left leading-snug">
              {regimeLabel}
            </Badge>
            {hasCandidates && report.summary.tscdCount > 0 && (
              <Badge
                variant="destructive"
                className="h-auto max-w-full whitespace-normal text-left leading-snug tabular-nums"
                data-testid="cap-guard-high-count"
              >
                {isGlobal
                  ? t('global.badges.highCount', {
                      count: String(report.summary.tscdCount),
                      threshold: tscdThresholdText,
                    })
                  : t('badges.highCount', { count: String(report.summary.tscdCount) })}
              </Badge>
            )}
            {hasCandidates && report.summary.prepaidCount > 0 && (
              <Badge
                variant="warning"
                className="h-auto max-w-full whitespace-normal text-left leading-snug tabular-nums"
                data-testid="cap-guard-medium-count"
              >
                {isGlobal
                  ? t('global.badges.mediumCount', {
                      count: String(report.summary.prepaidCount),
                      min: prepaidMinText,
                      max: tscdThresholdText,
                      account: prepaidAccountLabel,
                    })
                  : t('badges.mediumCount', { count: String(report.summary.prepaidCount) })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {isGlobal
              ? t('global.subtitle', {
                  prefixes: expensePrefixesLabel,
                  from: formatDate(report.fromDate, locale),
                  to: formatDate(report.toDate, locale),
                })
              : t('subtitle', {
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
            className="h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2"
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
                  <span>
                    {aiQuery.isFetching
                      ? t('aiLoading')
                      : isGlobal
                        ? t('global.ruleSource', {
                            standard: policyStandardLabel,
                            threshold: tscdThresholdText,
                          })
                        : t('ruleSource')}
                  </span>
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-start gap-x-5 gap-y-2 sm:justify-end">
              {filteredTotals && (
                <div className="min-w-0 sm:text-right" data-testid="cap-guard-filtered-risk-block">
                  <span className="block text-xs text-muted-foreground">
                    {t('filteredTotal.label')}
                  </span>
                  <MoneyText
                    className="text-sm font-semibold text-foreground tabular-nums"
                    data-testid="cap-guard-filtered-risk-total"
                  >
                    {formatMoney(filteredTotals.filteredRiskTotal, locale, bookCurrency)}
                  </MoneyText>
                  <span
                    className="block text-xs text-muted-foreground tabular-nums"
                    data-testid="cap-guard-filtered-risk-share"
                  >
                    {t('filteredTotal.shareOfTotal', {
                      percent: filteredTotals.shareOfTotalPercent,
                    })}
                  </span>
                </div>
              )}
              <div className="min-w-0 sm:text-right">
                <span className="block text-xs text-muted-foreground">{t('totalAtRisk')}</span>
                <MoneyText
                  className="text-sm font-semibold text-foreground tabular-nums"
                  data-testid="cap-guard-total-at-risk"
                >
                  {formatMoney(report.summary.totalAtRiskVnd, locale, bookCurrency)}
                </MoneyText>
              </div>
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
                  label: isGlobal
                    ? t('global.filters.high', {
                        count: String(report.summary.tscdCount),
                        threshold: tscdThresholdText,
                      })
                    : t('filters.high', { count: String(report.summary.tscdCount) }),
                },
                {
                  key: 'medium',
                  count: report.summary.prepaidCount,
                  label: isGlobal
                    ? t('global.filters.medium', {
                        count: String(report.summary.prepaidCount),
                        min: prepaidMinText,
                        max: tscdThresholdText,
                      })
                    : t('filters.medium', { count: String(report.summary.prepaidCount) }),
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
                  className="h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2"
                  onClick={() => {
                    setSeverityFilter(item.key);
                    setCsvStatus(null);
                  }}
                  data-testid={`cap-guard-filter-${item.key}`}
                >
                  {item.label}
                </Button>
              );
            })}
          </div>

          <div
            className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-end"
            data-testid="cap-guard-toolbar"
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
                data-testid="cap-guard-search-input"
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
                  setSortOrder(e.target.value as CapitalizationGuardSortOrder);
                  setCsvStatus(null);
                }}
                className="mt-1 w-full rounded-lg bg-background [&_select]:min-h-11"
                data-testid="cap-guard-sort-select"
              >
                <NativeSelectOption value="exposure_desc">
                  {t('sort.exposureDesc')}
                </NativeSelectOption>
                <NativeSelectOption value="entry_date_desc">
                  {t('sort.entryDateDesc')}
                </NativeSelectOption>
                <NativeSelectOption value="entry_date_asc">
                  {t('sort.entryDateAsc')}
                </NativeSelectOption>
              </NativeSelect>
            </div>

            <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
              {hasActiveFilters && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2"
                  onClick={handleClearFilters}
                  data-testid="cap-guard-clear-filters"
                >
                  {t('search.clear')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={csvDisabled}
                aria-label={csvButtonAria}
                className="h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2 focus-visible:ring-2 focus-visible:ring-ring"
                onClick={handleExportCsv}
                data-testid="cap-guard-export-csv"
              >
                {csvButtonLabel}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <p
              className="text-muted-foreground tabular-nums"
              data-testid="cap-guard-showing-count"
            >
              {t('search.showingCount', {
                shown: String(visibleCandidates.length),
                total: String(report.candidates.length),
              })}
            </p>
            <p
              role="status"
              aria-live="polite"
              className={cn(
                'tabular-nums',
                csvStatus?.kind === 'failed' ? 'text-destructive' : 'text-success',
              )}
              data-testid="cap-guard-csv-status"
            >
              {orgMatchesSlug && csvStatus !== null ? (
                <span key={csvStatus.seq}>
                  {csvStatus.kind === 'exported'
                    ? t('csv.exportedStatus', { count: String(csvStatus.count) })
                    : t('csv.exportFailedStatus')}
                </span>
              ) : (
                ''
              )}
            </p>
          </div>

          {!canReclassify && (
            <p className="text-xs text-muted-foreground" data-testid="cap-guard-readonly-notice">
              {t('readOnlyNotice')}
            </p>
          )}

          {visibleCandidates.length === 0 ? (
            <div
              role="status"
              className="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground"
              data-testid="cap-guard-no-match"
            >
              <p className="font-medium text-foreground">{t('search.noMatchTitle')}</p>
              <p className="mt-1">{t('search.noMatchHint')}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-3 h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2"
                onClick={handleClearFilters}
                data-testid="cap-guard-no-match-clear"
              >
                {t('search.clear')}
              </Button>
            </div>
          ) : (
          <ul className="space-y-2.5" data-testid="cap-guard-candidate-list">
            {visibleCandidates.map((candidate) => {
              const isAiClassification = candidate.classification.source === 'ai';
              const createdProposalId = resolvePendingProposalId(candidate);
              const docRef = formatCandidateDocumentRef(
                candidate,
                t('journalLineRef', { line: String(candidate.lineNo) }),
              );
              const legalExpanded = legalDrawer?.candidateKey === candidate.candidateKey;
              const reclassExpanded =
                reclassDrawer?.candidate.candidateKey === candidate.candidateKey;
              const verdictLabel = resolveVerdictLabel(candidate);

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
                          className="h-auto max-w-full whitespace-normal text-left leading-snug"
                        >
                          {resolveSeverityLabel(candidate.severity)}
                        </Badge>
                        <Badge
                          variant={verdictBadgeVariant(
                            candidate.classification.verdict,
                            isAiClassification,
                          )}
                          className="h-auto max-w-full whitespace-normal text-left leading-snug"
                          data-testid={`cap-guard-verdict-${candidate.candidateKey}`}
                          data-classification-source={candidate.classification.source}
                        >
                          {isAiClassification
                            ? t('lyVerdictTag', { verdict: verdictLabel })
                            : verdictLabel}
                        </Badge>
                        {candidate.classification.usefulLifeMonths !== null && (
                          <Badge
                            variant="outline"
                            className="h-auto max-w-full whitespace-normal text-left leading-snug tabular-nums"
                            data-testid={`cap-guard-months-${candidate.candidateKey}`}
                          >
                            {isGlobal
                              ? t('global.suggestedMonths', {
                                  months: String(candidate.classification.usefulLifeMonths),
                                })
                              : t('suggestedMonths', {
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
                        {formatMoney(candidate.netAmount, locale, bookCurrency)}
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
                    {isGlobal ? (
                      <Badge
                        variant="outline"
                        className="h-auto max-w-full whitespace-normal text-left leading-snug text-xs text-muted-foreground"
                        data-testid={`cap-guard-policy-ref-${candidate.candidateKey}`}
                      >
                        {candidate.kind === 'tscd_candidate'
                          ? t('global.policyRef.fixedAsset', {
                              standard: policyStandardLabel,
                              threshold: tscdThresholdText,
                            })
                          : t('global.policyRef.prepaid', {
                              standard: policyStandardLabel,
                              min: prepaidMinText,
                            })}
                      </Badge>
                    ) : (
                      <LegalCitationBadge
                        legalRefId={candidate.legalRefId}
                        asOfDate={candidate.entryDate}
                        compact
                        isOpen={legalExpanded}
                        drawerId={legalSheetId}
                        onOpen={(resolved, triggerEl) =>
                          openLegalSheet(
                            candidate.candidateKey,
                            resolved.citation.id,
                            candidate.entryDate,
                            triggerEl,
                          )
                        }
                        data-testid={`cap-guard-legal-btn-${candidate.candidateKey}`}
                      />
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
                          {effectiveCanReclassify && onOpenAssetPrefill && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2"
                              onClick={() => handleAssetHandoff(candidate, createdProposalId)}
                              data-testid={`cap-guard-row-handoff-${candidate.candidateKey}`}
                            >
                              {t('handoffToAssetRegister')}
                            </Button>
                          )}
                        </>
                      )}

                      {effectiveCanReclassify && !createdProposalId && (
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          aria-expanded={reclassExpanded}
                          aria-controls={reclassExpanded ? reclassSheetId : undefined}
                          className="h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2"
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
          )}

          {report.summary.truncated && (
            <p className="text-xs text-muted-foreground" data-testid="cap-guard-truncated-note">
              {t('truncatedNotice', { count: String(report.candidates.length) })}
            </p>
          )}
        </div>
      )}

      {/* Shared Offline Bitemporal Legal Citation Drawer */}
      <LegalArticleDrawer
        open={legalDrawer !== null}
        onClose={() => setLegalDrawer(null)}
        legalRefId={legalDrawer?.legalRefId ?? null}
        asOfDate={legalDrawer?.asOfDate ?? ''}
        drawerId={legalSheetId}
        finalFocus={() => (legalTriggerRef.current?.isConnected ? legalTriggerRef.current : true)}
        onSelectCitation={(nextId) =>
          setLegalDrawer((prev) => (prev ? { ...prev, legalRefId: nextId } : prev))
        }
        data-testid="cap-guard-legal-sheet"
      />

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
                className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                loading={requestMutation.isPending}
                disabled={
                  !effectiveCanReclassify ||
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
                  className="h-auto min-h-11 max-w-full whitespace-normal py-2"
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
                              {formatMoney(line.debit, locale, bookCurrency)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums text-foreground">
                              {formatMoney(line.credit, locale, bookCurrency)}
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
                              bookCurrency,
                            )}
                          </TableCell>
                          <TableCell className="text-right font-semibold tabular-nums text-foreground">
                            {formatMoney(
                              activeReclassTotals?.totalCredit ?? activeReclassProposal.amount,
                              locale,
                              bookCurrency,
                            )}
                          </TableCell>
                        </TableRow>
                      </TableFooter>
                    </Table>
                  </div>
                </div>

                {activeReclassProposal.roundedToWholeVnd && (
                  <p className="text-xs text-muted-foreground" data-testid="cap-guard-rounding-note">
                    {isGlobal || bookCurrency !== 'VND'
                      ? t('global.roundedToBookCurrencyNote', {
                          exact: formatMoney(reclassDrawer.candidate.netAmount, locale, bookCurrency),
                          rounded: formatMoney(activeReclassProposal.amount, locale, bookCurrency),
                          currency: bookCurrency,
                        })
                      : t('roundedToWholeVndNote', {
                          exact: formatMoney(reclassDrawer.candidate.netAmount, locale, bookCurrency),
                          rounded: formatMoney(activeReclassProposal.amount, locale, bookCurrency),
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
