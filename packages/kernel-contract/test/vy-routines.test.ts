// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  VY_ROUTINE_STARTERS,
  computeNextRoutineRunAt,
  parseRoutineCron,
  validateRoutineSchedule,
} from '../src/vy-routines.ts';

describe('Vy Routines cron parsing and schedule expansion', () => {
  it('expands start/step syntax up to the field maximum', () => {
    const parsed = parseRoutineCron('0 8/2 * * *');
    expect(parsed).not.toBeNull();
    expect([...parsed!.hours].sort((a, b) => a - b)).toEqual([8, 10, 12, 14, 16, 18, 20, 22]);

    // 2026-12-28T08:00:00+07:00 -> next run is 2026-12-28T10:00:00+07:00 (03:00:00Z).
    const next = computeNextRoutineRunAt(
      'custom_cron',
      '0 8/2 * * *',
      'Asia/Ho_Chi_Minh',
      new Date('2026-12-28T01:00:00.000Z'),
    );
    expect(next?.toISOString()).toBe('2026-12-28T03:00:00.000Z');
  });

  it('rejects sub-hourly minute expressions', () => {
    expect(parseRoutineCron('*/15 * * * *')).toBeNull();
    expect(parseRoutineCron('0,30 8 * * *')).toBeNull();
  });

  it('wires weekly_cash_risk_check as custom read-only starter while keeping weekly_receivables_cash_risk unchanged (#14044)', () => {
    const cashRisk = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_cash_risk_check');
    expect(cashRisk).toBeDefined();
    expect(cashRisk!.persistedStarterKind).toBe('custom');
    expect(cashRisk!.scheduleKind).toBe('weekly');
    expect(cashRisk!.scheduleCron).toBe('0 8 * * 2');
    expect(cashRisk!.coworkerPlan).toEqual([
      { stepKey: 'ly_cash_risk', coworkerKey: 'finance', domainRead: 'finance_cash_risk', actionKind: 'none' },
    ]);
    expect(validateRoutineSchedule(cashRisk!.scheduleKind, cashRisk!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    // 2026-12-28 is Monday 08:00+07:00 -> next Tuesday 08:00+07:00 is 2026-12-29T01:00:00.000Z.
    const nextCashRisk = computeNextRoutineRunAt(
      cashRisk!.scheduleKind,
      cashRisk!.scheduleCron,
      'Asia/Ho_Chi_Minh',
      new Date('2026-12-28T01:00:00.000Z'),
    );
    expect(nextCashRisk?.toISOString()).toBe('2026-12-29T01:00:00.000Z');

    const receivables = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_receivables_cash_risk');
    expect(receivables).toBeDefined();
    expect(receivables!.persistedStarterKind).toBeUndefined();
    expect(receivables!.scheduleKind).toBe('weekly');
    expect(receivables!.scheduleCron).toBe('0 9 * * 3');
    expect(receivables!.coworkerPlan).toEqual([
      { stepKey: 'ly_receivables', coworkerKey: 'finance', domainRead: 'finance_receivables', actionKind: 'review_task' },
      { stepKey: 'ly_overview', coworkerKey: 'finance', domainRead: 'finance_overview', actionKind: 'none' },
    ]);
  });

  it('wires morning_ops_executive_digest as custom read-only cross-module starter under gm (#14387)', () => {
    const digest = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'morning_ops_executive_digest');
    expect(digest).toBeDefined();
    expect(digest!.persistedStarterKind).toBe('custom');
    expect(digest!.scheduleKind).toBe('weekdays');
    expect(digest!.scheduleCron).toBe('0 8 * * 1-5');
    expect(digest!.coworkerPlan).toEqual([
      { stepKey: 'vy_finance_overview', coworkerKey: 'gm', domainRead: 'finance_overview', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    expect(digest!.coworkerPlan.every((step) => step.coworkerKey === 'gm' && step.actionKind === 'none')).toBe(true);
    expect(validateRoutineSchedule(digest!.scheduleKind, digest!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    // 2026-12-27T17:00:00Z is Monday 2026-12-28T00:00:00+07:00 -> next run is Monday 08:00+07:00 (01:00Z).
    const nextRun = computeNextRoutineRunAt(
      digest!.scheduleKind,
      digest!.scheduleCron,
      'Asia/Ho_Chi_Minh',
      new Date('2026-12-27T17:00:00.000Z'),
    );
    expect(nextRun?.toISOString()).toBe('2026-12-28T01:00:00.000Z');
  });

  it('wires monthly_ops_close_pulse as custom read-only cross-module starter under gm (#14503)', () => {
    expect(VY_ROUTINE_STARTERS).toHaveLength(13);
    const closePulse = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'monthly_ops_close_pulse');
    expect(closePulse).toBeDefined();
    expect(closePulse!.persistedStarterKind).toBe('custom');
    expect(closePulse!.scheduleKind).toBe('monthly');
    expect(closePulse!.scheduleCron).toBe('0 8 1 * *');
    expect(closePulse!.coworkerPlan).toEqual([
      { stepKey: 'vy_month_close', coworkerKey: 'gm', domainRead: 'finance_month_close_status', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    expect(closePulse!.coworkerPlan.every((step) => step.coworkerKey === 'gm' && step.actionKind === 'none')).toBe(true);
    expect(validateRoutineSchedule(closePulse!.scheduleKind, closePulse!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    // 2026-12-28T01:00:00Z -> next 1st of month at 08:00+07:00 is 2027-01-01T01:00:00.000Z.
    const nextRun = computeNextRoutineRunAt(
      closePulse!.scheduleKind,
      closePulse!.scheduleCron,
      'Asia/Ho_Chi_Minh',
      new Date('2026-12-28T01:00:00.000Z'),
    );
    expect(nextRun?.toISOString()).toBe('2027-01-01T01:00:00.000Z');
  });

  it('wires weekly_compliance_and_contracts_check as custom read-only cross-module starter under gm (#14532)', () => {
    expect(VY_ROUTINE_STARTERS).toHaveLength(13);
    const compliance = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_compliance_and_contracts_check');
    expect(compliance).toBeDefined();
    expect(compliance!.persistedStarterKind).toBe('custom');
    expect(compliance!.scheduleKind).toBe('weekly');
    expect(compliance!.scheduleCron).toBe('30 8 * * 1');
    expect(compliance!.coworkerPlan).toEqual([
      { stepKey: 'vy_tax_calendar', coworkerKey: 'gm', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    expect(compliance!.coworkerPlan.every((step) => step.coworkerKey === 'gm' && step.actionKind === 'none')).toBe(true);
    expect(validateRoutineSchedule(compliance!.scheduleKind, compliance!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    // 2026-12-28T01:00:00Z is Monday 08:00+07:00 -> next Monday 08:30+07:00 is 2026-12-28T01:30:00.000Z.
    const nextRun = computeNextRoutineRunAt(
      compliance!.scheduleKind,
      compliance!.scheduleCron,
      'Asia/Ho_Chi_Minh',
      new Date('2026-12-28T01:00:00.000Z'),
    );
    expect(nextRun?.toISOString()).toBe('2026-12-28T01:30:00.000Z');
  });
});
