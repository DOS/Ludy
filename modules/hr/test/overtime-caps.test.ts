// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38A S38A-2 unit tests (#9862):
// Pure deterministic Vietnam Labor Code 2019 Art. 107 OT Cap Engine (`evaluateLaborCodeArt107Caps`)
// and shift-template net hours calculation (`shiftTemplateNetHours`), using decimal.js precision.
import { describe, expect, it } from 'vitest';
import {
  ART_107_ANNUAL_RULE_REF,
  ART_107_DAILY_RULE_REF,
  ART_107_MONTHLY_RULE_REF,
  deduplicateOtCapWarnings,
  evaluateLaborCodeArt107Caps,
  normalizeAnnualCapHours,
  shiftTemplateNetHours,
} from '../src/overtime-caps.ts';

describe('Vietnam Labor Code 2019 Art. 107 OT Cap Engine (#9862)', () => {
  it('returns zero warnings when well within daily (12h), monthly (40h), and annual (200h) limits', () => {
    const res = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: '8',
      existingDailyOtHours: '0',
      additionalOtHours: '2',
      existingMonthlyOtHours: '10',
      existingAnnualOtHours: '40',
      annualCapHours: 200,
    });

    expect(res.dailyCombinedHours).toBe('10.00');
    expect(res.dailyLimitHours).toBe('12.00');
    expect(res.exceedsDailyCombinedCap).toBe(false);
    expect(res.monthlyOtHours).toBe('12.00');
    expect(res.monthlyRemainingHours).toBe('28.00');
    expect(res.nearMonthlyCap).toBe(false);
    expect(res.exceedsMonthlyCap).toBe(false);
    expect(res.annualOtHours).toBe('42.00');
    expect(res.annualLimitHours).toBe(200);
    expect(res.annualRemainingHours).toBe('158.00');
    expect(res.nearAnnualCap).toBe(false);
    expect(res.exceedsAnnualCap).toBe(false);
    expect(res.warnings).toEqual([]);
  });

  it('enforces Art. 107(2)(b) daily combined <= 12h boundary exactly without float drift', () => {
    const exact12 = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: '8.1',
      existingDailyOtHours: '0.2',
      additionalOtHours: '3.7',
      existingMonthlyOtHours: '0',
      existingAnnualOtHours: '0',
    });
    expect(exact12.dailyCombinedHours).toBe('12.00');
    expect(exact12.exceedsDailyCombinedCap).toBe(false);
    expect(exact12.warnings).toEqual([]);

    const over12 = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: '8',
      existingDailyOtHours: '1.5',
      additionalOtHours: '3',
      existingMonthlyOtHours: '5',
      existingAnnualOtHours: '10',
    });
    expect(over12.dailyCombinedHours).toBe('12.50');
    expect(over12.exceedsDailyCombinedCap).toBe(true);
    expect(over12.warnings).toEqual([
      {
        code: 'daily_combined_12h_exceeded',
        severity: 'critical',
        actualHours: '12.50',
        limitHours: '12.00',
        percentOfCap: 104.2,
        ruleRef: ART_107_DAILY_RULE_REF,
      },
    ]);
  });

  it('triggers monthly >= 80% (32h) warn and > 40h critical thresholds cleanly', () => {
    const below32 = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '31.99',
      existingAnnualOtHours: '31.99',
    });
    expect(below32.nearMonthlyCap).toBe(false);
    expect(below32.exceedsMonthlyCap).toBe(false);
    expect(below32.warnings).toEqual([]);

    const exact32 = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '30',
      additionalOtHours: '2',
      existingAnnualOtHours: '30',
    });
    expect(exact32.monthlyOtHours).toBe('32.00');
    expect(exact32.monthlyRemainingHours).toBe('8.00');
    expect(exact32.nearMonthlyCap).toBe(true);
    expect(exact32.exceedsMonthlyCap).toBe(false);
    expect(exact32.warnings).toEqual([
      {
        code: 'monthly_ot_near_cap',
        severity: 'warn',
        actualHours: '32.00',
        limitHours: '40.00',
        percentOfCap: 80,
        ruleRef: ART_107_MONTHLY_RULE_REF,
      },
    ]);

    const exact40 = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '38',
      additionalOtHours: '2',
      existingAnnualOtHours: '38',
    });
    expect(exact40.nearMonthlyCap).toBe(true);
    expect(exact40.exceedsMonthlyCap).toBe(false);
    expect(exact40.monthlyRemainingHours).toBe('0.00');

    const over40 = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '38',
      additionalOtHours: '2.5',
      existingAnnualOtHours: '38',
    });
    expect(over40.monthlyOtHours).toBe('40.50');
    expect(over40.nearMonthlyCap).toBe(false);
    expect(over40.exceedsMonthlyCap).toBe(true);
    expect(over40.monthlyRemainingHours).toBe('0.00');
    expect(over40.warnings).toEqual([
      {
        code: 'monthly_ot_exceeded',
        severity: 'critical',
        actualHours: '40.50',
        limitHours: '40.00',
        percentOfCap: 101.3,
        ruleRef: ART_107_MONTHLY_RULE_REF,
      },
    ]);
  });

  it('enforces both 200h default and 300h statutory annual caps with 80% near-cap warnings', () => {
    const near200 = evaluateLaborCodeArt107Caps({
      existingAnnualOtHours: '158',
      additionalOtHours: '2',
      annualCapHours: 200,
    });
    expect(near200.annualOtHours).toBe('160.00');
    expect(near200.nearAnnualCap).toBe(true);
    expect(near200.exceedsAnnualCap).toBe(false);
    expect(near200.warnings).toEqual([
      {
        code: 'annual_ot_near_cap',
        severity: 'warn',
        actualHours: '160.00',
        limitHours: '200.00',
        percentOfCap: 80,
        ruleRef: ART_107_ANNUAL_RULE_REF,
      },
    ]);

    const under300 = evaluateLaborCodeArt107Caps({
      existingAnnualOtHours: '210',
      additionalOtHours: '2',
      annualCapHours: 300,
    });
    expect(under300.nearAnnualCap).toBe(false);
    expect(under300.exceedsAnnualCap).toBe(false);
    expect(under300.annualRemainingHours).toBe('88.00');

    const near300 = evaluateLaborCodeArt107Caps({
      existingAnnualOtHours: '238',
      additionalOtHours: '2',
      annualCapHours: 300,
    });
    expect(near300.nearAnnualCap).toBe(true);
    expect(near300.exceedsAnnualCap).toBe(false);

    const over300 = evaluateLaborCodeArt107Caps({
      existingAnnualOtHours: '299',
      additionalOtHours: '2',
      annualCapHours: 300,
    });
    expect(over300.exceedsAnnualCap).toBe(true);
    expect(over300.annualRemainingHours).toBe('0.00');
    expect(over300.warnings[0]?.code).toBe('annual_ot_exceeded');
    expect(over300.warnings[0]?.severity).toBe('critical');
  });

  it('normalizes annual cap hours safely and computes shift template net hours including overnight', () => {
    expect(normalizeAnnualCapHours(300)).toBe(300);
    expect(normalizeAnnualCapHours(200)).toBe(200);
    expect(normalizeAnnualCapHours(null)).toBe(200);
    expect(normalizeAnnualCapHours(999)).toBe(200);

    // 08:00 - 17:00 with 60 min break = 8.00h
    expect(
      shiftTemplateNetHours({
        start_minute: 480,
        end_minute: 1020,
        break_minutes: 60,
        crosses_midnight: false,
      }).toFixed(2),
    ).toBe('8.00');

    // Overnight 22:00 - 06:00 with 30 min break = 7.50h
    expect(
      shiftTemplateNetHours({
        start_minute: 1320,
        end_minute: 360,
        break_minutes: 30,
        crosses_midnight: true,
      }).toFixed(2),
    ).toBe('7.50');
  });

  it('deduplicates warnings keeping highest severity and largest actualHours per code', () => {
    const deduped = deduplicateOtCapWarnings([
      {
        code: 'monthly_ot_near_cap',
        severity: 'warn',
        actualHours: '32.00',
        limitHours: '40.00',
        percentOfCap: 80,
        ruleRef: ART_107_MONTHLY_RULE_REF,
      },
      {
        code: 'monthly_ot_near_cap',
        severity: 'warn',
        actualHours: '36.50',
        limitHours: '40.00',
        percentOfCap: 91.3,
        ruleRef: ART_107_MONTHLY_RULE_REF,
      },
    ]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.actualHours).toBe('36.50');
  });
});
