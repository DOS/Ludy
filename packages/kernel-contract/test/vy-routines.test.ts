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
});
