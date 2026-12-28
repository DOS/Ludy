// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Uy AI Ads Autopilot Slice 2 UI helpers (#13467, Epic #13363):
// CPA/ROAS & fatigue guardrails form validation (BigInt scaled parsing, zero float math)
// and badge/status display helpers.
import { describe, expect, it } from 'vitest';
import { DEFAULT_ADS_OPTIMIZATION_GUARDRAILS, zAdsOptimizationGuardrailsOverrides } from '@ludy/kernel-contract';
import {
  actionKindBadgeVariant,
  aiStateBadgeVariant,
  defaultGuardrailsForm,
  fatigueBadgeVariant,
  guardrailsToForm,
  parseGuardrailsForm,
  proposalHasPendingInbox,
} from '../src/lib/ads-optimization.ts';

describe('Ads optimization guardrails form & display helpers (#13467)', () => {
  it('round-trips Vietnam OPC/SME defaults and accepts comma decimal inputs', () => {
    const form = defaultGuardrailsForm();
    expect(form).toEqual(guardrailsToForm(DEFAULT_ADS_OPTIMIZATION_GUARDRAILS));

    const parsed = parseGuardrailsForm({
      ...form,
      targetCpaVnd: '180.000',
      cpaAlertMultiplier: '1,60',
      minRoas: '2,25',
      scaleWinnerRoas: '3,50',
      fatigueFrequencyThreshold: '3,8',
      evaluationWindowDays: '14',
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.targetCpaVnd).toBe('180000');
      expect(parsed.value.cpaAlertMultiplier).toBe('1.60');
      expect(parsed.value.minRoas).toBe('2.25');
      expect(parsed.value.scaleWinnerRoas).toBe('3.50');
      expect(parsed.value.fatigueFrequencyThreshold).toBe('3.8');
      expect(parsed.value.evaluationWindowDays).toBe(14);
      expect(zAdsOptimizationGuardrailsOverrides.safeParse(parsed.value).success).toBe(true);
    }
  });

  it('rejects scaleWinnerRoas < minRoas and out-of-range fields', () => {
    const base = defaultGuardrailsForm();
    expect(parseGuardrailsForm({ ...base, minRoas: '3.00', scaleWinnerRoas: '2.50' })).toEqual({
      ok: false,
      field: 'scaleRoasOrder',
    });
    expect(parseGuardrailsForm({ ...base, targetCpaVnd: '0' })).toEqual({
      ok: false,
      field: 'targetCpaVnd',
    });
    expect(parseGuardrailsForm({ ...base, maxScaleStepPct: '75' })).toEqual({
      ok: false,
      field: 'maxScaleStepPct',
    });
    expect(parseGuardrailsForm({ ...base, minResultsForScale: '0' })).toEqual({
      ok: false,
      field: 'minResultsForScale',
    });
    expect(parseGuardrailsForm({ ...base, fatigueCtrDropPct: '95' })).toEqual({
      ok: false,
      field: 'fatigueCtrDropPct',
    });
    expect(parseGuardrailsForm({ ...base, fatigueFrequencyThreshold: '1.0' })).toEqual({
      ok: false,
      field: 'fatigueFrequencyThreshold',
    });
    expect(parseGuardrailsForm({ ...base, fatigueMinImpressions: '50' })).toEqual({
      ok: false,
      field: 'fatigueMinImpressions',
    });
  });

  it('maps action kinds, fatigue severity, AI states, and pending Inbox status consistently', () => {
    expect(actionKindBadgeVariant('pause_bleeder')).toBe('destructive');
    expect(actionKindBadgeVariant('lower_budget')).toBe('warning');
    expect(actionKindBadgeVariant('scale_winner')).toBe('success');
    expect(actionKindBadgeVariant('rotate_creative')).toBe('proposal');

    expect(fatigueBadgeVariant('fatigued')).toBe('destructive');
    expect(fatigueBadgeVariant('watch')).toBe('warning');
    expect(fatigueBadgeVariant('none')).toBe('outline');

    expect(aiStateBadgeVariant('ok')).toBe('proposal');
    expect(aiStateBadgeVariant('budget')).toBe('warning');
    expect(aiStateBadgeVariant('paused')).toBe('warning');
    expect(aiStateBadgeVariant('deterministic')).toBe('outline');
    expect(aiStateBadgeVariant('ai_off')).toBe('outline');

    expect(proposalHasPendingInbox({ approvalProposalId: '11111111-1111-4111-8111-111111111111', approvalStatus: 'pending' })).toBe(true);
    expect(proposalHasPendingInbox({ approvalProposalId: '11111111-1111-4111-8111-111111111111', approvalStatus: 'approved' })).toBe(false);
    expect(proposalHasPendingInbox({ approvalProposalId: null, approvalStatus: null })).toBe(false);
  });
});
