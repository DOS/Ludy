// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Decree 68/2026/ND-CP Art. 6.1-6.2 expense deductibility rules on 02/CNKD-TNCN-QTT (#6782).
import { describe, expect, it } from 'vitest';
import {
  HOUSEHOLD_CASH_LIMIT_VND,
  applyQttExpenseRules,
  evaluateQttExpenseLine,
  overrideKey,
  statusFromDecision,
  type QttExpenseCandidate,
  type QttExpenseOverrideRecord,
} from '../src/domain/household-qtt-expense-rules.ts';

const baseCandidate = (over: Partial<QttExpenseCandidate> = {}): QttExpenseCandidate => ({
  entryId: '00000000-0000-4000-8000-000000000001',
  lineNo: 1,
  date: '2026-06-15',
  accountCode: '642',
  group: 'other',
  reference: 'INV-001',
  description: 'Chi phí thuê mặt bằng tháng 6',
  memo: null,
  amount: '10000000',
  hasDocument: true,
  paidInCash: false,
  hasPitCounterparty: false,
  hasCompulsoryInsuranceCounterparty: false,
  hasWagesCounterparty: false,
  ...over,
});

describe('household QTT Decree 68 Art. 6.1-6.2 expense rules (#6782)', () => {
  it('allows a normal documented non-cash business expense', () => {
    expect(evaluateQttExpenseLine(baseCandidate())).toEqual([]);
  });

  it('flags no_document when no invoice/document is linked or text explicitly says missing document', () => {
    expect(evaluateQttExpenseLine(baseCandidate({ hasDocument: false, reference: null }))).toEqual(['no_document']);
    expect(evaluateQttExpenseLine(baseCandidate({ description: 'Mua vật tư không có hóa đơn' }))).toEqual(['no_document']);
    expect(evaluateQttExpenseLine(baseCandidate({ memo: 'No invoice attached' }))).toEqual(['no_document']);
  });

  it('enforces the exact 5,000,000 VND cash boundary (4,999,999 deductible vs 5,000,000 excluded)', () => {
    expect(HOUSEHOLD_CASH_LIMIT_VND).toBe('5000000');
    expect(evaluateQttExpenseLine(baseCandidate({ paidInCash: true, amount: '4999999' }))).toEqual([]);
    expect(evaluateQttExpenseLine(baseCandidate({ paidInCash: true, amount: '5000000' }))).toEqual(['cash_over_5m']);
    expect(evaluateQttExpenseLine(baseCandidate({ paidInCash: true, amount: '5000001' }))).toEqual(['cash_over_5m']);
    // Bank/non-cash payment >= 5,000,000 VND is deductible.
    expect(evaluateQttExpenseLine(baseCandidate({ paidInCash: false, amount: '5000000' }))).toEqual([]);
  });

  it('flags owner and family wages, while exempting their compulsory insurance contributions', () => {
    expect(
      evaluateQttExpenseLine(
        baseCandidate({
          accountCode: '6421',
          group: 'wages_insurance',
          description: 'Chi tiền lương chủ hộ tháng 6',
          hasWagesCounterparty: true,
        }),
      ),
    ).toEqual(['owner_family_wages']);

    expect(
      evaluateQttExpenseLine(
        baseCandidate({
          accountCode: '6421',
          description: 'Trả tiền công cho thành viên gia đình',
        }),
      ),
    ).toEqual(['owner_family_wages']);

    // Representative name match paired with wage term.
    expect(
      evaluateQttExpenseLine(
        baseCandidate({
          accountCode: '6421',
          description: 'Chi lương tháng 6 cho Nguyễn Văn A',
        }),
        { representativeName: 'Nguyễn Văn A' },
      ),
    ).toEqual(['owner_family_wages']);

    // Ordinary staff wages are deductible.
    expect(
      evaluateQttExpenseLine(
        baseCandidate({
          accountCode: '6421',
          group: 'wages_insurance',
          description: 'Chi lương nhân viên bán hàng tháng 6',
          hasWagesCounterparty: true,
        }),
        { representativeName: 'Nguyễn Văn A' },
      ),
    ).toEqual([]);

    // Compulsory insurance exception: BHXH/BHYT/BHTN for owner/family remains deductible.
    expect(
      evaluateQttExpenseLine(
        baseCandidate({
          accountCode: '6421',
          group: 'wages_insurance',
          description: 'Đóng BHXH bắt buộc cho chủ hộ',
          hasCompulsoryInsuranceCounterparty: true,
        }),
      ),
    ).toEqual([]);
    expect(
      evaluateQttExpenseLine(
        baseCandidate({
          accountCode: '6421',
          description: 'Bảo hiểm xã hội bắt buộc của chủ hộ và gia đình',
        }),
      ),
    ).toEqual([]);
  });

  it('flags administrative fines, tax penalties, and late-payment penalties', () => {
    expect(evaluateQttExpenseLine(baseCandidate({ accountCode: '811', description: 'Tiền phạt vi phạm hành chính' }))).toEqual(['fines']);
    expect(evaluateQttExpenseLine(baseCandidate({ accountCode: '811', description: 'Tiền chậm nộp thuế quý 1' }))).toEqual(['fines']);
    expect(evaluateQttExpenseLine(baseCandidate({ accountCode: '811', description: 'Late payment penalty' }))).toEqual(['fines']);
    // Avoid false positives on substrings like "define" or "refine".
    expect(evaluateQttExpenseLine(baseCandidate({ description: 'Refine packaging design service' }))).toEqual([]);
  });

  it('flags personal and family non-business expenses', () => {
    expect(evaluateQttExpenseLine(baseCandidate({ description: 'Chi tiêu cá nhân mua đồ gia dụng' }))).toEqual(['personal_expense']);
    expect(evaluateQttExpenseLine(baseCandidate({ description: 'Chi phí sinh hoạt gia đình tháng 6' }))).toEqual(['personal_expense']);
    expect(evaluateQttExpenseLine(baseCandidate({ memo: 'Personal expense non-business' }))).toEqual(['personal_expense']);
  });

  it('flags household own PIT while allowing employee PIT withholding entries', () => {
    expect(evaluateQttExpenseLine(baseCandidate({ description: 'Tạm nộp thuế TNCN của hộ quý 2' }))).toEqual(['household_pit']);
    expect(evaluateQttExpenseLine(baseCandidate({ description: 'Nộp thuế thu nhập cá nhân', hasPitCounterparty: true }))).toEqual(['household_pit']);
    expect(evaluateQttExpenseLine(baseCandidate({ description: 'Khấu trừ thuế TNCN nhân viên tháng 6', hasPitCounterparty: true }))).toEqual([]);
  });

  it('applies default exclusion, confirmed_excluded, and overridden_deductible with decimal.js precision', () => {
    const c1 = baseCandidate({ entryId: '00000000-0000-4000-8000-000000000011', lineNo: 1, group: 'materials_goods', amount: '12000000', paidInCash: true });
    const c2 = baseCandidate({ entryId: '00000000-0000-4000-8000-000000000012', lineNo: 1, group: 'other', amount: '3500000', description: 'Tiền phạt chậm nộp thuế' });
    const c3 = baseCandidate({ entryId: '00000000-0000-4000-8000-000000000013', lineNo: 2, group: 'other', amount: '4000000', hasDocument: false, reference: null });
    const c4 = baseCandidate({ entryId: '00000000-0000-4000-8000-000000000014', lineNo: 1, group: 'materials_goods', amount: '8000000' }); // deductible

    const overrides = new Map<string, QttExpenseOverrideRecord>([
      [overrideKey(c2.entryId, c2.lineNo), { decision: 'confirm_exclude', note: 'Đúng tiền phạt', decidedAt: '2026-11-01T00:00:00.000Z' }],
      [overrideKey(c3.entryId, c3.lineNo), { decision: 'override_deductible', note: 'Đã bổ sung bảng kê 01/TNDN', decidedAt: '2026-11-02T00:00:00.000Z' }],
    ]);

    const out = applyQttExpenseRules([c1, c2, c3, c4], overrides);
    expect(out.flaggedExpenses).toHaveLength(3);
    expect(out.flaggedExpenses.map((f) => [f.entryId, f.reason, f.status])).toEqual([
      [c1.entryId, 'cash_over_5m', 'excluded'],
      [c2.entryId, 'fines', 'confirmed_excluded'],
      [c3.entryId, 'no_document', 'overridden_deductible'],
    ]);
    // c1 (12M) + c2 (3.5M) excluded; c3 (4M) overridden to deductible.
    expect(out.excludedByGroup.materials_goods).toBe('12000000');
    expect(out.excludedByGroup.other).toBe('3500000');
    expect(out.excludedUnmapped).toBe('0');
    expect(out.excludedExpensesTotal).toBe('15500000');
    expect(statusFromDecision(null)).toBe('excluded');
    expect(statusFromDecision('confirm_exclude')).toBe('confirmed_excluded');
    expect(statusFromDecision('override_deductible')).toBe('overridden_deductible');
  });

  it('tracks excluded unmapped expense lines separately so unmappedCosts does not double-count excluded lines', () => {
    const unmappedFlagged = baseCandidate({
      entryId: '00000000-0000-4000-8000-000000000021',
      lineNo: 1,
      accountCode: '821',
      group: null,
      description: 'Tạm nộp thuế TNCN của hộ',
      amount: '6000000',
    });
    const out = applyQttExpenseRules([unmappedFlagged], new Map());
    expect(out.excludedUnmapped).toBe('6000000');
    expect(out.excludedExpensesTotal).toBe('6000000');
    expect(out.flaggedExpenses[0]?.reason).toBe('household_pit');
  });
});
