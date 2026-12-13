// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain rules for Foreign Contractor Tax (FCT — Thuế Nhà Thầu Nước Ngoài) under Circular 103/2014/TT-BTC
// Art. 12 (deemed VAT rates) and Art. 13 (deemed CIT rates) and Form 01/NTNN (issue #8573, FCT-1; Refs #8572).
// Zero DB or network dependencies. All arithmetic uses decimal.js via @ludy/l10n-vn money() helpers.
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import type { JournalVoucherProposal } from '@ludy/kernel-contract';
import { journalVoucherTotal } from './journal-voucher.ts';

export const FCT_CONTRACT_MODES = ['net', 'gross'] as const;
export type FctContractMode = (typeof FCT_CONTRACT_MODES)[number];

export const FCT_ASSESSMENT_STATUSES = ['draft', 'posted', 'voided'] as const;
export type FctAssessmentStatus = (typeof FCT_ASSESSMENT_STATUSES)[number];

export const FCT_SERVICE_CATEGORIES = [
  'services_saas',
  'software_royalty',
  'trading_goods',
  'equipment_lease',
  'construction_without_materials',
  'construction_with_materials',
  'loan_interest',
  'international_transport',
] as const;
export type FctServiceCategory = (typeof FCT_SERVICE_CATEGORIES)[number];

export interface FctDeemedRate {
  readonly category: FctServiceCategory;
  readonly labelVi: string;
  readonly citRate: string;
  readonly vatRate: string;
  readonly legalBasis: string;
}

/**
 * Circular 103/2014/TT-BTC Art. 12.2a (VAT deemed rate on revenue) and Art. 13.2a (CIT deemed rate on revenue).
 * Stored as decimal fractions (e.g. '0.05' = 5%).
 */
export const FCT_DEEMED_RATES: Readonly<Record<FctServiceCategory, FctDeemedRate>> = {
  services_saas: {
    category: 'services_saas',
    labelVi: 'Dịch vụ, SaaS, quảng cáo, điện toán đám mây',
    citRate: '0.05',
    vatRate: '0.05',
    legalBasis: 'TT 103/2014/TT-BTC Điều 12.2a & Điều 13.2a (Dịch vụ: 5% GTGT, 5% TNDN)',
  },
  software_royalty: {
    category: 'software_royalty',
    labelVi: 'Bản quyền phần mềm, tiền bản quyền (Royalty)',
    citRate: '0.10',
    vatRate: '0',
    legalBasis: 'TT 103/2014/TT-BTC Điều 12.2a & Điều 13.2a (Bản quyền: không chịu GTGT, 10% TNDN)',
  },
  trading_goods: {
    category: 'trading_goods',
    labelVi: 'Thương mại, phân phối, cung cấp hàng hóa',
    citRate: '0.01',
    vatRate: '0',
    legalBasis: 'TT 103/2014/TT-BTC Điều 12.2a & Điều 13.2a (Thương mại: không chịu/đã nộp GTGT khâu NK, 1% TNDN)',
  },
  equipment_lease: {
    category: 'equipment_lease',
    labelVi: 'Cho thuê máy móc, thiết bị, bảo hiểm',
    citRate: '0.05',
    vatRate: '0.05',
    legalBasis: 'TT 103/2014/TT-BTC Điều 12.2a & Điều 13.2a (Cho thuê máy móc thiết bị: 5% GTGT, 5% TNDN)',
  },
  construction_without_materials: {
    category: 'construction_without_materials',
    labelVi: 'Xây dựng, lắp đặt không bao thầu nguyên vật liệu',
    citRate: '0.02',
    vatRate: '0.05',
    legalBasis: 'TT 103/2014/TT-BTC Điều 12.2a & Điều 13.2a (Xây lắp không bao thầu NVL: 5% GTGT, 2% TNDN)',
  },
  construction_with_materials: {
    category: 'construction_with_materials',
    labelVi: 'Xây dựng, lắp đặt có bao thầu nguyên vật liệu',
    citRate: '0.02',
    vatRate: '0.03',
    legalBasis: 'TT 103/2014/TT-BTC Điều 12.2a & Điều 13.2a (Xây lắp có bao thầu NVL: 3% GTGT, 2% TNDN)',
  },
  loan_interest: {
    category: 'loan_interest',
    labelVi: 'Lãi tiền vay nước ngoài',
    citRate: '0.05',
    vatRate: '0',
    legalBasis: 'TT 103/2014/TT-BTC Điều 12.2a & Điều 13.2a (Lãi tiền vay: không chịu GTGT, 5% TNDN)',
  },
  international_transport: {
    category: 'international_transport',
    labelVi: 'Vận tải quốc tế',
    citRate: '0.02',
    vatRate: '0',
    legalBasis: 'TT 103/2014/TT-BTC Điều 12.2a & Điều 13.2a (Vận tải quốc tế: 0% GTGT, 2% TNDN)',
  },
} as const;

// COA invariant (CRITICAL, #8573):
// NEVER credit 3334 (swept by cit-estimate.ts) or 33311 (netted by vat-offset.ts).
// Credit 33382 ("Các loại thuế khác", valid leaf account in both TT133 and TT99).
export const FCT_LIABILITY_ACCOUNT = '33382';
export const FCT_PAYABLE_ACCOUNT = '331';
export const FCT_INPUT_VAT_ACCOUNT = '1331';
export const FCT_EXPENSE_ACCOUNT_TT133 = '6422';
export const FCT_EXPENSE_ACCOUNT_TT99 = '6427';

export function fctExpenseAccount(regime: string): string {
  return regime === 'tt99' ? FCT_EXPENSE_ACCOUNT_TT99 : FCT_EXPENSE_ACCOUNT_TT133;
}

export interface FctCalculationInput {
  contractMode: FctContractMode;
  serviceCategory: FctServiceCategory;
  foreignAmount: string;
  exchangeRate: string;
}

export interface FctCalculationResult {
  baseVnd: string;
  citRate: string;
  vatRate: string;
  citTaxableVnd: string;
  citAmountVnd: string;
  vatTaxableVnd: string;
  vatAmountVnd: string;
  totalTaxVnd: string;
}

function roundVnd(value: DecimalValue): DecimalValue {
  return value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).plus(0);
}

/**
 * Deterministic Circular 103/2014/TT-BTC FCT calculation using decimal.js:
 * - baseVnd = round(foreignAmount * exchangeRate)
 * - GROSS (contract includes VAT & CIT):
 *     vatTaxableVnd = baseVnd
 *     vatAmountVnd  = vatRate === 0 ? 0 : round(vatTaxableVnd * vatRate)
 *     citTaxableVnd = baseVnd - vatAmountVnd
 *     citAmountVnd  = citRate === 0 ? 0 : round(citTaxableVnd * citRate)
 * - NET (contract excludes VAT & CIT; sequential gross-up per Art. 13.1a then Art. 12.1a):
 *     citTaxableVnd = citRate === 0 ? baseVnd : round(baseVnd / (1 - citRate))
 *     citAmountVnd  = citRate === 0 ? 0 : round(citTaxableVnd * citRate)
 *     vatTaxableVnd = vatRate === 0 ? baseVnd + citAmountVnd : round((baseVnd + citAmountVnd) / (1 - vatRate))
 *     vatAmountVnd  = vatRate === 0 ? 0 : round(vatTaxableVnd * vatRate)
 * All VND amounts rounded ROUND_HALF_UP to whole dong (0 decimals).
 */
export function calculateFct(input: FctCalculationInput): FctCalculationResult {
  const foreign = money(input.foreignAmount);
  const rate = money(input.exchangeRate);
  if (foreign.lte(0)) throw new Error('foreignAmount must be greater than 0');
  if (rate.lte(0)) throw new Error('exchangeRate must be greater than 0');

  const deemed = FCT_DEEMED_RATES[input.serviceCategory];
  const citRate = money(deemed.citRate);
  const vatRate = money(deemed.vatRate);
  const baseVnd = roundVnd(foreign.times(rate));

  let citTaxableVnd: DecimalValue;
  let citAmountVnd: DecimalValue;
  let vatTaxableVnd: DecimalValue;
  let vatAmountVnd: DecimalValue;

  if (input.contractMode === 'gross') {
    vatTaxableVnd = baseVnd;
    vatAmountVnd = vatRate.isZero() ? money(0) : roundVnd(vatTaxableVnd.times(vatRate));
    citTaxableVnd = baseVnd.minus(vatAmountVnd);
    citAmountVnd = citRate.isZero() ? money(0) : roundVnd(citTaxableVnd.times(citRate));
  } else {
    citTaxableVnd = citRate.isZero() ? baseVnd : roundVnd(baseVnd.div(money(1).minus(citRate)));
    citAmountVnd = citRate.isZero() ? money(0) : roundVnd(citTaxableVnd.times(citRate));
    const netPlusCit = baseVnd.plus(citAmountVnd);
    vatTaxableVnd = vatRate.isZero() ? netPlusCit : roundVnd(netPlusCit.div(money(1).minus(vatRate)));
    vatAmountVnd = vatRate.isZero() ? money(0) : roundVnd(vatTaxableVnd.times(vatRate));
  }

  const totalTaxVnd = citAmountVnd.plus(vatAmountVnd);

  return {
    baseVnd: baseVnd.toFixed(0),
    citRate: deemed.citRate,
    vatRate: deemed.vatRate,
    citTaxableVnd: citTaxableVnd.toFixed(0),
    citAmountVnd: citAmountVnd.toFixed(0),
    vatTaxableVnd: vatTaxableVnd.toFixed(0),
    vatAmountVnd: vatAmountVnd.toFixed(0),
    totalTaxVnd: totalTaxVnd.toFixed(0),
  };
}

export interface FctJournalLineSpec {
  account: string;
  partyId: string | null;
  debit: string;
  credit: string;
  memo: string;
}

export interface FctJournalBuildInput {
  contractMode: FctContractMode;
  citAmountVnd: string;
  vatAmountVnd: string;
  deductibleVat: boolean;
  partyId: string | null;
  regime: string;
}

/**
 * Builds balanced journal voucher lines for posting an FCT assessment to TK 33382:
 * - GROSS: Dr 331 (with partyId) / Cr 33382 for total FCT (CIT + VAT).
 * - NET:   Dr 6422 (TT133) or 6427 (TT99) for CIT
 *          + Dr 1331 (if deductibleVat) or 6422/6427 (if non-deductible) for VAT
 *          / Cr 33382 for total FCT.
 * NEVER credits 3334 or 33311.
 */
export function buildFctJournalLines(input: FctJournalBuildInput): FctJournalLineSpec[] {
  const cit = roundVnd(money(input.citAmountVnd));
  const vat = roundVnd(money(input.vatAmountVnd));
  const total = cit.plus(vat);
  if (total.lte(0)) return [];

  if (input.contractMode === 'gross') {
    if (!input.partyId) {
      throw new Error('GROSS FCT posting requires partyId for account 331');
    }
    return [
      {
        account: FCT_PAYABLE_ACCOUNT,
        partyId: input.partyId,
        debit: total.toFixed(0),
        credit: '0',
        memo: 'Khấu trừ thuế nhà thầu nước ngoài từ công nợ phải trả (GROSS)',
      },
      {
        account: FCT_LIABILITY_ACCOUNT,
        partyId: null,
        debit: '0',
        credit: total.toFixed(0),
        memo: 'Thuế nhà thầu nước ngoài phải nộp (TK 33382)',
      },
    ];
  }

  const expenseAccount = fctExpenseAccount(input.regime);
  const lines: FctJournalLineSpec[] = [];
  if (cit.gt(0)) {
    lines.push({
      account: expenseAccount,
      partyId: null,
      debit: cit.toFixed(0),
      credit: '0',
      memo: 'Chi phí thuế TNDN nhà thầu nước ngoài (hợp đồng NET)',
    });
  }
  if (vat.gt(0)) {
    lines.push({
      account: input.deductibleVat ? FCT_INPUT_VAT_ACCOUNT : expenseAccount,
      partyId: null,
      debit: vat.toFixed(0),
      credit: '0',
      memo: input.deductibleVat
        ? 'Thuế GTGT đầu vào nộp thay nhà thầu nước ngoài được khấu trừ (NET)'
        : 'Chi phí thuế GTGT nhà thầu nước ngoài không được khấu trừ (NET)',
    });
  }
  lines.push({
    account: FCT_LIABILITY_ACCOUNT,
    partyId: null,
    debit: '0',
    credit: total.toFixed(0),
    memo: 'Thuế nhà thầu nước ngoài phải nộp (TK 33382)',
  });
  return lines;
}

// Reserved description tag for FCT R3 journal voucher proposals: `[fct:<uuid>]`.
export const FCT_KEY_PREFIX = '[fct:';
const FCT_KEY_RE = /\[fct:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/i;

export function fctVoucherKey(assessmentId: string): string {
  return `${FCT_KEY_PREFIX}${assessmentId.toLowerCase()}]`;
}

export function parseFctKey(description: string): string | null {
  const match = FCT_KEY_RE.exec(description);
  return match?.[1] ? match[1].toLowerCase() : null;
}

export function fctVoucherDescription(period: string, assessmentId: string, contractorName?: string | null): string {
  const key = fctVoucherKey(assessmentId);
  const base = contractorName?.trim()
    ? `Hạch toán thuế nhà thầu kỳ ${period} - ${contractorName.trim().slice(0, 120)} ${key}`
    : `Hạch toán thuế nhà thầu kỳ ${period} ${key}`;
  return base.slice(0, 300);
}

export interface FctVoucherExpected {
  assessmentId: string;
  date: string;
  lines: ReadonlyArray<FctJournalLineSpec>;
  total: string;
}

/**
 * Verifies that an approved journal voucher proposal still matches the expected lines, date, and total
 * computed from the locked fct_assessment row and the entity's books on the posting date.
 */
export function isFctVoucher(payload: JournalVoucherProposal, expected: FctVoucherExpected): boolean {
  if (payload.date !== expected.date) return false;
  if (payload.lines.length !== expected.lines.length) return false;
  if (journalVoucherTotal(payload.lines) !== expected.total) return false;
  for (let i = 0; i < expected.lines.length; i += 1) {
    const actual = payload.lines[i];
    const want = expected.lines[i];
    if (!actual || !want) return false;
    if (actual.account !== want.account) return false;
    if ((actual.party?.id ?? null) !== want.partyId) return false;
    if (money(actual.debit).toFixed(0) !== money(want.debit).toFixed(0)) return false;
    if (money(actual.credit).toFixed(0) !== money(want.credit).toFixed(0)) return false;
  }
  return true;
}
