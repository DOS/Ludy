// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363):
// CPA/ROAS guardrails form validation (BigInt scaled parsing, zero JS float math),
// badge tone mapping, and proposal display utilities.
import {
  DEFAULT_ADS_OPTIMIZATION_GUARDRAILS,
  zAdsOptCtrDropPct,
  zAdsOptFrequency,
  zAdsOptMoney,
  zAdsOptMultiplier,
  zAdsOptRoas,
  zAdsOptScaleStepPct,
  type AdsFatigueSeverity,
  type AdsOptimizationActionKind,
  type AdsOptimizationAiState,
  type AdsOptimizationGuardrails,
  type AdsOptimizationGuardrailsOverrides,
  type AdsOptimizationProposal,
} from '@ludy/kernel-contract';
import { parseMoneyInput } from './money-input.ts';

export interface AdsOptimizationGuardrailsForm {
  targetCpaVnd: string;
  cpaAlertMultiplier: string;
  minRoas: string;
  maxZeroResultSpendVnd: string;
  scaleWinnerRoas: string;
  maxScaleStepPct: string;
  minResultsForScale: string;
  fatigueCtrDropPct: string;
  fatigueFrequencyThreshold: string;
  fatigueMinImpressions: string;
  evaluationWindowDays: '7' | '14';
}

export function guardrailsToForm(g: AdsOptimizationGuardrails): AdsOptimizationGuardrailsForm {
  return {
    targetCpaVnd: g.targetCpaVnd,
    cpaAlertMultiplier: g.cpaAlertMultiplier,
    minRoas: g.minRoas,
    maxZeroResultSpendVnd: g.maxZeroResultSpendVnd,
    scaleWinnerRoas: g.scaleWinnerRoas,
    maxScaleStepPct: g.maxScaleStepPct,
    minResultsForScale: String(g.minResultsForScale),
    fatigueCtrDropPct: g.fatigueCtrDropPct,
    fatigueFrequencyThreshold: g.fatigueFrequencyThreshold,
    fatigueMinImpressions: String(g.fatigueMinImpressions),
    evaluationWindowDays: g.evaluationWindowDays === 14 ? '14' : '7',
  };
}

export function defaultGuardrailsForm(): AdsOptimizationGuardrailsForm {
  return guardrailsToForm({ ...DEFAULT_ADS_OPTIMIZATION_GUARDRAILS });
}

function parseScaledInt(raw: string, scale: number): bigint | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!match) return null;
  const whole = match[1] ?? '0';
  const frac = match[2] ?? '';
  if (frac.length > scale) return null;
  return BigInt(whole) * 10n ** BigInt(scale) + BigInt(frac.padEnd(scale, '0'));
}

export type GuardrailsFormValidationError =
  | 'targetCpaVnd'
  | 'cpaAlertMultiplier'
  | 'minRoas'
  | 'maxZeroResultSpendVnd'
  | 'scaleWinnerRoas'
  | 'scaleRoasOrder'
  | 'maxScaleStepPct'
  | 'minResultsForScale'
  | 'fatigueCtrDropPct'
  | 'fatigueFrequencyThreshold'
  | 'fatigueMinImpressions';

export function parseGuardrailsForm(
  form: AdsOptimizationGuardrailsForm,
): { ok: true; value: AdsOptimizationGuardrailsOverrides } | { ok: false; field: GuardrailsFormValidationError } {
  const targetCpa = parseMoneyInput(form.targetCpaVnd);
  if (targetCpa === null || !zAdsOptMoney.safeParse(targetCpa).success) return { ok: false, field: 'targetCpaVnd' };

  const cpaMult = form.cpaAlertMultiplier.trim().replace(',', '.');
  if (!zAdsOptMultiplier.safeParse(cpaMult).success) return { ok: false, field: 'cpaAlertMultiplier' };

  const minRoas = form.minRoas.trim().replace(',', '.');
  if (!zAdsOptRoas.safeParse(minRoas).success) return { ok: false, field: 'minRoas' };

  const maxZero = parseMoneyInput(form.maxZeroResultSpendVnd);
  if (maxZero === null || !zAdsOptMoney.safeParse(maxZero).success) return { ok: false, field: 'maxZeroResultSpendVnd' };

  const scaleRoas = form.scaleWinnerRoas.trim().replace(',', '.');
  if (!zAdsOptRoas.safeParse(scaleRoas).success) return { ok: false, field: 'scaleWinnerRoas' };

  const minRoasScaled = parseScaledInt(minRoas, 2);
  const scaleRoasScaled = parseScaledInt(scaleRoas, 2);
  if (minRoasScaled !== null && scaleRoasScaled !== null && scaleRoasScaled < minRoasScaled) {
    return { ok: false, field: 'scaleRoasOrder' };
  }

  const maxStep = form.maxScaleStepPct.trim().replace(',', '.');
  if (!zAdsOptScaleStepPct.safeParse(maxStep).success) return { ok: false, field: 'maxScaleStepPct' };

  const minRes = Number.parseInt(form.minResultsForScale.trim(), 10);
  if (!/^\d+$/.test(form.minResultsForScale.trim()) || minRes < 1 || minRes > 500) {
    return { ok: false, field: 'minResultsForScale' };
  }

  const ctrDrop = form.fatigueCtrDropPct.trim().replace(',', '.');
  if (!zAdsOptCtrDropPct.safeParse(ctrDrop).success) return { ok: false, field: 'fatigueCtrDropPct' };

  const freq = form.fatigueFrequencyThreshold.trim().replace(',', '.');
  if (!zAdsOptFrequency.safeParse(freq).success) return { ok: false, field: 'fatigueFrequencyThreshold' };

  const minImpr = Number.parseInt(form.fatigueMinImpressions.trim(), 10);
  if (!/^\d+$/.test(form.fatigueMinImpressions.trim()) || minImpr < 100 || minImpr > 1_000_000) {
    return { ok: false, field: 'fatigueMinImpressions' };
  }

  const evaluationWindowDays: 7 | 14 = form.evaluationWindowDays === '14' ? 14 : 7;

  return {
    ok: true,
    value: {
      targetCpaVnd: targetCpa,
      cpaAlertMultiplier: cpaMult,
      minRoas,
      maxZeroResultSpendVnd: maxZero,
      scaleWinnerRoas: scaleRoas,
      maxScaleStepPct: maxStep,
      minResultsForScale: minRes,
      fatigueCtrDropPct: ctrDrop,
      fatigueFrequencyThreshold: freq,
      fatigueMinImpressions: minImpr,
      evaluationWindowDays,
    },
  };
}

export function actionKindBadgeVariant(kind: AdsOptimizationActionKind): 'destructive' | 'warning' | 'success' | 'proposal' {
  switch (kind) {
    case 'pause_bleeder':
      return 'destructive';
    case 'lower_budget':
      return 'warning';
    case 'scale_winner':
      return 'success';
    case 'rotate_creative':
      return 'proposal';
  }
}

export function fatigueBadgeVariant(severity: AdsFatigueSeverity): 'destructive' | 'warning' | 'outline' {
  if (severity === 'fatigued') return 'destructive';
  if (severity === 'watch') return 'warning';
  return 'outline';
}

export function aiStateBadgeVariant(state: AdsOptimizationAiState): 'proposal' | 'outline' | 'warning' {
  if (state === 'ok') return 'proposal';
  if (state === 'budget' || state === 'paused' || state === 'busy' || state === 'refused') return 'warning';
  return 'outline';
}

export function proposalHasPendingInbox(proposal: Pick<AdsOptimizationProposal, 'approvalProposalId' | 'approvalStatus'>): boolean {
  return proposal.approvalProposalId !== null && proposal.approvalStatus === 'pending';
}
