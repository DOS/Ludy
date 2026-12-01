// SPDX-License-Identifier: AGPL-3.0-only
// The accounts a bank line with no party may be booked to, and the built-in keywords that point a line's words at one (#5421).
import { describe, expect, it } from 'vitest';
import { BANK_LINE_ACCOUNT_CODES, BANK_LINE_OPTIONS_MAX, bankLineAccountCodes, bankLineKeywordAccount } from '../src/index.ts';

describe('bankLineAccountCodes', () => {
  it('has a list per regime and direction, within the model key list', () => {
    for (const regime of ['tt133', 'tt99'] as const) {
      for (const direction of ['in', 'out'] as const) {
        const codes = bankLineAccountCodes(regime, direction);
        expect(codes.length).toBeGreaterThan(0);
        expect(codes.length).toBeLessThanOrEqual(BANK_LINE_OPTIONS_MAX);
        expect(new Set(codes).size).toBe(codes.length);
      }
    }
  });

  it('never offers a party account, a cash or bank account, payroll or insurance, or revenue', () => {
    for (const regime of ['tt133', 'tt99'] as const) {
      for (const direction of ['in', 'out'] as const) {
        for (const code of BANK_LINE_ACCOUNT_CODES[regime][direction]) {
          expect(code).not.toMatch(/^(131|331|111|112|334|338|511|3387)/);
        }
      }
    }
  });

  it('keeps TT133 and TT99 expense codes apart (6421 and 6422 mean different things in TT99)', () => {
    expect(bankLineAccountCodes('tt99', 'out')).not.toContain('6421');
    expect(bankLineAccountCodes('tt99', 'out')).not.toContain('6422');
    expect(bankLineAccountCodes('tt133', 'out')).not.toContain('6427');
    expect(bankLineAccountCodes('tt133', 'out')).toContain('6422');
    expect(bankLineAccountCodes('tt99', 'out')).toContain('6427');
  });

  it('puts the VAT payment on 3331 under TT133 and on 33311 under TT99, and income on money in only', () => {
    expect(bankLineAccountCodes('tt133', 'out')).toContain('3331');
    expect(bankLineAccountCodes('tt99', 'out')).toContain('33311');
    expect(bankLineAccountCodes('tt99', 'in')).toEqual(['515', '711']);
    expect(bankLineAccountCodes('tt133', 'out')).not.toContain('515');
  });
});

describe('bankLineKeywordAccount', () => {
  it('points a bank fee at the administration account of the regime', () => {
    expect(bankLineKeywordAccount('PHI DUY TRI TAI KHOAN T11/2026', 'out', 'tt133')).toEqual({ code: '6422', rule: 'bank_fee' });
    expect(bankLineKeywordAccount('Phí duy trì tài khoản tháng 11', 'out', 'tt99')).toEqual({ code: '6427', rule: 'bank_fee' });
  });

  it('points loan interest, tax payments and deposit interest at their accounts', () => {
    expect(bankLineKeywordAccount('Thu lai vay HD 123 ky 11', 'out', 'tt133')?.code).toBe('635');
    expect(bankLineKeywordAccount('NOP THUE GTGT QUY 3', 'out', 'tt133')?.code).toBe('3331');
    expect(bankLineKeywordAccount('NOP THUE GTGT QUY 3', 'out', 'tt99')?.code).toBe('33311');
    expect(bankLineKeywordAccount('Nop thue TNDN tam nop', 'out', 'tt99')?.code).toBe('3334');
    expect(bankLineKeywordAccount('Nop thue TNCN', 'out', 'tt133')?.code).toBe('3335');
    expect(bankLineKeywordAccount('Lai tien gui KKH thang 11', 'in', 'tt99')?.code).toBe('515');
  });

  it('matches whole phrases only, and never on "thue" alone', () => {
    expect(bankLineKeywordAccount('thue nha thang 11', 'out', 'tt133')).toBeNull();
    expect(bankLineKeywordAccount('chulai vay', 'out', 'tt133')).toBeNull();
    expect(bankLineKeywordAccount('Chuyen tien cho ban', 'out', 'tt133')).toBeNull();
  });

  it('keeps the direction: deposit interest is money in, a fee is money out', () => {
    expect(bankLineKeywordAccount('Lai tien gui', 'out', 'tt133')).toBeNull();
    expect(bankLineKeywordAccount('Phi ngan hang', 'in', 'tt133')).toBeNull();
  });
});
