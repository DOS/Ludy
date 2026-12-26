// SPDX-License-Identifier: AGPL-3.0-only
// The matches of an account's open bank lines for a month, in groups (#2385, #12641). The clean group, lines with
// exactly one exact candidate and no warning, supports per-line selective approval (Select All / Clear / per-row
// checkboxes with dynamic decimal.js total in the org's book currency): a voucher proposal per checked line through
// the same request as a single line, then one bulk approval with one step-up per batch, each voucher checked one by
// one by the server. Both Clean and Look rows display deterministic confidence badges, reason chips, and an expandable
// "Why Ly proposed this" evidence summary that works 100% with AI off. Look rows support all/medium/low confidence
// filtering. Nothing here decides a match or bypasses human approval; zero coworker chat UI (DESIGN.md 1.1 / #1210).
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BankMatchLine, ConfidenceTier, OpenBankingMatchHint } from '@ludy/kernel-contract';
import { highValueThresholdForCurrency } from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { BankCandidatesSentence } from './bank-candidates-sentence.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ConfidenceReasonChips, ConfidenceTierBadge } from './proposal-badges.tsx';
import { useChosenEntity } from './entity-switcher.tsx';
import { useMatchText } from './bank-match-text.ts';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText, LoadError, Spinner } from './ui.tsx';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import {
  LOOK_CONFIDENCE_FILTERS,
  bankMatchEvidenceOf,
  countLookByConfidence,
  filterLookByConfidence,
  needsSecondApprover,
  summarizeApproval,
  summarizeCleanSelection,
  toggleCleanLineSelection,
  voucherRequestOf,
  type LookConfidenceFilter,
} from '../lib/bank-groups.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { planBatches, sendBatches, type BulkBatch, type BulkProgress } from '../lib/review.ts';

interface Run {
  phase: 'requesting' | 'approving' | 'done';
  asked: number;
  // The proposals asked for, by line: what the bulk approval sends and what is reported by.
  proposals: Array<{ id: string; date: string; amount: string }>;
  askFailed: Array<{ date: string; message: string }>;
  batches: BulkBatch[];
  progress: BulkProgress;
  sending: boolean;
  stopped: boolean;
}

// The lines of the list that ask for a sentence: a model call costs, so the first few lines that need a look get one and the rest show as they did.
const LOOK_SENTENCES_MAX = 5;

const empty = (): BulkProgress => ({ results: [], next: 0, error: null });

export function BankMatchGroups({ slug, bankAccount, month, canApprove }: { slug: string; bankAccount: string; month: string; canApprove: boolean }) {
  const t = useTranslations('bank.match');
  const tConfidence = useTranslations('inbox.confidence');
  const say = useMatchText();
  const f = useFormat();
  const coworkerNames = useCoworkerNames();
  const financeName = coworkerNames.finance;
  const panelPrefix = useId();
  // The open lines of the entity chosen in the shell (#1280); each voucher goes to that entity's books.
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgCurrency = useOrgCurrency();
  // Fail-closed org slug guard: never display or submit stale cached org data or currency across an org switch.
  const orgSlug = org.data?.slug;
  const orgMatchesSlug = orgSlug === undefined || orgSlug === slug;
  const bookCurrency =
    orgMatchesSlug && org.data?.baseCurrency
      ? normalizeOrgCurrency(org.data.baseCurrency)
      : orgCurrency;

  const groups = useQuery({
    ...orpc.bank.matchGroups.queryOptions({
      input: { bankAccount, period: month, legalEntityId: entity.legalEntityId },
    }),
    enabled: entity.ready && orgMatchesSlug,
  });

  const [run, setRun] = useState<Run | null>(null);
  // null means all currently loaded Clean lines are selected by default; once toggled or cleared, holds explicit IDs.
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string> | null>(null);
  const [lookFilter, setLookFilter] = useState<LookConfidenceFilter>('all');
  const [expandedLineIds, setExpandedLineIds] = useState<ReadonlySet<string>>(() => new Set());

  // A second tap while the first is on its way starts nothing: the ref answers before the run has had time to show.
  const batchTap = useRef(false);
  const scopeKey = `${slug}:${entity.legalEntityId ?? ''}:${bankAccount}:${month}`;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;

  // Reset selective batch state, exception filter, expanded panels, and run status on org/entity/account/month switch.
  useEffect(() => {
    setSelectedIds(null);
    setLookFilter('all');
    setExpandedLineIds(new Set());
    setRun(null);
    batchTap.current = false;
  }, [slug, entity.legalEntityId, bankAccount, month]);

  const scopedData = orgMatchesSlug ? groups.data : undefined;
  const clean = useMemo(() => scopedData?.clean ?? [], [scopedData]);
  const look = useMemo(() => scopedData?.look ?? [], [scopedData]);
  const selection = useMemo(() => summarizeCleanSelection(clean, selectedIds), [clean, selectedIds]);
  const lookCounts = useMemo(() => countLookByConfidence(look), [look]);
  const filteredLook = useMemo(() => filterLookByConfidence(look, lookFilter), [look, lookFilter]);
  // Bound metered AI candidate sentences to the first LOOK_SENTENCES_MAX unfiltered Look lines regardless of active filter.
  const sentenceEligibleIds = useMemo(
    () => new Set(look.slice(0, LOOK_SENTENCES_MAX).map((item) => item.line.id)),
    [look],
  );

  const tierLabel = (tier: ConfidenceTier): string => {
    switch (tier) {
      case 'high':
        return tConfidence('tiers.high');
      case 'medium':
        return tConfidence('tiers.medium');
      case 'low':
        return tConfidence('tiers.low');
    }
  };

  const toggleEvidence = (lineId: string) => {
    setExpandedLineIds((prev) => {
      const next = new Set(prev);
      if (next.has(lineId)) next.delete(lineId);
      else next.add(lineId);
      return next;
    });
  };

  async function approve(current: Run, startedScope: string) {
    if (scopeRef.current !== startedScope) return;
    setRun({ ...current, phase: 'approving', sending: true, stopped: false, progress: { ...current.progress, error: null } });
    const progress = await sendBatches(
      current.batches,
      current.progress,
      (batch) => client.inbox.approveMany({ items: batch.items, idempotencyKey: batch.idempotencyKey }),
      (step) => {
        if (scopeRef.current !== startedScope) return;
        setRun((r) => (r ? { ...r, progress: step } : r));
      },
    );
    const finished = !progress.error;
    if (finished || progress.results.length > 0) {
      await queryClient.invalidateQueries();
    }
    if (scopeRef.current !== startedScope) return;
    setRun((r) => (r ? { ...r, progress, sending: false, phase: finished ? 'done' : 'approving' } : r));
  }

  async function start(list: readonly BankMatchLine[]) {
    if (!orgMatchesSlug || list.length === 0) return;
    const startedScope = scopeRef.current;
    const state: Run = { phase: 'requesting', asked: 0, proposals: [], askFailed: [], batches: [], progress: empty(), sending: true, stopped: false };
    setRun({ ...state });
    for (const item of list) {
      if (scopeRef.current !== startedScope) break;
      const input = voucherRequestOf(item, entity.legalEntityId);
      if (!input) continue;
      try {
        const asked = await client.inbox.request({ command: 'finance.voucher.record', idempotencyKey: crypto.randomUUID(), input });
        state.asked += 1;
        state.proposals.push({ id: asked.proposalId, date: item.line.date, amount: item.line.amount });
      } catch (error) {
        state.askFailed.push({ date: item.line.date, message: errorMessage(error) });
      }
      if (scopeRef.current !== startedScope) break;
      setRun({ ...state, proposals: [...state.proposals], askFailed: [...state.askFailed] });
    }
    if (state.proposals.length > 0 || state.askFailed.length > 0) {
      await queryClient.invalidateQueries();
    }
    if (scopeRef.current !== startedScope) return;
    if (!canApprove || state.proposals.length === 0) {
      setRun({ ...state, phase: 'done', sending: false });
      return;
    }
    // A fresh proposal is at revision 1; the server checks each one again as if it were approved alone.
    const batches = planBatches(state.proposals.map((p) => ({ id: p.id, revision: 1 })));
    await approve({ ...state, batches, proposals: [...state.proposals], askFailed: [...state.askFailed] }, startedScope);
  }

  const stop = () => setRun((r) => (r ? { ...r, stopped: true, sending: false, phase: 'done', progress: { ...r.progress, error: null } } : r));

  if (!orgMatchesSlug) return null;

  if (run) {
    const summary = summarizeApproval(run.progress.results);
    const error = run.phase === 'approving' && !run.sending && !run.stopped ? run.progress.error : null;
    const notSent = run.phase === 'done' && canApprove ? run.proposals.length - run.progress.results.length : 0;
    return (
      <>
        <Alert className="mb-4" data-testid="match-run">
          <AlertDescription>
            {run.sending ? <Spinner className="mr-2 inline-block text-current" /> : null}
            {run.phase === 'requesting' && t('asking', { done: run.asked })}
            {run.phase === 'approving' && run.sending && t('approving', { done: Math.min(run.progress.next + 1, run.batches.length), total: run.batches.length })}
            {run.phase === 'done' && (
              <>
                <span data-testid="match-summary">{canApprove ? t('doneApproved', { asked: run.asked, approved: summary.approved }) : t('doneAsked', { asked: run.asked })}</span>
                {summary.refused.length > 0 && (
                  <>
                    {needsSecondApprover(summary) && <span className="block text-warning">{t('secondApprover')}</span>}
                    <span className="block text-destructive">{t('refused', { count: summary.refused.length })}</span>
                    <ul className="list-disc pl-5 text-sm text-muted-foreground">
                      {summary.refused.map((r) => (
                        <li key={r.id}>
                          <Link to="/$slug/inbox/$id" params={{ slug, id: r.id }} className="text-link hover:underline">
                            {t('proposal')}
                          </Link>
                          {': '}
                          {/* A voucher with a warning of its own is never approved in a batch (#2419). */}
                          {r.code === 'BULK_NOT_ALLOWED' ? t('aloneOnly') : errorMessage({ code: r.code, data: r.rule ? { rule: r.rule } : undefined })}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {notSent > 0 && <span className="block text-warning">{t('notSent', { count: notSent })}</span>}
                {run.askFailed.map((failure, i) => (
                  <span key={i} className="block text-destructive">
                    {t('askFailed', { date: f.date(failure.date), message: failure.message })}
                  </span>
                ))}
                <Button type="button" variant="link" size="sm" className="ml-2 h-auto min-h-11 p-0 text-link underline" onClick={() => setRun(null)}>
                  {t('close')}
                </Button>
              </>
            )}
          </AlertDescription>
        </Alert>
        {error !== null && isStepUpRequired(error) && (
          <div className="mb-4">
            <StepUpPrompt action={t('stepUp', { count: run.proposals.length - run.progress.results.length })} onVerified={() => void approve(run, scopeRef.current)} onCancel={stop} />
          </div>
        )}
        {error !== null && !isStepUpRequired(error) && (
          <div className="mb-4 space-y-2">
            <ErrorText>{errorMessage(error)}</ErrorText>
            <div className="flex gap-2">
              <Button type="button" className="min-h-11" onClick={() => void approve(run, scopeRef.current)}>{t('retry')}</Button>
              <Button type="button" className="min-h-11" variant="ghost" onClick={stop}>
                {t('dismiss')}
              </Button>
            </div>
          </div>
        )}
      </>
    );
  }

  if (groups.isLoading) return null;
  if (groups.error && !groups.data) return <LoadError error={groups.error} refetch={groups.refetch} isFetching={groups.isFetching} />;
  // The notice that only the first lines were read stands on its own when those lines gave nothing to show (#8167): hiding it would read as "nothing to match" while the period holds more.
  if (clean.length === 0 && look.length === 0 && !scopedData?.more) return null;

  const whyProposedLabel = t('whyProposed', { name: financeName });
  const selectAllLabel = t('selectAll');
  const clearLabel = t('clearSelection');
  const selectedTotalFormatted = f.money(selection.selectedTotal, bookCurrency);

  const openBankingLabel = (hint: OpenBankingMatchHint): string => {
    const ruleLabel = t(`openBankingRules.${hint.rule}`);
    if (!hint.provider) return t('openBankingBadgeNoProvider', { rule: ruleLabel });
    return t('openBankingBadge', {
      provider: t(`openBankingProviders.${hint.provider}`),
      rule: ruleLabel,
    });
  };

  const renderEvidencePanel = (item: BankMatchLine, panelId: string) => {
    const evidence = bankMatchEvidenceOf(item);
    const ruleText = item.suggested
      ? say.reason({ reason: item.suggested.reason, invoice: item.suggested.invoice })
      : item.why
        ? say.look(item.why)
        : say.reason({});
    const refs = [...new Set([evidence.invoiceRef, evidence.voucherRef].filter((v): v is string => Boolean(v)))];
    const scoreDisplay =
      item.confidenceTier && evidence.confidenceScorePercent && item.confidenceScore
        ? t('evidenceScoreValue', {
            tier: tierLabel(item.confidenceTier),
            percent: evidence.confidenceScorePercent,
            score: item.confidenceScore,
          })
        : t('evidenceUnavailable');
    return (
      <div
        id={panelId}
        className="mt-1.5 rounded-md border border-border bg-muted/40 p-2.5 text-xs text-foreground"
        data-testid={`match-evidence-panel-${item.line.id}`}
        data-evidence-group={item.group}
      >
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
          <div>
            <dt className="font-medium text-subtle-foreground">{t('evidenceRule')}</dt>
            <dd className="text-foreground">{ruleText}</dd>
          </div>
          {item.openBankingHint && (
            <div>
              <dt className="font-medium text-subtle-foreground">{t('evidenceOpenBanking')}</dt>
              <dd className="text-foreground" data-testid={`match-evidence-open-banking-${item.line.id}`}>
                {openBankingLabel(item.openBankingHint)} ({item.openBankingHint.currency})
              </dd>
            </div>
          )}
          <div>
            <dt className="font-medium text-subtle-foreground">{t('evidenceRef')}</dt>
            <dd className="font-mono text-foreground">{refs.length > 0 ? refs.join(' · ') : t('evidenceNone')}</dd>
          </div>
          {evidence.bankRef && (
            <div>
              <dt className="font-medium text-subtle-foreground">{t('evidenceBankRef')}</dt>
              <dd className="font-mono text-foreground">{evidence.bankRef}</dd>
            </div>
          )}
          {evidence.counterAccount && (
            <div>
              <dt className="font-medium text-subtle-foreground">{t('evidenceCounterAccount')}</dt>
              <dd className="font-mono text-foreground">{evidence.counterAccount}</dd>
            </div>
          )}
          <div>
            <dt className="font-medium text-subtle-foreground">{t('evidenceScore')}</dt>
            <dd className="tabular-nums text-foreground">{scoreDisplay}</dd>
          </div>
          <div>
            <dt className="font-medium text-subtle-foreground">{t('evidenceOverride')}</dt>
            <dd className="text-foreground">
              {evidence.hasOverrideHistory ? t('evidenceOverrideFlagged') : t('evidenceOverrideNone')}
            </dd>
          </div>
          {evidence.candidateCount > 1 && (
            <div>
              <dt className="font-medium text-subtle-foreground">{t('evidenceCandidates')}</dt>
              <dd className="tabular-nums text-foreground">{f.number(evidence.candidateCount)}</dd>
            </div>
          )}
          {evidence.hasHighValueCap && (
            <div className="sm:col-span-2">
              <dt className="font-medium text-subtle-foreground">{t('evidenceHighValue')}</dt>
              <dd className="text-foreground">
                {t('evidenceHighValueDetail', {
                  threshold: f.money(highValueThresholdForCurrency(bookCurrency), bookCurrency),
                })}
              </dd>
            </div>
          )}
        </dl>
        <p className="mt-2 text-subtle-foreground">{t('evidenceDeterministicNote')}</p>
      </div>
    );
  };

  return (
    <Card className="mb-4 space-y-3 p-4" data-testid="match-groups">
      {clean.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{t('cleanTitle', { count: clean.length })}</p>
              <p className="text-xs text-subtle-foreground">{canApprove ? t('cleanHintApprove') : t('cleanHintAsk')}</p>
            </div>
            <ConfirmDialog
              disabled={selection.noneSelected}
              title={
                canApprove
                  ? t('cleanConfirm.titleApprove', { count: selection.selectedCount })
                  : t('cleanConfirm.titleAsk', { count: selection.selectedCount })
              }
              description={`${
                canApprove
                  ? t('cleanConfirm.descriptionApprove', { count: selection.selectedCount, total: selectedTotalFormatted })
                  : t('cleanConfirm.descriptionAsk', { count: selection.selectedCount, total: selectedTotalFormatted })
              }${scopedData?.more ? ` ${t('cleanConfirm.more')}` : ''}`}
              confirm={canApprove ? t('cleanConfirm.yesApprove') : t('cleanConfirm.yesAsk')}
              cancel={t('cleanConfirm.keep')}
              render={
                <Button
                  type="button"
                  className="min-h-11"
                  disabled={selection.noneSelected}
                  data-testid="match-clean-action"
                />
              }
              onConfirm={() => {
                if (!orgMatchesSlug || selection.selected.length === 0 || batchTap.current) return;
                const startedScope = scopeRef.current;
                batchTap.current = true;
                void start(selection.selected).finally(() => {
                  if (scopeRef.current === startedScope) batchTap.current = false;
                });
              }}
            >
              {canApprove
                ? t('cleanApprove', { count: selection.selectedCount })
                : t('cleanAsk', { count: selection.selectedCount })}
            </ConfirmDialog>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-1.5 text-xs">
            <p
              className="font-medium tabular-nums text-foreground"
              role="status"
              aria-live="polite"
              data-testid="match-clean-selection-summary"
            >
              {t('selectedSummary', {
                selected: selection.selectedCount,
                total: selection.totalCount,
                amount: selectedTotalFormatted,
              })}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={selection.allSelected}
                aria-label={t('selectAllAria', { label: selectAllLabel, count: clean.length })}
                data-testid="match-clean-select-all"
                onClick={() => setSelectedIds(null)}
              >
                {selectAllLabel}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11"
                disabled={selection.noneSelected}
                aria-label={t('clearSelectionAria', { label: clearLabel, count: selection.selectedCount })}
                data-testid="match-clean-clear"
                onClick={() => setSelectedIds(new Set())}
              >
                {clearLabel}
              </Button>
            </div>
          </div>
          <ul className="space-y-1.5 text-xs text-muted-foreground" aria-label={t('cleanTitle', { count: clean.length })}>
            {clean.map((item) => {
              const absAmount = item.line.amount.replace(/^-/, '');
              const formattedAmount = f.money(absAmount, bookCurrency);
              const formattedDate = f.date(item.line.date);
              const why = say.reason({ reason: item.suggested?.reason, invoice: item.suggested?.invoice });
              const checked = selectedIds === null || selectedIds.has(item.line.id);
              const isExpanded = expandedLineIds.has(item.line.id);
              const panelId = `${panelPrefix}-clean-${item.line.id}`;
              return (
                <li key={item.line.id} className="space-y-1" data-testid="match-clean-line">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <label className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center">
                      <Checkbox
                        checked={checked}
                        aria-label={t('selectLineAria', { date: formattedDate, amount: formattedAmount })}
                        data-testid={`match-clean-checkbox-${item.line.id}`}
                        onCheckedChange={(nextChecked) => {
                          setSelectedIds((prev) =>
                            toggleCleanLineSelection(clean, prev, item.line.id, nextChecked === true),
                          );
                        }}
                      />
                    </label>
                    <span className="tabular-nums">
                      {formattedDate} {formattedAmount}
                      {item.suggested ? `, ${item.suggested.party.name}` : ''}: {why}
                    </span>
                    {item.confidenceTier && (
                      <ConfidenceTierBadge
                        tier={item.confidenceTier}
                        score={item.confidenceScore}
                      />
                    )}
                    {item.openBankingHint && (
                      <Badge
                        variant="outline"
                        className="max-w-full whitespace-normal text-left"
                        data-testid={`open-banking-hint-${item.openBankingHint.rule}`}
                      >
                        {openBankingLabel(item.openBankingHint)}
                      </Badge>
                    )}
                    <ConfidenceReasonChips reasons={item.confidenceReasons} bookCurrency={bookCurrency} />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-auto min-h-11 px-2 text-xs text-link underline-offset-2 hover:underline"
                      aria-expanded={isExpanded}
                      aria-controls={isExpanded ? panelId : undefined}
                      aria-label={t('whyProposedFor', {
                        label: whyProposedLabel,
                        date: formattedDate,
                        amount: formattedAmount,
                      })}
                      data-testid={`match-evidence-toggle-${item.line.id}`}
                      onClick={() => toggleEvidence(item.line.id)}
                    >
                      {whyProposedLabel}
                    </Button>
                  </div>
                  {isExpanded && renderEvidencePanel(item, panelId)}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {look.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">{t('lookTitle', { count: look.length })}</p>
            <div
              role="group"
              aria-label={t('lookFilterLabel')}
              className="flex flex-wrap items-center gap-1.5"
              data-testid="match-look-filter-group"
            >
              {LOOK_CONFIDENCE_FILTERS.map((filter) => {
                const active = lookFilter === filter;
                const label =
                  filter === 'all'
                    ? t('lookFilterAll', { count: lookCounts.all })
                    : filter === 'medium'
                      ? t('lookFilterMedium', { count: lookCounts.medium })
                      : t('lookFilterLow', { count: lookCounts.low });
                return (
                  <Button
                    key={filter}
                    type="button"
                    size="sm"
                    variant={active ? 'default' : 'outline'}
                    className="min-h-11 text-xs"
                    aria-pressed={active}
                    data-testid={`match-look-filter-${filter}`}
                    onClick={() => setLookFilter(filter)}
                  >
                    {label}
                  </Button>
                );
              })}
            </div>
          </div>
          {filteredLook.length === 0 ? (
            <p className="text-xs text-subtle-foreground" role="status" data-testid="match-look-filter-empty">
              {t('lookFilterEmpty')}
            </p>
          ) : (
            <ul className="space-y-1.5 text-xs text-muted-foreground" aria-label={t('lookTitle', { count: look.length })}>
              {filteredLook.map((item) => {
                const absAmount = item.line.amount.replace(/^-/, '');
                const formattedAmount = f.money(absAmount, bookCurrency);
                const formattedDate = f.date(item.line.date);
                const isExpanded = expandedLineIds.has(item.line.id);
                const panelId = `${panelPrefix}-look-${item.line.id}`;
                return (
                  <li key={item.line.id} className="space-y-1" data-testid="match-look-line">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="tabular-nums">
                        {formattedDate} {formattedAmount}: {item.why ? say.look(item.why) : ''}
                      </span>
                      {item.confidenceTier && (
                        <ConfidenceTierBadge
                          tier={item.confidenceTier}
                          score={item.confidenceScore}
                        />
                      )}
                      {item.openBankingHint && (
                        <Badge
                          variant="outline"
                          className="max-w-full whitespace-normal text-left"
                          data-testid={`open-banking-hint-${item.openBankingHint.rule}`}
                        >
                          {openBankingLabel(item.openBankingHint)}
                        </Badge>
                      )}
                      <ConfidenceReasonChips reasons={item.confidenceReasons} bookCurrency={bookCurrency} />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-auto min-h-11 px-2 text-xs text-link underline-offset-2 hover:underline"
                        aria-expanded={isExpanded}
                        aria-controls={isExpanded ? panelId : undefined}
                        aria-label={t('whyProposedFor', {
                          label: whyProposedLabel,
                          date: formattedDate,
                          amount: formattedAmount,
                        })}
                        data-testid={`match-evidence-toggle-${item.line.id}`}
                        onClick={() => toggleEvidence(item.line.id)}
                      >
                        {whyProposedLabel}
                      </Button>
                    </div>
                    {isExpanded && renderEvidencePanel(item, panelId)}
                    {sentenceEligibleIds.has(item.line.id) &&
                      item.candidates.length > 0 &&
                      (item.candidates.length > 1 || !item.suggested) && (
                        <BankCandidatesSentence bankLineId={item.line.id} />
                      )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {scopedData?.more && (
        <p className="text-xs text-warning" role="status" data-testid="match-more">
          {t('more')}
        </p>
      )}
    </Card>
  );
}
