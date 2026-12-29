// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  GLOBAL_BOOKS_HEALTH_RUBRIC,
  VN_BOOKS_HEALTH_RUBRIC,
  computeBooksHealth,
  computeGraduatedDeduction,
  countBankBalanceBreaks,
  countMonthCloseReadiness,
  countTaxRiskBlockers,
} from '../src/books-health.ts';

describe('computeBooksHealth (Books Health 2.0)', () => {
  it('sums maxWeight to exactly 100 for both Vietnam and Global rubrics', () => {
    const vnSum = VN_BOOKS_HEALTH_RUBRIC.reduce((sum, entry) => sum + entry.maxWeight, 0);
    const globalSum = GLOBAL_BOOKS_HEALTH_RUBRIC.reduce((sum, entry) => sum + entry.maxWeight, 0);
    expect(vnSum).toBe(100);
    expect(globalSum).toBe(100);
  });

  it('returns healthy 100/100 when all signals are 0 on both Vietnam and Global packs', () => {
    const vn = computeBooksHealth({
      unmatchedBankLines: 0,
      missingPurchaseInvoices: 0,
      pendingProposals: 0,
      taxRiskBlockers: 0,
      monthCloseReadiness: 0,
      bankBalanceBreaks: 0,
      negativeCashDays: 0,
      overdueCount: 0,
    });
    expect(vn.score).toBe(100);
    expect(vn.band).toBe('healthy');
    expect(vn.localizationPack).toBe('vn');
    expect(vn.bookCurrency).toBe('VND');
    expect(vn.purchasePeriod).toBeNull();
    expect(vn.priorityHint.kind).toBe('deterministic');
    expect(vn.priorityHint.topKey).toBeNull();
    expect(vn.priorityHint.hintCode).toBe('healthy');
    expect(vn.items.reduce((s, item) => s + (item.maxWeight ?? 0), 0)).toBe(100);
    expect(vn.items.reduce((s, item) => s + (item.recoverablePoints ?? 0), 0)).toBe(0);

    const global = computeBooksHealth(
      {
        unmatchedBankLines: 0,
        missingPurchaseInvoices: 99,
        pendingProposals: 0,
        taxRiskBlockers: 99,
        monthCloseReadiness: 0,
        bankBalanceBreaks: 0,
        negativeCashDays: 0,
        overdueCount: 0,
      },
      { localizationPack: 'global', bookCurrency: 'USD', locale: 'en' },
    );
    expect(global.score).toBe(100);
    expect(global.band).toBe('healthy');
    expect(global.localizationPack).toBe('global');
    expect(global.bookCurrency).toBe('USD');
    expect(global.priorityHint.hintCode).toBe('healthy');
    expect(global.priorityHint.text).toBe('All indicators are healthy.');
    expect(global.items.map((item) => item.key)).not.toContain('missing_purchase_invoices');
    expect(global.items.map((item) => item.key)).not.toContain('tax_risk_blockers');
    expect(global.items.reduce((s, item) => s + (item.maxWeight ?? 0), 0)).toBe(100);
  });

  it('monotonically raises score as unmatched bank lines decrease (clearing 8 of 10 lines)', () => {
    const counts = [10, 8, 5, 2, 1, 0];
    const vnScores = counts.map(
      (unmatchedBankLines) =>
        computeBooksHealth({
          unmatchedBankLines,
          missingPurchaseInvoices: 0,
          pendingProposals: 0,
          taxRiskBlockers: 0,
          monthCloseReadiness: 0,
        }).score,
    );
    for (let i = 1; i < vnScores.length; i += 1) {
      expect(vnScores[i]!).toBeGreaterThan(vnScores[i - 1]!);
    }

    const globalScores = counts.map(
      (unmatchedBankLines) =>
        computeBooksHealth(
          {
            unmatchedBankLines,
            missingPurchaseInvoices: 0,
            pendingProposals: 0,
            taxRiskBlockers: 0,
            monthCloseReadiness: 0,
          },
          { localizationPack: 'global', bookCurrency: 'USD', locale: 'en' },
        ).score,
    );
    for (let i = 1; i < globalScores.length; i += 1) {
      expect(globalScores[i]!).toBeGreaterThan(globalScores[i - 1]!);
    }
    expect(globalScores[0]).toBe(72); // 100 - 28
    expect(globalScores[3]).toBe(94); // 100 - 6 (clearing 8 of 10 recovers +22 pts)
    expect(globalScores[5]).toBe(100);
  });

  it('spans the full 0-100 range on both Vietnam and Global packs and keeps recoverablePoints summing to 100 - score', () => {
    const saturated = {
      unmatchedBankLines: 15,
      missingPurchaseInvoices: 12,
      pendingProposals: 8,
      taxRiskBlockers: 5,
      monthCloseReadiness: 6,
      bankBalanceBreaks: 4,
      negativeCashDays: 7,
      overdueCount: 6,
    };

    const vnFloor = computeBooksHealth(saturated, { localizationPack: 'vn', bookCurrency: 'VND', locale: 'vi' });
    expect(vnFloor.score).toBe(0);
    expect(vnFloor.band).toBe('critical');
    expect(vnFloor.items.reduce((s, item) => s + (item.recoverablePoints ?? 0), 0)).toBe(100);

    const globalFloor = computeBooksHealth(saturated, { localizationPack: 'global', bookCurrency: 'GBP', locale: 'en' });
    expect(globalFloor.score).toBe(0);
    expect(globalFloor.band).toBe('critical');
    expect(globalFloor.bookCurrency).toBe('GBP');
    expect(globalFloor.items.reduce((s, item) => s + (item.recoverablePoints ?? 0), 0)).toBe(100);

    const mixedGlobal = computeBooksHealth(
      {
        unmatchedBankLines: 4,
        missingPurchaseInvoices: 0,
        pendingProposals: 2,
        taxRiskBlockers: 0,
        monthCloseReadiness: 1,
        bankBalanceBreaks: 2,
        negativeCashDays: 1,
        overdueCount: 3,
      },
      { localizationPack: 'global', bookCurrency: 'EUR', locale: 'en' },
    );
    const totalRecoverable = mixedGlobal.items.reduce((s, item) => s + (item.recoverablePoints ?? 0), 0);
    expect(totalRecoverable).toBe(100 - mixedGlobal.score);
    expect(mixedGlobal.score).toBeGreaterThan(0);
    expect(mixedGlobal.score).toBeLessThan(100);
  });

  it('scores continuous-close drift signals (bank_balance_breaks, negative_cash_days, overdue_doc_requests)', () => {
    const result = computeBooksHealth(
      {
        unmatchedBankLines: 0,
        missingPurchaseInvoices: 0,
        pendingProposals: 0,
        taxRiskBlockers: 0,
        monthCloseReadiness: 0,
        bankBalanceBreaks: 2,
        negativeCashDays: 3,
        overdueCount: 4,
      },
      { localizationPack: 'global', bookCurrency: 'USD', locale: 'en' },
    );

    const breaks = result.items.find((i) => i.key === 'bank_balance_breaks');
    const negCash = result.items.find((i) => i.key === 'negative_cash_days');
    const overdue = result.items.find((i) => i.key === 'overdue_doc_requests');

    expect(breaks).toMatchObject({ count: 2, maxWeight: 18, weightDeducted: 12, recoverablePoints: 12, severity: 'critical' });
    expect(negCash).toMatchObject({ count: 3, maxWeight: 12, weightDeducted: 7, recoverablePoints: 7, severity: 'critical' });
    expect(overdue).toMatchObject({ count: 4, maxWeight: 12, weightDeducted: 10, recoverablePoints: 10, severity: 'critical' });
    expect(result.score).toBe(71);
    expect(result.band).toBe('attention');
    expect(result.priorityHint.topKey).toBe('bank_balance_breaks');
    expect(result.priorityHint.hintCode).toBe('bank_balance_breaks');
    expect(result.priorityHint.text).toBe('Prioritize reconciling bank balance breaks.');
  });

  it('never emits Vietnamese priority hint text when Global pack defaults to English or locale is en', () => {
    const nonAscii = /[^\x20-\x7E]/;
    const cases: Array<Partial<Parameters<typeof computeBooksHealth>[0]>> = [
      {},
      { unmatchedBankLines: 5 },
      { monthCloseReadiness: 3 },
      { bankBalanceBreaks: 2 },
      { negativeCashDays: 4 },
      { overdueCount: 3 },
      { pendingProposals: 4 },
    ];

    for (const partial of cases) {
      const result = computeBooksHealth(
        {
          unmatchedBankLines: 0,
          missingPurchaseInvoices: 0,
          pendingProposals: 0,
          taxRiskBlockers: 0,
          monthCloseReadiness: 0,
          ...partial,
        },
        { localizationPack: 'global', bookCurrency: 'USD' },
      );
      expect(result.priorityHint.text).not.toMatch(nonAscii);
      expect(result.priorityHint.text.length).toBeGreaterThan(0);
    }

    const vnEn = computeBooksHealth(
      {
        unmatchedBankLines: 0,
        missingPurchaseInvoices: 2,
        pendingProposals: 0,
        taxRiskBlockers: 0,
        monthCloseReadiness: 0,
      },
      'en',
    );
    expect(vnEn.priorityHint.text).toBe('Prioritize adding missing purchase invoices.');
    expect(vnEn.priorityHint.hintCode).toBe('missing_purchase_invoices');
    expect(vnEn.items.find((i) => i.key === 'missing_purchase_invoices')?.severity).toBe('warning');
  });

  it('sets critical severity at >=60% saturation and sanitizes negative or NaN counts', () => {
    const criticalBank = computeBooksHealth({
      unmatchedBankLines: 6,
      missingPurchaseInvoices: 0,
      pendingProposals: 0,
      taxRiskBlockers: 0,
      monthCloseReadiness: 0,
    });
    expect(criticalBank.items.find((i) => i.key === 'unmatched_bank_lines')?.severity).toBe('critical');
    expect(criticalBank.score).toBe(89); // 100 - round(18 * 6 / 10) = 89

    const sanitized = computeBooksHealth({
      unmatchedBankLines: -5,
      missingPurchaseInvoices: Number.NaN,
      pendingProposals: 0,
      taxRiskBlockers: -1,
      monthCloseReadiness: 0,
      bankBalanceBreaks: -2,
      negativeCashDays: Number.POSITIVE_INFINITY,
      overdueCount: -3,
    });
    expect(sanitized.score).toBe(100);
    expect(sanitized.overdueCount).toBe(0);

    expect(computeGraduatedDeduction(0, 20, 10)).toEqual({ weightDeducted: 0, severity: 'ok' });
    expect(computeGraduatedDeduction(1, 7, 5)).toEqual({ weightDeducted: 1, severity: 'warning' });
    expect(computeGraduatedDeduction(5, 7, 5)).toEqual({ weightDeducted: 7, severity: 'critical' });
  });

  it('counts bank balance breaks across matched and mismatched accounts', () => {
    expect(
      countBankBalanceBreaks([
        { matched: true, balanceBreakCount: 0 },
        { matched: false, balanceBreakCount: 0 },
        { matched: false, balanceBreakCount: 3 },
        { matched: true, balanceBreakCount: 2 },
      ]),
    ).toBe(6);
  });

  it('excludes bank/cash drift codes from taxRiskBlockers so VN orgs are never double-deducted', () => {
    expect(
      countTaxRiskBlockers([
        { hardBlocker: true, code: 'bank_112_balance_mismatch' },
        { hardBlocker: true, code: 'negative_cash_111_days' },
        { hardBlocker: true, code: 'bank_statement_balance_break' },
        { hardBlocker: true, code: 'output_vat_3331_mismatch' },
        { hardBlocker: false, code: 'unbooked_bank_lines' },
      ]),
    ).toBe(1);
  });

  it('defers period-end lock and vat close steps mid-month while counting them once the month is over', () => {
    const items = [
      { key: 'proposals', count: 2 },
      { key: 'bank', count: 3 },
      { key: 'cash', count: 1 },
      { key: 'vat', count: 1 },
      { key: 'lock', count: 1 },
      { key: 'advances', count: 0 },
      { key: 'marketplace', count: 1 },
    ];
    expect(countMonthCloseReadiness(items, { isGlobal: false, isMonthOver: false })).toBe(1); // marketplace only
    expect(countMonthCloseReadiness(items, { isGlobal: false, isMonthOver: true })).toBe(3); // vat + lock + marketplace
    expect(countMonthCloseReadiness(items, { isGlobal: true, isMonthOver: false })).toBe(0); // clean mid-month Global reaches 100
    expect(countMonthCloseReadiness(items, { isGlobal: true, isMonthOver: true })).toBe(1); // lock only
  });

  it('returns no_data band with score 0 and zero recoverable points when hasData is false', () => {
    const vn = computeBooksHealth(
      {
        hasData: false,
        unmatchedBankLines: 0,
        missingPurchaseInvoices: 0,
        pendingProposals: 0,
        taxRiskBlockers: 0,
        monthCloseReadiness: 2,
      },
      { localizationPack: 'vn', bookCurrency: 'VND', locale: 'vi' },
    );
    expect(vn.hasData).toBe(false);
    expect(vn.band).toBe('no_data');
    expect(vn.score).toBe(0);
    expect(vn.priorityHint.kind).toBe('deterministic');
    expect(vn.priorityHint.topKey).toBeNull();
    expect(vn.priorityHint.hintCode).toBe('no_data');
    expect(vn.priorityHint.text).toBe('Chưa có dữ liệu kế toán.');
    expect(vn.items.every((item) => item.count === 0 && item.recoverablePoints === 0)).toBe(true);

    const global = computeBooksHealth(
      {
        hasData: false,
        unmatchedBankLines: 0,
        missingPurchaseInvoices: 0,
        pendingProposals: 0,
        taxRiskBlockers: 0,
        monthCloseReadiness: 1,
      },
      { localizationPack: 'global', bookCurrency: 'USD', locale: 'en' },
    );
    expect(global.hasData).toBe(false);
    expect(global.band).toBe('no_data');
    expect(global.score).toBe(0);
    expect(global.priorityHint.hintCode).toBe('no_data');
    expect(global.priorityHint.text).toBe('No accounting data yet.');

    // Omitting hasData keeps backward-compatible default of true.
    const defaultActive = computeBooksHealth({
      unmatchedBankLines: 0,
      missingPurchaseInvoices: 0,
      pendingProposals: 0,
      taxRiskBlockers: 0,
      monthCloseReadiness: 0,
    });
    expect(defaultActive.hasData).toBe(true);
    expect(defaultActive.band).toBe('healthy');
    expect(defaultActive.score).toBe(100);
  });
});
