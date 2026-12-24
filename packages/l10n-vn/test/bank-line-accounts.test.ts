// SPDX-License-Identifier: AGPL-3.0-only
// The accounts a bank line with no party may be booked to, and the built-in keywords that point a line's words at one (#5421).
import { describe, expect, it } from 'vitest';
import {
  BANK_LINE_ACCOUNT_CODES,
  BANK_LINE_OPTIONS_MAX,
  BANK_LINE_REGIMES,
  bankLineAccountCodes,
  bankLineKeywordAccount,
  isBankLineRegime,
} from '../src/index.ts';

const INTL_REGIMES = ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const;

describe('bankLineAccountCodes', () => {
  it('has a list per regime and direction, within the model key list', () => {
    for (const regime of BANK_LINE_REGIMES) {
      for (const direction of ['in', 'out'] as const) {
        const codes = bankLineAccountCodes(regime, direction);
        expect(codes.length).toBeGreaterThan(0);
        expect(codes.length).toBeLessThanOrEqual(BANK_LINE_OPTIONS_MAX);
        expect(new Set(codes).size).toBe(codes.length);
      }
    }
  });

  it('validates supported bank-line regimes and rejects unknown regimes', () => {
    for (const regime of BANK_LINE_REGIMES) expect(isBankLineRegime(regime)).toBe(true);
    expect(isBankLineRegime('unknown')).toBe(false);
    expect(isBankLineRegime('')).toBe(false);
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

  it('maps international regimes strictly to canonical 4-digit account-map codes and excludes cash, party, payroll, and operating revenue', () => {
    for (const regime of INTL_REGIMES) {
      expect(bankLineAccountCodes(regime, 'out')).toEqual(['6200', '6100', '6300', '7100', '7900', '1300', '2200', '2210', '2220']);
      expect(bankLineAccountCodes(regime, 'in')).toEqual(['7000', '4900']);
      for (const direction of ['in', 'out'] as const) {
        for (const code of BANK_LINE_ACCOUNT_CODES[regime][direction]) {
          expect(code).not.toMatch(/^(1000|1010|1020|1100|2000|2110|2120|2300|4000|4100|131|331|111|112|641|642|515|635|711|811)/);
        }
      }
    }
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

  it('matches deterministic English keyword rules across US GAAP, UK GAAP, and IFRS for SMEs', () => {
    for (const regime of INTL_REGIMES) {
      expect(bankLineKeywordAccount('MONTHLY ACCOUNT MAINTENANCE FEE OCT 2026', 'out', regime)).toEqual({ code: '6300', rule: 'bank_fee_intl' });
      expect(bankLineKeywordAccount('WIRE TRANSFER FEE USD 25', 'out', regime)).toEqual({ code: '6300', rule: 'bank_fee_intl' });
      expect(bankLineKeywordAccount('CARD PROCESSING FEE BATCH 42', 'out', regime)).toEqual({ code: '6300', rule: 'bank_fee_intl' });
      expect(bankLineKeywordAccount('FOREIGN TRANSACTION FEE EUR', 'out', regime)).toEqual({ code: '6300', rule: 'bank_fee_intl' });
      expect(bankLineKeywordAccount('FX FEE INTERNATIONAL WIRE', 'out', regime)).toEqual({ code: '6300', rule: 'bank_fee_intl' });
      expect(bankLineKeywordAccount('OFFICE RENT SUITE 400 NOV 2026', 'out', regime)).toEqual({ code: '6200', rule: 'rent_lease_intl' });
      expect(bankLineKeywordAccount('MONTHLY LEASE PAYMENT UNIT 12', 'out', regime)).toEqual({ code: '6200', rule: 'rent_lease_intl' });
      expect(bankLineKeywordAccount('ELECTRICITY BILL OCTOBER', 'out', regime)).toEqual({ code: '6200', rule: 'utilities_intl' });
      expect(bankLineKeywordAccount('FIBER INTERNET SERVICE AUTOPAY', 'out', regime)).toEqual({ code: '6200', rule: 'utilities_intl' });
      expect(bankLineKeywordAccount('TELECOM BILL ACCOUNT 8821', 'out', regime)).toEqual({ code: '6200', rule: 'utilities_intl' });
      expect(bankLineKeywordAccount('SOFTWARE SUBSCRIPTION RENEWAL', 'out', regime)).toEqual({ code: '6200', rule: 'software_saas_intl' });
      expect(bankLineKeywordAccount('SAAS SUBSCRIPTION TEAM PLAN', 'out', regime)).toEqual({ code: '6200', rule: 'software_saas_intl' });
      expect(bankLineKeywordAccount('CLOUD HOSTING INVOICE 2026', 'out', regime)).toEqual({ code: '6200', rule: 'software_saas_intl' });
      expect(bankLineKeywordAccount('LOAN INTEREST PAYMENT Q4', 'out', regime)).toEqual({ code: '7100', rule: 'loan_interest_intl' });
      expect(bankLineKeywordAccount('SAVINGS INTEREST CREDITED', 'in', regime)).toEqual({ code: '7000', rule: 'deposit_interest_intl' });
      expect(bankLineKeywordAccount('DEPOSIT INTEREST OCT 2026', 'in', regime)).toEqual({ code: '7000', rule: 'deposit_interest_intl' });
      expect(bankLineKeywordAccount('SALES TAX PAYMENT Q3', 'out', regime)).toEqual({ code: '2200', rule: 'sales_tax_paid_intl' });
      expect(bankLineKeywordAccount('CORPORATION TAX PAYMENT FY26', 'out', regime)).toEqual({ code: '2210', rule: 'income_tax_paid_intl' });
      expect(bankLineKeywordAccount('WITHHOLDING TAX PAYMENT OCT', 'out', regime)).toEqual({ code: '2220', rule: 'withholding_tax_paid_intl' });
    }
  });

  it('keeps English and Vietnamese rules isolated by regime and enforces direction and word boundaries', () => {
    // English rules never alter Vietnam TT133 / TT99 behavior.
    expect(bankLineKeywordAccount('WIRE TRANSFER FEE USD 25', 'out', 'tt133')).toBeNull();
    expect(bankLineKeywordAccount('OFFICE RENT NOV 2026', 'out', 'tt99')).toBeNull();
    expect(bankLineKeywordAccount('SAVINGS INTEREST CREDITED', 'in', 'tt133')).toBeNull();
    // Vietnamese rules never trigger on international regimes.
    expect(bankLineKeywordAccount('PHI DUY TRI TAI KHOAN T11/2026', 'out', 'us_gaap')).toBeNull();
    expect(bankLineKeywordAccount('LAI TIEN GUI KKH', 'in', 'uk_gaap')).toBeNull();
    // Direction and whole-word boundaries hold for international rules.
    expect(bankLineKeywordAccount('SAVINGS INTEREST CREDITED', 'out', 'us_gaap')).toBeNull();
    expect(bankLineKeywordAccount('WIRE TRANSFER FEE', 'in', 'us_gaap')).toBeNull();
    expect(bankLineKeywordAccount('BANKFEES DIRECT', 'out', 'ifrs_sme')).toBeNull();
    expect(bankLineKeywordAccount('TRANSFER TO ACME PARTNERS', 'out', 'us_gaap')).toBeNull();
  });
});
