// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  CONTRACT_EXPIRY_AUTO_INDEFINITE_DAYS,
  JOB_LOSS_TERMINATION_REASONS,
  PROBATION_CAPS,
  addCalendarDaysIso,
  analyzeContractRenewalHistory,
  calculateJobLossAllowance,
  calculateSeveranceAllowance,
  calculateThirteenthMonthSalary,
  countCompletedCalendarMonths,
  checkLaborContractTerms,
  deriveFixedTermEndDateIso,
  evaluateArt20OverdueConversion,
  evaluateContractAlerts,
  evaluateProbationExtensionCap,
  isValidCalendarDate,
  parseIsoCalendarDate,
  resolveSuggestedRenewalSchedule,
  roundSeveranceQualifyingYears,
  validateLaborContractKind,
} from '../src/index.ts';

describe('pure Gregorian calendar date validation', () => {
  it('accepts real calendar dates including leap years and rejects invalid dates like 2026-02-30', () => {
    expect(isValidCalendarDate('2026-02-28')).toBe(true);
    expect(isValidCalendarDate('2024-02-29')).toBe(true);
    expect(isValidCalendarDate('2000-02-29')).toBe(true);

    expect(isValidCalendarDate('2026-02-29')).toBe(false);
    expect(isValidCalendarDate('2026-02-30')).toBe(false);
    expect(isValidCalendarDate('2026-04-31')).toBe(false);
    expect(isValidCalendarDate('1900-02-29')).toBe(false);
    expect(isValidCalendarDate('2026-13-01')).toBe(false);
    expect(isValidCalendarDate('2026-00-10')).toBe(false);
    expect(isValidCalendarDate('0000-01-01')).toBe(false);
    expect(parseIsoCalendarDate('2026-02-30')).toBeNull();

    expect(deriveFixedTermEndDateIso('2026-01-01', 12)).toBe('2026-12-31');
    expect(deriveFixedTermEndDateIso('2026-01-31', 1)).toBe('2026-02-27');
    expect(deriveFixedTermEndDateIso('2024-02-29', 12)).toBe('2025-02-27');
    expect(deriveFixedTermEndDateIso('2026-02-30', 12)).toBeNull();
    expect(deriveFixedTermEndDateIso('2026-01-01', 37)).toBeNull();
  });
});

describe('checkLaborContractTerms (Labor Code 2019 Arts. 14, 20, 24-27)', () => {
  it('rejects abolished seasonal/task-based contracts cleanly', () => {
    expect(validateLaborContractKind('seasonal')).toMatchObject({ ok: false, code: 'seasonal_contract_abolished' });
    expect(validateLaborContractKind('seasonal_or_task')).toMatchObject({ ok: false, code: 'seasonal_contract_abolished' });
    expect(validateLaborContractKind('task_based')).toMatchObject({ ok: false, code: 'seasonal_contract_abolished' });
    expect(validateLaborContractKind('freelance')).toMatchObject({ ok: false, code: 'unsupported_contract_kind' });

    const check = checkLaborContractTerms({
      contractKind: 'seasonal',
      startDate: '2026-01-01',
      endDate: '2026-06-30',
    });
    expect(check.ok).toBe(false);
    expect(check.findings.map((f) => f.code)).toContain('seasonal_contract_abolished');
    expect(check.rulesUsed[0]?.confidence).toBe('primary');
  });

  it('allows oral form only for under_one_month and forbids probation on under_one_month', () => {
    const validOral = checkLaborContractTerms({
      contractKind: 'under_one_month',
      form: 'oral',
      startDate: '2026-08-01',
      endDate: '2026-08-20',
      contractWage: '8000000',
    });
    expect(validOral.ok).toBe(true);

    const invalidOral = checkLaborContractTerms({
      contractKind: 'fixed_term',
      form: 'oral',
      startDate: '2026-08-01',
      termMonths: 12,
      contractWage: '12000000',
    });
    expect(invalidOral.ok).toBe(false);
    expect(invalidOral.findings.map((f) => f.code)).toContain('oral_contract_not_allowed');

    // A fixed_term contract whose actual dates span < 1 month also satisfies Art. 14(2) for oral form, while 1 full calendar month does not.
    const shortFixedOral = checkLaborContractTerms({
      contractKind: 'fixed_term',
      form: 'oral',
      startDate: '2026-08-01',
      endDate: '2026-08-20',
      contractWage: '8000000',
    });
    expect(shortFixedOral.ok).toBe(true);

    const fullMonthFixedOral = checkLaborContractTerms({
      contractKind: 'fixed_term',
      form: 'oral',
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      contractWage: '8000000',
    });
    expect(fullMonthFixedOral.ok).toBe(false);
    expect(fullMonthFixedOral.findings.map((f) => f.code)).toContain('oral_contract_not_allowed');

    const oneMonthContract = checkLaborContractTerms({
      contractKind: 'under_one_month',
      startDate: '2026-02-01',
      endDate: '2026-02-28',
    });
    expect(oneMonthContract.ok).toBe(false);
    expect(oneMonthContract.findings.map((f) => f.code)).toContain('under_one_month_exceeds_limit');

    // Mid-month inclusive 1-month span (2026-01-15..2026-02-14) also reaches 1 month -> rejected even for oral form.
    const midMonthFullMonth = checkLaborContractTerms({
      contractKind: 'under_one_month',
      form: 'oral',
      startDate: '2026-01-15',
      endDate: '2026-02-14',
    });
    expect(midMonthFullMonth.ok).toBe(false);
    expect(midMonthFullMonth.findings.map((f) => f.code)).toContain('under_one_month_exceeds_limit');

    const midMonthValid = checkLaborContractTerms({
      contractKind: 'under_one_month',
      form: 'oral',
      startDate: '2026-01-15',
      endDate: '2026-02-13',
    });
    expect(midMonthValid.ok).toBe(true);

    const withProbation = checkLaborContractTerms({
      contractKind: 'under_one_month',
      startDate: '2026-08-01',
      endDate: '2026-08-15',
      contractWage: '8000000',
      probation: { roleTier: 'other', durationDays: 3, wage: '7000000' },
    });
    expect(withProbation.ok).toBe(false);
    expect(withProbation.findings.map((f) => f.code)).toContain('probation_not_allowed_under_one_month');

    // A fixed_term contract whose actual dates span < 1 month also triggers the Art. 24(3) probation ban.
    const shortFixedWithProbation = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-08-01',
      endDate: '2026-08-20',
      contractWage: '8000000',
      probation: { roleTier: 'other', durationDays: 6, wage: '8500000' },
    });
    expect(shortFixedWithProbation.ok).toBe(false);
    expect(shortFixedWithProbation.findings.map((f) => f.code)).toContain('probation_not_allowed_under_one_month');

    // under_one_month requires endDate (even if fractional termMonths is provided) so duration & expiry alerts stay unambiguous.
    const missingUnderOneMonthDuration = checkLaborContractTerms({
      contractKind: 'under_one_month',
      form: 'oral',
      startDate: '2026-08-01',
    });
    expect(missingUnderOneMonthDuration.ok).toBe(false);
    expect(missingUnderOneMonthDuration.findings.map((f) => f.code)).toContain('missing_under_one_month_duration');

    const fractionalOnlyUnderOneMonth = checkLaborContractTerms({
      contractKind: 'under_one_month',
      startDate: '2026-01-01',
      termMonths: 0.5,
    });
    expect(fractionalOnlyUnderOneMonth.ok).toBe(false);
    expect(fractionalOnlyUnderOneMonth.findings.map((f) => f.code)).toContain('missing_under_one_month_duration');

    // Art. 20(2) renewal ceiling applies to under_one_month definite-term contracts as well.
    const thirdUnderOneMonth = checkLaborContractTerms({
      contractKind: 'under_one_month',
      startDate: '2026-08-01',
      endDate: '2026-08-20',
      fixedTermSequence: 3,
    });
    expect(thirdUnderOneMonth.ok).toBe(false);
    expect(thirdUnderOneMonth.findings.map((f) => f.code)).toContain('must_convert_to_indefinite');
  });

  it('enforces fixed_term 1..36 months and max 1 renewal (fixedTermSequence > 2 -> must_convert_to_indefinite)', () => {
    const validFirst = checkLaborContractTerms({
      contractKind: 'fixed_term',
      form: 'electronic',
      startDate: '2026-01-01',
      endDate: '2028-12-31',
      termMonths: 36,
      fixedTermSequence: 1,
      contractWage: '15000000',
    });
    expect(validFirst.ok).toBe(true);
    expect(validFirst.findings).toEqual([]);

    const secondRenewal = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 12,
      fixedTermSequence: 2,
    });
    expect(secondRenewal.ok).toBe(true);
    expect(secondRenewal.findings).toMatchObject([{ code: 'final_fixed_term_renewal', severity: 'warning' }]);

    const thirdFixed = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 12,
      fixedTermSequence: 3,
    });
    expect(thirdFixed.ok).toBe(false);
    expect(thirdFixed.findings.map((f) => f.code)).toContain('must_convert_to_indefinite');

    const over36 = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      endDate: '2029-01-02',
      termMonths: 37,
    });
    expect(over36.ok).toBe(false);
    expect(over36.findings.filter((f) => f.code === 'fixed_term_exceeds_36_months').length).toBeGreaterThanOrEqual(1);

    // 2026-01-01..2029-01-01 is 36 inclusive months + 1 day (inclusive cap is 2028-12-31).
    const thirtySixPlusOneDay = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      endDate: '2029-01-01',
    });
    expect(thirtySixPlusOneDay.ok).toBe(false);
    expect(thirtySixPlusOneDay.findings.map((f) => f.code)).toContain('fixed_term_exceeds_36_months');

    // Contradictory termMonths and endDate must fail cleanly rather than letting alert evaluation prefer one over the other.
    const conflictingDuration = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 1,
      endDate: '2026-12-31',
    });
    expect(conflictingDuration.ok).toBe(false);
    expect(conflictingDuration.findings.map((f) => f.code)).toContain('fixed_term_duration_mismatch');

    const alignedMidMonthDuration = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-15',
      termMonths: 3,
      endDate: '2026-04-14',
    });
    expect(alignedMidMonthDuration.ok).toBe(true);

    // Indefinite contract forbids both termMonths and endDate.
    const finiteIndefinite = checkLaborContractTerms({
      contractKind: 'indefinite',
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      termMonths: 12,
    });
    expect(finiteIndefinite.ok).toBe(false);
    expect(finiteIndefinite.findings.map((f) => f.code)).toEqual(['indefinite_has_term_months', 'indefinite_has_end_date']);
  });

  it('enforces probation caps by role tier and exact 85% wage floor without float rounding', () => {
    expect(PROBATION_CAPS.enterprise_manager.maxDays).toBe(180);
    expect(PROBATION_CAPS.college_or_above.maxDays).toBe(60);
    expect(PROBATION_CAPS.intermediate_technical.maxDays).toBe(30);
    expect(PROBATION_CAPS.other).toMatchObject({ maxDays: 6, unit: 'working_days' });

    // 2026-01-01..2026-03-01 in non-leap 2026 is 31 + 28 + 1 = 60 calendar days (passes college_or_above).
    const collegeOk = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 12,
      contractWage: '10000001',
      probation: {
        roleTier: 'college_or_above',
        startDate: '2026-01-01',
        endDate: '2026-03-01',
        wage: '8500000.85',
      },
    });
    expect(collegeOk.ok).toBe(true);

    // 2026-01-01..2026-03-02 is 61 calendar days -> exceeds 60; wage 8500000 < 8500000.85 -> fails 85%.
    const collegeFail = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 12,
      contractWage: '10000001',
      probation: {
        roleTier: 'college_or_above',
        startDate: '2026-01-01',
        endDate: '2026-03-02',
        wage: '8500000',
      },
    });
    expect(collegeFail.ok).toBe(false);
    expect(collegeFail.findings.map((f) => f.code)).toEqual(['probation_exceeds_cap', 'probation_wage_below_85_percent']);

    const probationMismatch = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 12,
      contractWage: '10000000',
      probation: {
        roleTier: 'college_or_above',
        startDate: '2026-01-01',
        endDate: '2026-01-10',
        durationDays: 60,
        wage: '8500000',
      },
    });
    expect(probationMismatch.ok).toBe(false);
    expect(probationMismatch.findings.map((f) => f.code)).toContain('probation_duration_mismatch');

    const probationAligned = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 12,
      contractWage: '10000000',
      probation: {
        roleTier: 'college_or_above',
        startDate: '2026-01-01',
        endDate: '2026-03-01',
        durationDays: 60,
        wage: '8500000',
      },
    });
    expect(probationAligned.ok).toBe(true);

    const managerOk = checkLaborContractTerms({
      contractKind: 'indefinite',
      startDate: '2026-01-01',
      contractWage: '50000000',
      probation: { roleTier: 'enterprise_manager', durationDays: 180, wage: '42500000' },
    });
    expect(managerOk.ok).toBe(true);

    const managerTooLong = checkLaborContractTerms({
      contractKind: 'indefinite',
      startDate: '2026-01-01',
      contractWage: '50000000',
      probation: { roleTier: 'enterprise_manager', durationDays: 181, wage: '42500000' },
    });
    expect(managerTooLong.ok).toBe(false);
    expect(managerTooLong.findings.map((f) => f.code)).toContain('probation_exceeds_cap');

    const intermediateFail = checkLaborContractTerms({
      contractKind: 'indefinite',
      startDate: '2026-01-01',
      contractWage: '12000000',
      probation: { roleTier: 'intermediate_technical', startDate: '2026-01-01', endDate: '2026-01-31', wage: '10200000' },
    });
    expect(intermediateFail.ok).toBe(false);
    expect(intermediateFail.findings.map((f) => f.code)).toContain('probation_exceeds_cap');

    const otherOk = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-05-01',
      termMonths: 12,
      contractWage: '10000000',
      probation: { roleTier: 'other', durationDays: 6, wage: '8500000' },
    });
    expect(otherOk.ok).toBe(true);

    const otherFail = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-05-01',
      termMonths: 12,
      contractWage: '10000000',
      probation: { roleTier: 'other', durationDays: 7, wage: '8500000' },
    });
    expect(otherFail.ok).toBe(false);
    expect(otherFail.findings.map((f) => f.code)).toContain('probation_exceeds_cap');
  });

  it('rejects invalid calendar dates like 2026-02-30 inside contract terms', () => {
    const res = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-02-30',
      endDate: '2026-04-31',
      termMonths: 12,
    });
    expect(res.ok).toBe(false);
    expect(res.findings.filter((f) => f.code === 'invalid_date')).toHaveLength(2);
  });

  it('flags missing contract wage for probation, unverified working days on other tier, and probation outside contract', () => {
    const missingWage = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 12,
      probation: { roleTier: 'other', durationDays: 5, wage: '8000000' },
    });
    expect(missingWage.ok).toBe(false);
    expect(missingWage.findings.map((f) => f.code)).toContain('missing_contract_wage_for_probation');

    const workingDaysSpan = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 1,
      contractWage: '10000000',
      probation: { roleTier: 'other', startDate: '2026-01-01', endDate: '2026-01-09', wage: '8500000' },
    });
    expect(workingDaysSpan.findings.map((f) => f.code)).toContain('probation_working_days_unverified');

    const outsideDerived = checkLaborContractTerms({
      contractKind: 'fixed_term',
      startDate: '2026-01-01',
      termMonths: 1,
      contractWage: '15000000',
      probation: { roleTier: 'college_or_above', startDate: '2026-01-01', endDate: '2026-02-15', wage: '12750000' },
    });
    expect(outsideDerived.findings.map((f) => f.code)).toContain('probation_outside_contract');
  });
});

describe('evaluateContractAlerts', () => {
  it('emits expiring soon, probation ending soon, and final fixed-term renewal alerts deterministically', () => {
    const terms = {
      contractKind: 'fixed_term' as const,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      termMonths: 12,
      fixedTermSequence: 2,
      probation: {
        roleTier: 'college_or_above' as const,
        startDate: '2026-01-01',
        endDate: '2026-02-28',
      },
    };

    const duringProbationEnd = evaluateContractAlerts(terms, { asOf: '2026-02-15' });
    expect(duringProbationEnd.alerts.map((a) => [a.code, a.daysRemaining])).toEqual([
      ['probation_ending_soon', 13],
      ['final_fixed_term_renewal', 319],
    ]);

    const expiringSoon = evaluateContractAlerts(terms, { asOf: '2026-12-01' });
    expect(expiringSoon.alerts.map((a) => [a.code, a.daysRemaining])).toEqual([
      ['contract_expiring_soon', 30],
      ['final_fixed_term_renewal', 30],
    ]);

    const customNotice = evaluateContractAlerts(terms, { asOf: '2026-12-01', noticeDays: 15 });
    expect(customNotice.alerts.map((a) => a.code)).toEqual(['final_fixed_term_renewal']);

    const expired = evaluateContractAlerts(terms, { asOf: '2027-01-05' });
    expect(expired.alerts.map((a) => [a.code, a.daysRemaining])).toEqual([
      ['contract_expired', -5],
      ['final_fixed_term_renewal', -5],
    ]);

    // Fixed-term without explicit endDate derives inclusive end date from startDate + termMonths (2026-12-31).
    const derivedExpiring = evaluateContractAlerts(
      { contractKind: 'fixed_term', startDate: '2026-01-01', termMonths: 12 },
      { asOf: '2026-12-01' },
    );
    expect(derivedExpiring.alerts).toMatchObject([
      { code: 'contract_expiring_soon', targetDate: '2026-12-31', daysRemaining: 30 },
    ]);

    const derivedExpired = evaluateContractAlerts(
      { contractKind: 'fixed_term', startDate: '2026-01-01', termMonths: 12, fixedTermSequence: 2 },
      { asOf: '2027-01-05' },
    );
    expect(derivedExpired.alerts).toMatchObject([
      { code: 'contract_expired', targetDate: '2026-12-31', daysRemaining: -5 },
      { code: 'final_fixed_term_renewal', targetDate: '2026-12-31', daysRemaining: -5 },
    ]);

    // Calendar-day probation tier derives inclusive probation endDate from startDate + durationDays (2026-01-01 + 59d = 2026-03-01).
    const derivedProbationAlert = evaluateContractAlerts(
      {
        contractKind: 'indefinite',
        startDate: '2026-01-01',
        probation: { roleTier: 'college_or_above', startDate: '2026-01-01', durationDays: 60 },
      },
      { asOf: '2026-02-20' },
    );
    expect(derivedProbationAlert.alerts).toMatchObject([
      { code: 'probation_ending_soon', targetDate: '2026-03-01', daysRemaining: 9 },
    ]);

    const underOneMonthRenewalAlert = evaluateContractAlerts(
      { contractKind: 'under_one_month', startDate: '2026-08-01', endDate: '2026-08-20', fixedTermSequence: 3 },
      { asOf: '2026-08-10' },
    );
    expect(underOneMonthRenewalAlert.alerts).toMatchObject([
      { code: 'must_convert_to_indefinite', targetDate: '2026-08-20', daysRemaining: 10 },
      { code: 'contract_expiring_soon', targetDate: '2026-08-20', daysRemaining: 10 },
    ]);
  });

  it('fails cleanly on invalid ISO calendar dates such as 2026-02-30', () => {
    expect(() =>
      evaluateContractAlerts(
        { contractKind: 'fixed_term', startDate: '2026-01-01', endDate: '2026-12-31', termMonths: 12 },
        { asOf: '2026-02-30' },
      ),
    ).toThrow(/Invalid asOf calendar date/);

    expect(() =>
      evaluateContractAlerts(
        { contractKind: 'fixed_term', startDate: '2026-02-30', endDate: '2026-12-31', termMonths: 12 },
        { asOf: '2026-08-01' },
      ),
    ).toThrow(/Invalid startDate calendar date/);

    expect(() =>
      evaluateContractAlerts(
        { contractKind: 'fixed_term', startDate: '2026-01-01', termMonths: 1, endDate: '2026-12-31' },
        { asOf: '2026-01-15' },
      ),
    ).toThrow(/does not match termMonths/);

    expect(() =>
      evaluateContractAlerts(
        {
          contractKind: 'fixed_term',
          startDate: '2026-01-01',
          termMonths: 12,
          probation: {
            roleTier: 'college_or_above',
            startDate: '2026-01-01',
            endDate: '2026-01-10',
            durationDays: 60,
          },
        },
        { asOf: '2026-02-20' },
      ),
    ).toThrow(/does not match durationDays/);
  });
});

describe('calculateSeveranceAllowance (Labor Code 2019 Art. 46 & Decree 145 Art. 8)', () => {
  it('counts completed calendar months across boundaries without Date rollover bugs', () => {
    expect(countCompletedCalendarMonths('2025-01-01', '2025-12-31')).toBe(12);
    expect(countCompletedCalendarMonths('2025-01-15', '2026-01-14')).toBe(12);
    expect(countCompletedCalendarMonths('2025-01-15', '2026-01-13')).toBe(11);
    expect(countCompletedCalendarMonths('2025-11-01', '2026-11-30')).toBe(13);
    expect(countCompletedCalendarMonths('2024-02-29', '2025-02-28')).toBe(12);
    expect(countCompletedCalendarMonths('2026-06-01', '2026-05-31')).toBe(0);
  });

  it('applies half-year rounding accurately across all month boundaries', () => {
    expect(roundSeveranceQualifyingYears(0)).toBe('0');
    expect(roundSeveranceQualifyingYears(1)).toBe('0.5');
    expect(roundSeveranceQualifyingYears(6)).toBe('0.5');
    expect(roundSeveranceQualifyingYears(7)).toBe('1');
    expect(roundSeveranceQualifyingYears(12)).toBe('1');
    expect(roundSeveranceQualifyingYears(13)).toBe('1.5');
    expect(roundSeveranceQualifyingYears(18)).toBe('1.5');
    expect(roundSeveranceQualifyingYears(19)).toBe('2');
    expect(roundSeveranceQualifyingYears(23)).toBe('2');
    expect(roundSeveranceQualifyingYears(24)).toBe('2');
    expect(roundSeveranceQualifyingYears(25)).toBe('2.5');
  });

  it('returns ineligible when totalWorkedMonths < 12 or termination reason is excluded', () => {
    const under12 = calculateSeveranceAllowance({
      totalWorkedMonths: 11,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000'],
      paidAmount: '5000000',
    });
    expect(under12).toMatchObject({
      eligible: false,
      reason: 'worked_under_12_months',
      qualifyingYears: '0',
      amount: '0',
      pitExemptAmount: '0',
      taxableExcess: '5000000',
    });

    const dismissed = calculateSeveranceAllowance({
      totalWorkedMonths: 36,
      sixMonthWages: ['12000000', '12000000', '12000000', '12000000', '12000000', '12000000'],
      terminationReason: 'disciplinary_dismissal',
    });
    expect(dismissed).toMatchObject({
      eligible: false,
      reason: 'disciplinary_dismissal',
      amount: '0',
      qualifyingYears: '0',
    });
  });

  it('computes qualifying months, ROUND_HALF_UP statutory amount, PIT exempt/excess split, and rulesUsed attribution', () => {
    // Worked 40 months, 20 BHTN months, 2 prior settled months -> 18 qualifying months -> 1.5 years.
    // Avg wage = (10M * 5 + 10,000,001) / 6 = 10,000,000.16666...
    // Statutory = 0.5 * 1.5 * 10,000,000.16666... = 7,500,000.125 -> 7500000.
    const res = calculateSeveranceAllowance({
      totalWorkedMonths: 40,
      unemploymentInsuredMonths: 20,
      priorSettledMonths: 2,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000001'],
      paidAmount: '10000000',
    });
    expect(res.eligible).toBe(true);
    expect(res.qualifyingMonths).toBe(18);
    expect(res.qualifyingYears).toBe('1.5');
    expect(res.amount).toBe('7500000');
    expect(res.pitExemptAmount).toBe('7500000');
    expect(res.taxableExcess).toBe('2500000');
    expect(res.rulesUsed.map((r) => [r.id, r.confidence, r.status])).toEqual([
      ['severance.labor_code_art46@2021-01-01', 'primary', 'commentary'],
      ['severance.decree145_art8@2021-02-01', 'commentary', 'commentary'],
      ['severance.pit_exemption@2026-01-01', 'commentary', 'commentary'],
    ]);
    expect(res.rulesUsed.some((r) => r.cite.includes('#2535'))).toBe(true);

    // Paying less than statutory keeps full paid amount exempt and taxableExcess = 0.
    const underPaid = calculateSeveranceAllowance({
      totalWorkedMonths: 24,
      unemploymentInsuredMonths: 0,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000'],
      paidAmount: '6000000',
    });
    expect(underPaid.amount).toBe('10000000');
    expect(underPaid.pitExemptAmount).toBe('6000000');
    expect(underPaid.taxableExcess).toBe('0');

    // Worked >= 12 months but fully covered by unemployment insurance -> eligible with 0 amount.
    const allInsured = calculateSeveranceAllowance({
      totalWorkedMonths: 24,
      unemploymentInsuredMonths: 24,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000'],
    });
    expect(allInsured).toMatchObject({
      eligible: true,
      qualifyingMonths: 0,
      qualifyingYears: '0',
      amount: '0',
      pitExemptAmount: '0',
      taxableExcess: '0',
    });

    // Under 6 months total tenure (always ineligible) accepts 1..6 monthly wages without fabricating dummy months.
    const fourMonthExit = calculateSeveranceAllowance({
      totalWorkedMonths: 4,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000'],
    });
    expect(fourMonthExit).toMatchObject({
      eligible: false,
      reason: 'worked_under_12_months',
      averageWage: '10000000',
      amount: '0',
    });
  });

  it('rejects invalid month counts, empty wages, or partial wage history when tenure >= 6 months', () => {
    expect(() =>
      calculateSeveranceAllowance({ totalWorkedMonths: -1, sixMonthWages: ['10000000'] }),
    ).toThrow(/non-negative integer/);
    expect(() =>
      calculateSeveranceAllowance({ totalWorkedMonths: 12.5, sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000'] }),
    ).toThrow(/non-negative integer/);
    expect(() =>
      calculateSeveranceAllowance({ totalWorkedMonths: 3, sixMonthWages: [] }),
    ).toThrow(/between 1 and 6/);
    expect(() =>
      calculateSeveranceAllowance({ totalWorkedMonths: 24, sixMonthWages: ['20000000'] }),
    ).toThrow(/all 6 consecutive/);
    expect(() =>
      calculateSeveranceAllowance({
        totalWorkedMonths: 24,
        sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000'],
      }),
    ).toThrow(/all 6 consecutive/);
    expect(() =>
      calculateSeveranceAllowance({
        totalWorkedMonths: 24,
        sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000', '10000000'],
      }),
    ).toThrow(/all 6 consecutive/);
  });
});

describe('calculateJobLossAllowance (Labor Code 2019 Arts. 42, 43, 47 & Decree 145 Art. 8)', () => {
  it('exports the expected Art. 42/43 and non-Art. 42/43 termination reasons', () => {
    expect(JOB_LOSS_TERMINATION_REASONS).toEqual([
      'organizational_restructuring',
      'economic_reasons',
      'merger_division_transfer',
      'other_non_art42_art43',
    ]);
  });

  it('awards the 2-month minimum floor for all eligible Art. 42/43 reasons, even with 0 qualifying months due to BHTN', () => {
    const wages = ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000'];

    for (const terminationReason of ['organizational_restructuring', 'economic_reasons', 'merger_division_transfer'] as const) {
      const zeroQualifying = calculateJobLossAllowance({
        totalWorkedMonths: 24,
        unemploymentInsuredMonths: 24,
        sixMonthWages: wages,
        terminationReason,
      });
      expect(zeroQualifying).toMatchObject({
        eligible: true,
        reason: null,
        qualifyingMonths: 0,
        qualifyingYears: '0',
        averageWage: '10000000',
        amount: '20000000',
        minimumFloorApplied: true,
        pitExemptAmount: '20000000',
        taxableExcess: '0',
      });
    }

    // 1.5 qualifying years (< 2 months) still triggers the 2-month floor with decimal.js ROUND_HALF_UP.
    // Avg = (10M * 5 + 10,000,002) / 6 = 10,000,000.3333... -> 2 * avg = 20,000,000.6666... -> 20000001.
    const floorWithPrecision = calculateJobLossAllowance({
      totalWorkedMonths: 36,
      unemploymentInsuredMonths: 18,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000002'],
    });
    expect(floorWithPrecision).toMatchObject({
      eligible: true,
      qualifyingMonths: 18,
      qualifyingYears: '1.5',
      amount: '20000001',
      minimumFloorApplied: true,
    });
    expect(floorWithPrecision.rulesUsed.map((r) => [r.id, r.confidence, r.status])).toEqual([
      ['job_loss.labor_code_art47@2021-01-01', 'primary', 'commentary'],
      ['job_loss.decree145_art8@2021-02-01', 'commentary', 'commentary'],
      ['severance.pit_exemption@2026-01-01', 'commentary', 'commentary'],
    ]);
    expect(floorWithPrecision.rulesUsed.every((r) => r.cite.includes('#2535'))).toBe(true);
  });

  it('beats the 2-month floor when qualifyingYears > 2 and splits PIT exempt vs taxable excess', () => {
    // 2 years exact (24 qualifying months) matches the 2-month floor without floor override.
    const exactTwoYears = calculateJobLossAllowance({
      totalWorkedMonths: 24,
      unemploymentInsuredMonths: 0,
      sixMonthWages: ['12000000', '12000000', '12000000', '12000000', '12000000', '12000000'],
      terminationReason: 'economic_reasons',
    });
    expect(exactTwoYears).toMatchObject({
      eligible: true,
      qualifyingYears: '2',
      amount: '24000000',
      minimumFloorApplied: false,
    });

    // 40 worked - 12 BHTN - 2 settled = 26 qualifying months -> 2.5 years.
    // Avg = (10M * 5 + 10,000,001) / 6 = 10,000,000.16666... -> 2.5 * avg = 25,000,000.4166... -> 25000000.
    const overFloor = calculateJobLossAllowance({
      totalWorkedMonths: 40,
      unemploymentInsuredMonths: 12,
      priorSettledMonths: 2,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000001'],
      paidAmount: '30000000',
      terminationReason: 'merger_division_transfer',
    });
    expect(overFloor).toMatchObject({
      eligible: true,
      qualifyingMonths: 26,
      qualifyingYears: '2.5',
      amount: '25000000',
      minimumFloorApplied: false,
      paidAmount: '30000000',
      pitExemptAmount: '25000000',
      taxableExcess: '5000000',
    });

    // Paying less than statutory keeps full paid amount PIT-exempt with 0 taxable excess.
    const underPaid = calculateJobLossAllowance({
      totalWorkedMonths: 30,
      unemploymentInsuredMonths: 0,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000'],
      paidAmount: '18000000',
    });
    expect(underPaid).toMatchObject({
      amount: '25000000',
      minimumFloorApplied: false,
      pitExemptAmount: '18000000',
      taxableExcess: '0',
    });
  });

  it('returns ineligible when totalWorkedMonths < 12 or termination reason is not Art. 42/43', () => {
    const under12 = calculateJobLossAllowance({
      totalWorkedMonths: 11,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000'],
      paidAmount: '15000000',
    });
    expect(under12).toMatchObject({
      eligible: false,
      reason: 'worked_under_12_months',
      qualifyingYears: '0',
      amount: '0',
      minimumFloorApplied: false,
      pitExemptAmount: '0',
      taxableExcess: '15000000',
    });

    const nonArt42 = calculateJobLossAllowance({
      totalWorkedMonths: 36,
      sixMonthWages: ['12000000', '12000000', '12000000', '12000000', '12000000', '12000000'],
      terminationReason: 'other_non_art42_art43',
      paidAmount: '12000000',
    });
    expect(nonArt42).toMatchObject({
      eligible: false,
      reason: 'not_job_loss_reason',
      qualifyingYears: '0',
      amount: '0',
      minimumFloorApplied: false,
      pitExemptAmount: '0',
      taxableExcess: '12000000',
    });

    const under6 = calculateJobLossAllowance({
      totalWorkedMonths: 4,
      sixMonthWages: ['10000000', '10000000', '10000000', '10000000'],
    });
    expect(under6).toMatchObject({
      eligible: false,
      reason: 'worked_under_12_months',
      averageWage: '10000000',
      amount: '0',
      minimumFloorApplied: false,
    });
  });

  it('rejects invalid month counts, unknown reasons, or partial wage history', () => {
    expect(() =>
      calculateJobLossAllowance({ totalWorkedMonths: -1, sixMonthWages: ['10000000'] }),
    ).toThrow(/non-negative integer/);
    expect(() =>
      calculateJobLossAllowance({
        totalWorkedMonths: 24,
        sixMonthWages: ['10000000', '10000000', '10000000', '10000000', '10000000', '10000000'],
        terminationReason: 'unknown_reason' as never,
      }),
    ).toThrow(/Unknown terminationReason/);
    expect(() =>
      calculateJobLossAllowance({ totalWorkedMonths: 12, sixMonthWages: ['10000000'] }),
    ).toThrow(/all 6 consecutive/);
  });
});

describe('calculateThirteenthMonthSalary (plan section 7 & rows 3, 11)', () => {
  it('prorates explicit workedMonths with ROUND_HALF_UP and sets tax/insurance flags', () => {
    const full = calculateThirteenthMonthSalary({ baseWage: '18000000', workedMonths: 12 });
    expect(full).toMatchObject({
      amount: '18000000',
      workedMonths: '12',
      taxableInPaymentMonth: true,
      includedInCompulsoryInsurance: false,
    });
    expect(full.rulesUsed[0]).toMatchObject({ planRow: 3, status: 'commentary' });
    expect(full.rulesUsed[0]?.cite).toContain('#2535');

    // 10,000,002 * 6.5 / 12 = 5,416,667.75 -> 5416668 (ROUND_HALF_UP); check exact .5 case: 10000002 * 1 / 12 = 833333.5 -> 833334.
    const halfUp = calculateThirteenthMonthSalary({ baseWage: '10000002', workedMonths: '1' });
    expect(halfUp.amount).toBe('833334');

    const fractional = calculateThirteenthMonthSalary({ baseWage: '12000000', workedMonths: '6.5' });
    expect(fractional.amount).toBe('6500000');
  });

  it('counts calendar months in year meeting minDaysForMonth (default 15)', () => {
    // 2026-01-17..2026-01-31 = 15 days -> Jan counts (12 months).
    const jan15Days = calculateThirteenthMonthSalary({ baseWage: '24000000', year: 2026, hireDate: '2026-01-17' });
    expect(jan15Days.workedMonths).toBe('12');
    expect(jan15Days.amount).toBe('24000000');

    // 2026-01-18..2026-01-31 = 14 days -> Jan skipped (11 months).
    const jan14Days = calculateThirteenthMonthSalary({ baseWage: '24000000', year: 2026, hireDate: '2026-01-18' });
    expect(jan14Days.workedMonths).toBe('11');
    expect(jan14Days.amount).toBe('22000000');

    // Leap-year February 2024 has 29 days: 2024-02-15..2024-02-29 = 15 days -> Feb counts!
    const leapFeb = calculateThirteenthMonthSalary({
      baseWage: '12000000',
      year: 2024,
      hireDate: '2024-02-15',
      endDate: '2024-06-14',
    });
    // Feb (15), Mar (31), Apr (30), May (31) = 4 months; Jun 1..14 = 14 days (skipped).
    expect(leapFeb.workedMonths).toBe('4');
    expect(leapFeb.amount).toBe('4000000');

    // Custom minDaysForMonth = 20.
    const customThreshold = calculateThirteenthMonthSalary({
      baseWage: '12000000',
      year: 2026,
      hireDate: '2026-01-15',
      minDaysForMonth: 20,
    });
    // Jan 15..31 = 17 days (< 20), Feb..Dec = 11 months.
    expect(customThreshold.workedMonths).toBe('11');
  });

  it('rejects invalid dates and out-of-range inputs', () => {
    expect(() =>
      calculateThirteenthMonthSalary({ baseWage: '12000000', year: 2026, hireDate: '2026-02-30' }),
    ).toThrow(/Invalid hireDate calendar date/);
    expect(() =>
      calculateThirteenthMonthSalary({ baseWage: '12000000', year: 2026, hireDate: '2026-06-01', endDate: '2026-05-31' }),
    ).toThrow(/cannot be earlier than hireDate/);
    expect(() =>
      calculateThirteenthMonthSalary({ baseWage: '12000000', workedMonths: '13' }),
    ).toThrow(/cannot exceed 12/);
  });
});

describe('analyzeContractRenewalHistory (Labor Code 2019 Art. 20(2), #6011)', () => {
  it('distinguishes mid-term wage raises from consecutive fixed-term contracts and resets on indefinite conversion', () => {
    expect(addCalendarDaysIso('2026-02-28', 1)).toBe('2026-03-01');
    expect(addCalendarDaysIso('2024-02-28', 1)).toBe('2024-02-29');

    // Empty or probation-only 'none' history -> 0 definite-term contracts, recommends 1st fixed-term.
    expect(
      analyzeContractRenewalHistory([
        {
          effectiveFrom: '2026-01-01',
          contractType: 'none',
          termMonths: null,
          contractEndOn: null,
          fixedTermSequence: null,
          probationEndOn: '2026-03-01',
        },
      ]),
    ).toEqual({
      consecutiveFixedTermCount: 0,
      activeContractStartDate: '2026-01-01',
      activeFixedTermEndOn: null,
      activeFixedTermSequence: null,
      mustConvertToIndefinite: false,
      nextFixedTermSequence: 1,
      recommendedContractType: 'fixed_term',
    });

    // 1st fixed-term contract + mid-term raise on same contract -> still 1 consecutive contract and original start date preserved.
    expect(
      analyzeContractRenewalHistory([
        { effectiveFrom: '2026-01-01', contractType: 'fixed_term', termMonths: 12, contractEndOn: '2026-12-31', fixedTermSequence: 1 },
        { effectiveFrom: '2026-06-01', contractType: 'fixed_term', termMonths: 12, contractEndOn: '2026-12-31', fixedTermSequence: 1 },
      ]),
    ).toEqual({
      consecutiveFixedTermCount: 1,
      activeContractStartDate: '2026-01-01',
      activeFixedTermEndOn: '2026-12-31',
      activeFixedTermSequence: 1,
      mustConvertToIndefinite: false,
      nextFixedTermSequence: 2,
      recommendedContractType: 'fixed_term',
    });

    // Substantive under-one-month contracts also count under Art. 20(2).
    expect(
      analyzeContractRenewalHistory([
        { effectiveFrom: '2026-01-01', contractType: 'fixed_term', termMonths: 12, contractEndOn: '2026-12-31', fixedTermSequence: 1 },
        { effectiveFrom: '2027-01-01', contractType: 'none', contractForm: 'electronic', termMonths: null, contractEndOn: '2027-01-20', fixedTermSequence: null, probationEndOn: null },
      ]),
    ).toEqual({
      consecutiveFixedTermCount: 2,
      activeContractStartDate: '2027-01-01',
      activeFixedTermEndOn: '2027-01-20',
      activeFixedTermSequence: null,
      mustConvertToIndefinite: true,
      nextFixedTermSequence: null,
      recommendedContractType: 'indefinite',
    });

    // 2 consecutive fixed-term contracts -> mustConvertToIndefinite = true.
    expect(
      analyzeContractRenewalHistory([
        { effectiveFrom: '2026-01-01', contractType: 'fixed_term', termMonths: 12, contractEndOn: '2026-12-31', fixedTermSequence: 1 },
        { effectiveFrom: '2027-01-01', contractType: 'fixed_term', termMonths: 12, contractEndOn: '2027-12-31', fixedTermSequence: 2 },
      ]),
    ).toEqual({
      consecutiveFixedTermCount: 2,
      activeContractStartDate: '2027-01-01',
      activeFixedTermEndOn: '2027-12-31',
      activeFixedTermSequence: 2,
      mustConvertToIndefinite: true,
      nextFixedTermSequence: null,
      recommendedContractType: 'indefinite',
    });

    // Converting to indefinite resets the streak back to 0.
    expect(
      analyzeContractRenewalHistory([
        { effectiveFrom: '2026-01-01', contractType: 'fixed_term', termMonths: 12, contractEndOn: '2026-12-31', fixedTermSequence: 1 },
        { effectiveFrom: '2027-01-01', contractType: 'fixed_term', termMonths: 12, contractEndOn: '2027-12-31', fixedTermSequence: 2 },
        { effectiveFrom: '2028-01-01', contractType: 'indefinite', termMonths: null, contractEndOn: null, fixedTermSequence: null },
      ]),
    ).toEqual({
      consecutiveFixedTermCount: 0,
      activeContractStartDate: '2028-01-01',
      activeFixedTermEndOn: null,
      activeFixedTermSequence: null,
      mustConvertToIndefinite: false,
      nextFixedTermSequence: 1,
      recommendedContractType: 'fixed_term',
    });

    // Probation conversion inside an active 1st fixed-term contract preserves contractEndOn & sequence 1,
    // and renewing an existing indefinite contract keeps contractType='indefinite'.
    expect(
      resolveSuggestedRenewalSchedule({
        mode: 'probation_conversion',
        latestEffectiveFrom: '2026-01-01',
        latestContractType: 'fixed_term',
        latestTermMonths: 12,
        latestContractEndOn: '2026-12-31',
        latestProbationEndOn: '2026-01-25',
        todayVn: '2026-01-25',
        art20: { mustConvertToIndefinite: false, recommendedContractType: 'fixed_term', nextFixedTermSequence: 2, activeFixedTermSequence: 1 },
      }),
    ).toEqual({
      effectiveFrom: '2026-01-26',
      contractType: 'fixed_term',
      termMonths: 12,
      contractEndOn: '2026-12-31',
      fixedTermSequence: 1,
    });
    expect(
      resolveSuggestedRenewalSchedule({
        mode: 'contract_renewal',
        latestEffectiveFrom: '2026-01-01',
        latestContractType: 'indefinite',
        latestTermMonths: null,
        latestContractEndOn: null,
        latestProbationEndOn: null,
        todayVn: '2026-06-01',
        art20: { mustConvertToIndefinite: false, recommendedContractType: 'fixed_term', nextFixedTermSequence: 1, activeFixedTermSequence: null },
      }),
    ).toEqual({
      effectiveFrom: '2026-06-01',
      contractType: 'indefinite',
      termMonths: null,
      contractEndOn: null,
      fixedTermSequence: null,
    });
  });
});

describe('evaluateArt20OverdueConversion (Labor Code 2019 Art. 20(2)(b), #8748)', () => {
  it('evaluates pre-expiry, day 0, day 30 deadline, day 31+ auto-indefinite, and consecutive count >= 2', () => {
    expect(CONTRACT_EXPIRY_AUTO_INDEFINITE_DAYS).toBe(30);

    // Pre-expiry (10 days left) on 1st fixed-term contract
    const preExpiry = evaluateArt20OverdueConversion({
      contractEndOn: '2026-03-31',
      asOf: '2026-03-21',
      consecutiveFixedTermCount: 1,
    });
    expect(preExpiry).toMatchObject({
      daysPastExpiry: -10,
      conversionDeadlineOn: '2026-04-30',
      within30dDeadline: false,
      art20AutoIndefiniteTriggered: false,
      mustConvertToIndefinite: false,
    });

    // Day 0 (exact expiry date): within 30-day deadline, not auto-indefinite yet
    const day0 = evaluateArt20OverdueConversion({
      contractEndOn: '2026-03-31',
      asOf: '2026-03-31',
      consecutiveFixedTermCount: 1,
    });
    expect(day0).toMatchObject({
      daysPastExpiry: 0,
      conversionDeadlineOn: '2026-04-30',
      within30dDeadline: true,
      art20AutoIndefiniteTriggered: false,
      mustConvertToIndefinite: false,
    });

    // Day 30 (exact 30th day past expiry): still within 30-day statutory deadline
    const day30 = evaluateArt20OverdueConversion({
      contractEndOn: '2026-03-31',
      asOf: '2026-04-30',
      consecutiveFixedTermCount: 1,
    });
    expect(day30).toMatchObject({
      daysPastExpiry: 30,
      conversionDeadlineOn: '2026-04-30',
      within30dDeadline: true,
      art20AutoIndefiniteTriggered: false,
      mustConvertToIndefinite: false,
    });

    // Day 31 (past 30-day deadline): Art. 20(2)(b) triggers automatic indefinite conversion
    const day31 = evaluateArt20OverdueConversion({
      contractEndOn: '2026-03-31',
      asOf: '2026-05-01',
      consecutiveFixedTermCount: 1,
    });
    expect(day31).toMatchObject({
      daysPastExpiry: 31,
      conversionDeadlineOn: '2026-04-30',
      within30dDeadline: false,
      art20AutoIndefiniteTriggered: true,
      mustConvertToIndefinite: true,
    });

    // Consecutive count >= 2 forces mustConvertToIndefinite even within 30-day deadline
    const secondFixedWithin30d = evaluateArt20OverdueConversion({
      contractEndOn: '2026-03-31',
      asOf: '2026-04-10',
      consecutiveFixedTermCount: 2,
    });
    expect(secondFixedWithin30d).toMatchObject({
      daysPastExpiry: 10,
      within30dDeadline: true,
      art20AutoIndefiniteTriggered: false,
      mustConvertToIndefinite: true,
    });

    // Null contractEndOn (indefinite / probation-only)
    const noEnd = evaluateArt20OverdueConversion({
      contractEndOn: null,
      asOf: '2026-04-10',
      consecutiveFixedTermCount: 0,
    });
    expect(noEnd).toMatchObject({
      daysPastExpiry: null,
      conversionDeadlineOn: null,
      within30dDeadline: false,
      art20AutoIndefiniteTriggered: false,
      mustConvertToIndefinite: false,
    });
  });

  it('throws cleanly on invalid dates or negative consecutive count', () => {
    expect(() =>
      evaluateArt20OverdueConversion({
        contractEndOn: '2026-02-30',
        asOf: '2026-03-01',
        consecutiveFixedTermCount: 1,
      }),
    ).toThrow(/Invalid contractEndOn/);
    expect(() =>
      evaluateArt20OverdueConversion({
        contractEndOn: '2026-03-31',
        asOf: '2026-04-31',
        consecutiveFixedTermCount: 1,
      }),
    ).toThrow(/Invalid asOf/);
    expect(() =>
      evaluateArt20OverdueConversion({
        contractEndOn: '2026-03-31',
        asOf: '2026-04-01',
        consecutiveFixedTermCount: -1,
      }),
    ).toThrow(/non-negative integer/);
  });
});

describe('evaluateProbationExtensionCap (Labor Code 2019 Art. 25, #8748)', () => {
  it('enforces cumulative caps across all 4 role tiers (180d, 60d, 30d, and 6 working days)', () => {
    // 1. enterprise_manager: 180 calendar days (2026-01-01..2026-06-29 inclusive in non-leap 2026)
    const managerWithin = evaluateProbationExtensionCap({
      probationRoleTier: 'enterprise_manager',
      probationStartOn: '2026-01-01',
      currentProbationEndOn: '2026-04-30', // 31+28+31+30 = 120 days
      proposedExtendedUntil: '2026-06-29', // 180 days
    });
    expect(managerWithin).toMatchObject({
      unit: 'calendar_days',
      capDays: 180,
      usedDays: 120,
      remainingCapDays: 60,
      maxExtendedUntil: '2026-06-29',
      proposedTotalDays: 180,
      exceedsCap: false,
    });
    const managerOver = evaluateProbationExtensionCap({
      probationRoleTier: 'enterprise_manager',
      probationStartOn: '2026-01-01',
      currentProbationEndOn: '2026-04-30',
      proposedExtendedUntil: '2026-06-30', // 181 days
    });
    expect(managerOver.exceedsCap).toBe(true);
    expect(managerOver.proposedTotalDays).toBe(181);

    // 2. college_or_above: 60 calendar days (2026-01-01..2026-03-01)
    const collegeWithin = evaluateProbationExtensionCap({
      probationRoleTier: 'college_or_above',
      probationStartOn: '2026-01-01',
      currentProbationEndOn: '2026-01-30', // 30 days
      proposedExtendedUntil: '2026-03-01', // 60 days
    });
    expect(collegeWithin).toMatchObject({
      unit: 'calendar_days',
      capDays: 60,
      usedDays: 30,
      remainingCapDays: 30,
      maxExtendedUntil: '2026-03-01',
      proposedTotalDays: 60,
      exceedsCap: false,
    });
    const collegeOver = evaluateProbationExtensionCap({
      probationRoleTier: 'college_or_above',
      probationStartOn: '2026-01-01',
      currentProbationEndOn: '2026-03-02', // already 61 days
    });
    expect(collegeOver).toMatchObject({
      capDays: 60,
      usedDays: 61,
      remainingCapDays: 0,
      maxExtendedUntil: '2026-03-01',
      proposedTotalDays: null,
      exceedsCap: true,
    });

    // 3. intermediate_technical: 30 calendar days (2026-01-01..2026-01-30)
    const techWithin = evaluateProbationExtensionCap({
      probationRoleTier: 'intermediate_technical',
      probationStartOn: '2026-01-01',
      currentProbationEndOn: '2026-01-15', // 15 days
      proposedExtendedUntil: '2026-01-30', // 30 days
    });
    expect(techWithin).toMatchObject({
      unit: 'calendar_days',
      capDays: 30,
      usedDays: 15,
      remainingCapDays: 15,
      maxExtendedUntil: '2026-01-30',
      proposedTotalDays: 30,
      exceedsCap: false,
    });
    const techOver = evaluateProbationExtensionCap({
      probationRoleTier: 'intermediate_technical',
      probationStartOn: '2026-01-01',
      currentProbationEndOn: '2026-01-15',
      proposedExtendedUntil: '2026-01-31', // 31 days
    });
    expect(techOver.exceedsCap).toBe(true);
    expect(techOver.proposedTotalDays).toBe(31);

    // 4. other: 6 working days (default Mon-Sat excludes Sunday)
    // 2026-01-06 is Tuesday -> Tue(1), Wed(2), Thu(3), Fri(4), Sat(5), Sun(skip), Mon 2026-01-12 (6)
    const otherWithin = evaluateProbationExtensionCap({
      probationRoleTier: 'other',
      probationStartOn: '2026-01-06',
      currentProbationEndOn: '2026-01-09', // Tue..Fri = 4 working days
      proposedExtendedUntil: '2026-01-12', // 6 working days across Sunday
    });
    expect(otherWithin).toMatchObject({
      unit: 'working_days',
      capDays: 6,
      usedDays: 4,
      remainingCapDays: 2,
      maxExtendedUntil: '2026-01-12',
      proposedTotalDays: 6,
      exceedsCap: false,
    });

    const otherOver = evaluateProbationExtensionCap({
      probationRoleTier: 'other',
      probationStartOn: '2026-01-06',
      currentProbationEndOn: '2026-01-09',
      proposedExtendedUntil: '2026-01-13', // 7 working days
    });
    expect(otherOver.exceedsCap).toBe(true);
    expect(otherOver.proposedTotalDays).toBe(7);

    // Optional Mon-Fri workweek skips Saturday & Sunday:
    // 2026-01-06 (Tue): Tue(1), Wed(2), Thu(3), Fri(4), Sat(skip), Sun(skip), Mon 12(5), Tue 13(6)
    const otherMonFri = evaluateProbationExtensionCap({
      probationRoleTier: 'other',
      probationStartOn: '2026-01-06',
      currentProbationEndOn: '2026-01-09',
      proposedExtendedUntil: '2026-01-13',
      workweek: 'mon_fri',
    });
    expect(otherMonFri).toMatchObject({
      unit: 'working_days',
      capDays: 6,
      usedDays: 4,
      remainingCapDays: 2,
      maxExtendedUntil: '2026-01-13',
      proposedTotalDays: 6,
      exceedsCap: false,
    });
  });

  it('rejects invalid dates, unknown role tier, or end before start', () => {
    expect(() =>
      evaluateProbationExtensionCap({
        probationRoleTier: 'unknown' as never,
        probationStartOn: '2026-01-01',
        currentProbationEndOn: '2026-01-10',
      }),
    ).toThrow(/Unknown probationRoleTier/);

    expect(() =>
      evaluateProbationExtensionCap({
        probationRoleTier: 'college_or_above',
        probationStartOn: '2026-01-10',
        currentProbationEndOn: '2026-01-05',
      }),
    ).toThrow(/cannot be earlier than probationStartOn/);
  });
});
