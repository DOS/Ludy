// SPDX-License-Identifier: AGPL-3.0-only
// Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363): CPA/ROAS optimization loop, creative fatigue
// detection, and 1-tap human-in-the-loop VND proposals inside Marketing Ads.
//
// Design & security guardrails:
// - Semantic tokens only (zero raw colors), Light/Dark + 1440px/375px responsive, 44px TOUCH_BUTTON targets.
// - Owner Decision A2: Evaluation runs safely via Runtime.execute(); every live spend/pause/scale/rotate
//   mutation submits a human approval proposal to Inbox (AI never auto-spends or mutates live ads).
// - DESIGN.md 1.1: autonomous coworker surface only (zero "Hỏi Uy" buttons or separate coworker chat drawers).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  AdAccountView,
  AdsOptimizationActionKind,
  AdsOptimizationAiState,
  AdsOptimizationEvaluationView,
  AdsOptimizationProposal,
  AdsOptimizationReasonCode,
  AdsOptimizationSubmitBlockedReason,
  AdsOptimizationWindowDays,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { keyFor, type KeyHolder } from '../lib/ads.ts';
import {
  actionKindBadgeVariant,
  aiStateBadgeVariant,
  defaultGuardrailsForm,
  fatigueBadgeVariant,
  guardrailsToForm,
  parseGuardrailsForm,
  proposalHasPendingInbox,
  type AdsOptimizationGuardrailsForm,
  type GuardrailsFormValidationError,
} from '../lib/ads-optimization.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { CoworkerAttribution } from './proposal-surface.tsx';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';

type AdsTranslator = ReturnType<typeof useTranslations<'ads'>>;

function aiStateLabel(state: AdsOptimizationAiState, name: string, t: AdsTranslator): string {
  switch (state) {
    case 'ok':
      return t('optimization.aiState.ok', { name });
    case 'ai_off':
      return t('optimization.aiState.ai_off');
    case 'paused':
      return t('optimization.aiState.paused');
    case 'budget':
      return t('optimization.aiState.budget');
    case 'busy':
      return t('optimization.aiState.busy');
    case 'refused':
      return t('optimization.aiState.refused');
    case 'deterministic':
      return t('optimization.aiState.deterministic');
  }
}

function actionLabel(kind: AdsOptimizationActionKind, t: AdsTranslator): string {
  switch (kind) {
    case 'pause_bleeder':
      return t('optimization.action.pause_bleeder');
    case 'lower_budget':
      return t('optimization.action.lower_budget');
    case 'scale_winner':
      return t('optimization.action.scale_winner');
    case 'rotate_creative':
      return t('optimization.action.rotate_creative');
  }
}

function reasonLabel(code: AdsOptimizationReasonCode, t: AdsTranslator): string {
  switch (code) {
    case 'zero_result_bleeder':
      return t('optimization.reason.zero_result_bleeder');
    case 'cpa_over_guardrail':
      return t('optimization.reason.cpa_over_guardrail');
    case 'roas_below_guardrail':
      return t('optimization.reason.roas_below_guardrail');
    case 'creative_fatigue_ctr_drop':
      return t('optimization.reason.creative_fatigue_ctr_drop');
    case 'creative_fatigue_high_frequency':
      return t('optimization.reason.creative_fatigue_high_frequency');
    case 'creative_fatigue_combined':
      return t('optimization.reason.creative_fatigue_combined');
    case 'winner_cpa_efficiency':
      return t('optimization.reason.winner_cpa_efficiency');
    case 'winner_roas_efficiency':
      return t('optimization.reason.winner_roas_efficiency');
  }
}

function blockedReasonLabel(reason: AdsOptimizationSubmitBlockedReason, t: AdsTranslator): string {
  switch (reason) {
    case 'unmanaged_launch':
      return t('optimization.blocked.unmanaged_launch');
    case 'missing_destination_url':
      return t('optimization.blocked.missing_destination_url');
    case 'write_disabled':
      return t('optimization.blocked.write_disabled');
    case 'account_write_disabled':
      return t('optimization.blocked.account_write_disabled');
    case 'launches_blocked':
      return t('optimization.blocked.launches_blocked');
    case 'no_manageable_object':
      return t('optimization.blocked.no_manageable_object');
    case 'cap_exceeded':
      return t('optimization.blocked.cap_exceeded');
    case 'pending_proposal':
      return t('optimization.blocked.pending_proposal');
  }
}

function validationErrorText(field: GuardrailsFormValidationError, t: AdsTranslator): string {
  if (field === 'scaleRoasOrder') return t('optimization.guardrails.scaleRoasOrderError');
  return t('optimization.guardrails.invalidValue');
}

export function AdsOptimizationPanel({
  account,
  aiOn,
  canManage,
}: {
  account: AdAccountView;
  aiOn: boolean;
  canManage: boolean;
}) {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('ads');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const coworkers = useCoworkerNames();
  const headingId = useId();
  const currency = account.currency ?? 'VND';

  const stateQuery = useQuery(
    orpc.ads.optimizationState.queryOptions({ input: { adAccountId: account.id } }),
  );

  const [windowDays, setWindowDays] = useState<AdsOptimizationWindowDays>(7);
  const [showGuardrails, setShowGuardrails] = useState(false);
  const [guardrailsForm, setGuardrailsForm] = useState<AdsOptimizationGuardrailsForm>(() => defaultGuardrailsForm());
  const [guardrailsError, setGuardrailsError] = useState<string | null>(null);
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [ephemeralSnapshot, setEphemeralSnapshot] = useState<AdsOptimizationEvaluationView | null>(null);

  const evalKeyRef = useRef<KeyHolder | null>(null);
  const saveGuardrailsKeyRef = useRef<KeyHolder | null>(null);
  const resetGuardrailsKeyRef = useRef<KeyHolder | null>(null);
  const submitKeysRef = useRef<Map<string, KeyHolder>>(new Map());
  const hydratedAccountRef = useRef<string | null>(null);
  const hydratedGuardrailsAtRef = useRef<string | null>(null);

  useEffect(() => {
    const data = stateQuery.data;
    if (!data) return;
    const acctChanged = hydratedAccountRef.current !== data.adAccountId;
    const guardrailsChanged = hydratedGuardrailsAtRef.current !== data.guardrails.updatedAt;
    if (acctChanged) {
      hydratedAccountRef.current = data.adAccountId;
      hydratedGuardrailsAtRef.current = data.guardrails.updatedAt;
      setWindowDays(data.snapshot?.windowDays ?? data.guardrails.effective.evaluationWindowDays);
      setGuardrailsForm(guardrailsToForm(data.guardrails.effective));
      setEphemeralSnapshot(null);
      evalKeyRef.current = null;
      saveGuardrailsKeyRef.current = null;
      resetGuardrailsKeyRef.current = null;
      submitKeysRef.current.clear();
    } else if (guardrailsChanged && !showGuardrails) {
      hydratedGuardrailsAtRef.current = data.guardrails.updatedAt;
      setGuardrailsForm(guardrailsToForm(data.guardrails.effective));
    }
  }, [stateQuery.data, showGuardrails]);

  const invalidate = async () => {
    await queryClient.invalidateQueries({
      queryKey: orpc.ads.optimizationState.queryKey({ input: { adAccountId: account.id } }),
    });
  };

  const evaluateMutation = useMutation({
    mutationFn: (mode: 'auto' | 'deterministic') => {
      const lang = locale === 'en' ? 'en' : 'vi';
      const sig = `eval:${account.id}:${windowDays}:${mode}:${lang}`;
      const held = keyFor(evalKeyRef.current, sig);
      evalKeyRef.current = held;
      return orpc.ads.optimizationEvaluate.call({
        adAccountId: account.id,
        windowDays,
        mode,
        language: lang,
        idempotencyKey: held.key,
      });
    },
    onSuccess: async (result) => {
      evalKeyRef.current = null;
      if (stateQuery.data?.canManage === false) {
        setEphemeralSnapshot(result);
      } else {
        setEphemeralSnapshot(null);
        await invalidate();
      }
      toast(t('optimization.evaluateSuccess'), 'success');
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const saveGuardrailsMutation = useMutation({
    mutationFn: (payload: ReturnType<typeof parseGuardrailsForm> & { ok: true }) => {
      const sig = `save:${account.id}:${JSON.stringify(payload.value)}`;
      const held = keyFor(saveGuardrailsKeyRef.current, sig);
      saveGuardrailsKeyRef.current = held;
      return orpc.ads.optimizationGuardrailsSet.call({
        adAccountId: account.id,
        ...payload.value,
        idempotencyKey: held.key,
      });
    },
    onSuccess: async () => {
      saveGuardrailsKeyRef.current = null;
      setGuardrailsError(null);
      setShowGuardrails(false);
      await invalidate();
      toast(t('optimization.guardrails.saved'), 'success');
    },
    onError: (err) => {
      setGuardrailsError(errorMessage(err));
    },
  });

  const resetGuardrailsMutation = useMutation({
    mutationFn: () => {
      const sig = `reset:${account.id}`;
      const held = keyFor(resetGuardrailsKeyRef.current, sig);
      resetGuardrailsKeyRef.current = held;
      return orpc.ads.optimizationGuardrailsSet.call({
        adAccountId: account.id,
        targetCpaVnd: null,
        cpaAlertMultiplier: null,
        minRoas: null,
        maxZeroResultSpendVnd: null,
        scaleWinnerRoas: null,
        maxScaleStepPct: null,
        minResultsForScale: null,
        fatigueCtrDropPct: null,
        fatigueFrequencyThreshold: null,
        fatigueMinImpressions: null,
        evaluationWindowDays: null,
        idempotencyKey: held.key,
      });
    },
    onSuccess: async () => {
      resetGuardrailsKeyRef.current = null;
      setGuardrailsError(null);
      setGuardrailsForm(defaultGuardrailsForm());
      await invalidate();
      toast(t('optimization.guardrails.resetDone'), 'success');
    },
    onError: (err) => {
      setGuardrailsError(errorMessage(err));
    },
  });

  const submitProposalMutation = useMutation({
    mutationFn: (proposal: AdsOptimizationProposal) => {
      const sig = `submit:${account.id}:${proposal.proposalKey}`;
      const held = keyFor(submitKeysRef.current.get(proposal.proposalKey) ?? null, sig);
      submitKeysRef.current.set(proposal.proposalKey, held);
      setSubmittingKey(proposal.proposalKey);
      return orpc.ads.optimizationSubmitProposal.call({
        adAccountId: account.id,
        proposalKey: proposal.proposalKey,
        idempotencyKey: held.key,
      });
    },
    onSuccess: async (res) => {
      submitKeysRef.current.delete(res.proposalKey);
      setSubmittingKey(null);
      await invalidate();
      await queryClient.invalidateQueries({ queryKey: orpc.ads.campaignDrafts.queryKey({ input: {} }) });
      toast(
        res.status === 'already_pending'
          ? t('optimization.submitAlreadyPending')
          : t('optimization.submitSuccess'),
        'success',
      );
    },
    onError: (err) => {
      setSubmittingKey(null);
      toast(errorMessage(err), 'error');
    },
  });

  const onSaveGuardrails = (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseGuardrailsForm(guardrailsForm);
    if (!parsed.ok) {
      setGuardrailsError(validationErrorText(parsed.field, t));
      return;
    }
    setGuardrailsError(null);
    saveGuardrailsMutation.mutate(parsed);
  };

  const state = stateQuery.data;
  const snapshot = ephemeralSnapshot ?? state?.snapshot ?? null;

  return (
    <section
      className="space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5"
      aria-labelledby={headingId}
      data-testid="ads-optimization-panel"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className="text-base font-semibold text-foreground">
              {t('optimization.title')}
            </h2>
            <Badge variant={aiOn && !state?.aiPaused ? 'proposal' : 'outline'}>
              {aiOn && !state?.aiPaused
                ? t('optimization.modeBadgeAi', { name: coworkers.marketing })
                : t('optimization.modeBadgeManual')}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">{t('optimization.subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor={`${headingId}-window`}>
            {t('optimization.windowLabel')}
          </label>
          <NativeSelect
            id={`${headingId}-window`}
            className="h-11 min-w-[7.5rem]"
            value={String(windowDays)}
            onChange={(e) => {
              setWindowDays(e.target.value === '14' ? 14 : 7);
              setEphemeralSnapshot(null);
            }}
            aria-label={t('optimization.windowLabel')}
          >
            <NativeSelectOption value="7">{t('optimization.window7d')}</NativeSelectOption>
            <NativeSelectOption value="14">{t('optimization.window14d')}</NativeSelectOption>
          </NativeSelect>

          {canManage && (
            <Button
              type="button"
              variant="outline"
              className={TOUCH_BUTTON}
              onClick={() => setShowGuardrails((v) => !v)}
              aria-expanded={showGuardrails}
            >
              {showGuardrails ? t('optimization.guardrails.hide') : t('optimization.guardrails.configure')}
            </Button>
          )}

          <Button
            type="button"
            className={TOUCH_BUTTON}
            disabled={evaluateMutation.isPending}
            onClick={() => evaluateMutation.mutate(aiOn && !state?.aiPaused ? 'auto' : 'deterministic')}
            data-testid="ads-optimization-evaluate-btn"
          >
            {evaluateMutation.isPending ? t('optimization.evaluating') : t('optimization.evaluateNow')}
          </Button>
        </div>
      </div>

      {(!aiOn || state?.aiPaused) && (
        <Alert role="status">
          <p className="text-sm">
            {state?.aiPaused ? t('optimization.aiPausedNote') : t('optimization.aiOffNote')}
          </p>
        </Alert>
      )}

      {showGuardrails && canManage && (
        <Card className="space-y-4 border-border bg-muted/40 p-4">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground">{t('optimization.guardrails.title')}</h3>
            <p className="text-xs text-muted-foreground">{t('optimization.guardrails.hint')}</p>
            {currency.toUpperCase() !== 'VND' && (
              <p className="text-xs text-muted-foreground">{t('optimization.guardrails.vndOnlyHint')}</p>
            )}
          </div>
          <form onSubmit={onSaveGuardrails} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Field label={t('optimization.guardrails.targetCpa', { currency: 'VND' })}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="decimal"
                    disabled={currency.toUpperCase() !== 'VND'}
                    value={guardrailsForm.targetCpaVnd}
                    onChange={(e) => setGuardrailsForm((prev) => ({ ...prev, targetCpaVnd: e.target.value }))}
                  />
                )}
              </Field>
              <Field label={t('optimization.guardrails.cpaMultiplier')}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="decimal"
                    value={guardrailsForm.cpaAlertMultiplier}
                    onChange={(e) => setGuardrailsForm((prev) => ({ ...prev, cpaAlertMultiplier: e.target.value }))}
                  />
                )}
              </Field>
              <Field label={t('optimization.guardrails.maxZeroResultSpend', { currency: 'VND' })}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="decimal"
                    disabled={currency.toUpperCase() !== 'VND'}
                    value={guardrailsForm.maxZeroResultSpendVnd}
                    onChange={(e) =>
                      setGuardrailsForm((prev) => ({ ...prev, maxZeroResultSpendVnd: e.target.value }))
                    }
                  />
                )}
              </Field>
              <Field label={t('optimization.guardrails.minRoas')}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="decimal"
                    value={guardrailsForm.minRoas}
                    onChange={(e) => setGuardrailsForm((prev) => ({ ...prev, minRoas: e.target.value }))}
                  />
                )}
              </Field>
              <Field label={t('optimization.guardrails.scaleWinnerRoas')}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="decimal"
                    value={guardrailsForm.scaleWinnerRoas}
                    onChange={(e) => setGuardrailsForm((prev) => ({ ...prev, scaleWinnerRoas: e.target.value }))}
                  />
                )}
              </Field>
              <Field label={t('optimization.guardrails.maxScaleStepPct')}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="decimal"
                    value={guardrailsForm.maxScaleStepPct}
                    onChange={(e) => setGuardrailsForm((prev) => ({ ...prev, maxScaleStepPct: e.target.value }))}
                  />
                )}
              </Field>
              <Field label={t('optimization.guardrails.fatigueCtrDropPct')}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="decimal"
                    value={guardrailsForm.fatigueCtrDropPct}
                    onChange={(e) => setGuardrailsForm((prev) => ({ ...prev, fatigueCtrDropPct: e.target.value }))}
                  />
                )}
              </Field>
              <Field label={t('optimization.guardrails.fatigueFrequency')}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="decimal"
                    value={guardrailsForm.fatigueFrequencyThreshold}
                    onChange={(e) =>
                      setGuardrailsForm((prev) => ({ ...prev, fatigueFrequencyThreshold: e.target.value }))
                    }
                  />
                )}
              </Field>
              <Field label={t('optimization.guardrails.fatigueMinImpressions')}>
                {(control) => (
                  <Input
                    {...control}
                    inputMode="numeric"
                    value={guardrailsForm.fatigueMinImpressions}
                    onChange={(e) =>
                      setGuardrailsForm((prev) => ({ ...prev, fatigueMinImpressions: e.target.value }))
                    }
                  />
                )}
              </Field>
            </div>
            {guardrailsError && <ErrorText>{guardrailsError}</ErrorText>}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" className={TOUCH_BUTTON} disabled={saveGuardrailsMutation.isPending}>
                {saveGuardrailsMutation.isPending
                  ? t('optimization.guardrails.saving')
                  : t('optimization.guardrails.save')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className={TOUCH_BUTTON}
                disabled={resetGuardrailsMutation.isPending}
                onClick={() => resetGuardrailsMutation.mutate()}
              >
                {t('optimization.guardrails.reset')}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {stateQuery.error ? (
        <ErrorText>{errorMessage(stateQuery.error)}</ErrorText>
      ) : stateQuery.isPending ? (
        <CardSkeleton />
      ) : !snapshot ? (
        <Empty compact title={t('optimization.emptySnapshot')} />
      ) : (
        <div className="space-y-4">
          <div className="rounded-lg border border-border bg-muted/30 p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <CoworkerAttribution
                  coworker="marketing"
                  title={aiStateLabel(snapshot.aiState, coworkers.marketing, t)}
                  titleAs="span"
                />
                <Badge variant={aiStateBadgeVariant(snapshot.aiState)}>
                  {t('optimization.windowRange', { from: snapshot.windowFrom, to: snapshot.windowTo })}
                </Badge>
              </div>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('optimization.humanGateNotice')}
              </span>
            </div>
            <p className="text-sm text-foreground">{snapshot.uySummary}</p>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Card className="p-3 space-y-1">
              <p className="text-xs text-muted-foreground">{t('optimization.kpi.windowSpend')}</p>
              <p className="text-base font-semibold text-foreground tabular-nums">
                {f.money(snapshot.summary.totalWindowSpend, snapshot.currency ?? currency)}
              </p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('optimization.kpi.campaignsCount', { count: String(snapshot.summary.campaignsEvaluated) })}
              </p>
            </Card>
            <Card className="p-3 space-y-1">
              <p className="text-xs text-muted-foreground">{t('optimization.kpi.blendedCpa')}</p>
              <p className="text-base font-semibold text-foreground tabular-nums">
                {snapshot.summary.blendedCpa
                  ? f.money(snapshot.summary.blendedCpa, snapshot.currency ?? currency)
                  : t('optimization.kpi.na')}
              </p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {snapshot.summary.blendedRoas
                  ? t('optimization.kpi.roasValue', { value: snapshot.summary.blendedRoas })
                  : t('optimization.kpi.roasUnavailable')}
              </p>
            </Card>
            <Card className="p-3 space-y-1">
              <p className="text-xs text-muted-foreground">{t('optimization.kpi.projected7dSavings')}</p>
              <p className="text-base font-semibold text-success tabular-nums">
                {f.money(snapshot.summary.projectedSevenDaySavings, snapshot.currency ?? currency)}
              </p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('optimization.kpi.dailySavings', {
                  amount: f.money(snapshot.summary.projectedDailySavings, snapshot.currency ?? currency),
                })}
              </p>
            </Card>
            <Card className="p-3 space-y-1">
              <p className="text-xs text-muted-foreground">{t('optimization.kpi.signals')}</p>
              <p className="text-base font-semibold text-foreground tabular-nums">
                {t('optimization.kpi.signalsValue', {
                  bleeders: String(snapshot.summary.bleederCount),
                  fatigued: String(snapshot.summary.fatiguedCount),
                  winners: String(snapshot.summary.winnerCount),
                })}
              </p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('optimization.kpi.proposalsCount', { count: String(snapshot.summary.proposalCount) })}
              </p>
            </Card>
          </div>

          {snapshot.summary.untrackedCount > 0 && (
            <Alert>{t('optimization.untrackedNotice', { count: String(snapshot.summary.untrackedCount) })}</Alert>
          )}

          {snapshot.proposals.length === 0 ? (
            <Empty
              compact
              title={
                snapshot.summary.untrackedCount > 0
                  ? t('optimization.noProposalsWithUntracked')
                  : t('optimization.noProposals')
              }
            />
          ) : (
            <ul className="space-y-3" data-testid="ads-optimization-proposals">
              {snapshot.proposals.map((p) => {
                const cur = p.currency ?? currency;
                const isPending = proposalHasPendingInbox(p);
                const isSubmitting = submittingKey === p.proposalKey && submitProposalMutation.isPending;
                return (
                  <li key={p.proposalKey}>
                    <Card className="p-4 space-y-3">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={actionKindBadgeVariant(p.actionKind)}>
                              {actionLabel(p.actionKind, t)}
                            </Badge>
                            <Badge variant="outline">{reasonLabel(p.reasonCode, t)}</Badge>
                            {p.fatigueSeverity !== 'none' && (
                              <Badge variant={fatigueBadgeVariant(p.fatigueSeverity)}>
                                {p.fatigueSeverity === 'fatigued'
                                  ? t('optimization.fatigue.fatigued')
                                  : t('optimization.fatigue.watch')}
                              </Badge>
                            )}
                          </div>
                          <p className="break-words text-sm font-semibold text-foreground">
                            {p.campaignName}
                          </p>
                        </div>

                        <div className="shrink-0 text-left sm:text-right">
                          <p className="text-xs text-muted-foreground">
                            {p.impactDirection === 'savings'
                              ? t('optimization.impact.savingsLabel')
                              : p.impactDirection === 'reinvest'
                                ? t('optimization.impact.reinvestLabel')
                                : t('optimization.impact.refreshLabel')}
                          </p>
                          <p className="text-sm font-semibold text-foreground tabular-nums">
                            {t('optimization.impact.dailyAnd7d', {
                              daily: f.money(p.projectedDailyImpact, cur),
                              sevenDay: f.money(p.projectedSevenDayImpact, cur),
                            })}
                          </p>
                        </div>
                      </div>

                      <p className="text-sm text-foreground">{p.rationale}</p>

                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
                        <span>
                          {t('optimization.metric.spend', { amount: f.money(p.metrics.spend, cur) })}
                        </span>
                        <span>{t('optimization.metric.results', { value: p.metrics.results })}</span>
                        {p.metrics.cpa && (
                          <span>{t('optimization.metric.cpa', { amount: f.money(p.metrics.cpa, cur) })}</span>
                        )}
                        {p.metrics.roas && (
                          <span>{t('optimization.metric.roas', { value: p.metrics.roas })}</span>
                        )}
                        {p.metrics.ctrPct && (
                          <span>{t('optimization.metric.ctr', { value: p.metrics.ctrPct })}</span>
                        )}
                        {p.metrics.ctrDropPct && p.metrics.ctrDropPct !== '0.00' && (
                          <span>{t('optimization.metric.ctrDrop', { value: p.metrics.ctrDropPct })}</span>
                        )}
                        {p.metrics.frequency && (
                          <span>{t('optimization.metric.frequency', { value: p.metrics.frequency })}</span>
                        )}
                        {p.currentDailyBudget && p.proposedDailyBudget && p.actionKind !== 'rotate_creative' && (
                          <span>
                            {t('optimization.metric.budgetChange', {
                              from: f.money(p.currentDailyBudget, cur),
                              to: f.money(p.proposedDailyBudget, cur),
                            })}
                          </span>
                        )}
                      </div>

                      {p.creativeRefreshVariants && p.creativeRefreshVariants.length > 0 && (
                        <div className="rounded-md border border-border bg-muted/30 p-3 space-y-2">
                          <p className="text-xs font-medium text-foreground">
                            {t('optimization.refreshVariantsTitle')}
                          </p>
                          <ul className="space-y-2">
                            {p.creativeRefreshVariants.map((variant, idx) => (
                              <li key={`${p.proposalKey}-v-${idx}`} className="text-xs space-y-0.5">
                                <p className="font-medium text-foreground">
                                  {variant.headline}{' '}
                                  <span className="font-normal text-muted-foreground">({variant.hook})</span>
                                </p>
                                <p className="text-muted-foreground">{variant.primaryText}</p>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="text-xs text-muted-foreground">
                          {isPending && p.approvalProposalId ? (
                            <Link
                              to="/$slug/inbox/$id"
                              params={{ slug, id: p.approvalProposalId }}
                              className="inline-flex min-h-[44px] items-center font-medium text-link hover:underline"
                            >
                              {t('optimization.openInInbox')}
                            </Link>
                          ) : p.submitBlockedReason ? (
                            <span>{blockedReasonLabel(p.submitBlockedReason, t)}</span>
                          ) : !canManage ? (
                            <span>{t('optimization.managersOnlySubmit')}</span>
                          ) : (
                            <span>{t('optimization.approvalRequiredHint')}</span>
                          )}
                        </div>

                        {canManage && !isPending && (
                          <Button
                            type="button"
                            size="sm"
                            className={TOUCH_BUTTON}
                            disabled={!p.canSubmitApproval || isSubmitting}
                            onClick={() => submitProposalMutation.mutate(p)}
                            data-testid={`ads-optimization-submit-${p.actionKind}`}
                          >
                            {isSubmitting ? t('optimization.submitting') : t('optimization.submitOneTap')}
                          </Button>
                        )}
                      </div>
                    </Card>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
