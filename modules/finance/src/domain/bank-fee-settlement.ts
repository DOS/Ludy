// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain logic for Net-of-Fee Bank Settlement (issue #10432, Wave 6B-1).
// Eliminates phantom TK 131/331 balances caused by bank or payment-gateway fee deductions with
// zero-setup default tolerance: 0 < delta <= max(50,000 VND, 2% of invoiceOpenAmount).
// All money arithmetic uses decimal.js (money() / Decimal), never JS floats.
import {
  isInternationalRegime,
  levelOneAccount,
  type AccountingRegime,
  type BankFeeSettlementConfidence,
  type BankFeeSettlementDirection,
  type BankFeeSettlementJournalLine,
  type VoucherType,
} from '@ludy/kernel-contract';
import { Decimal, journalIsBalanced, money, type DecimalValue } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { canonical, minorUnits } from './money.ts';

export const DEFAULT_BANK_FEE_TOLERANCE_MIN_VND = '50000';
export const DEFAULT_BANK_FEE_TOLERANCE_RATE = '0.02';
export const DEFAULT_BANK_FEE_ACCOUNT = '6425';
export const DEFAULT_BANK_FEE_ACCOUNT_TT133 = '6422';
export const LEARNABLE_BANK_FEE_ACCOUNTS: readonly string[] = ['6425', '6422', '6427', '6428', '635'];
export const INTL_BANK_FEE_ACCOUNTS: readonly string[] = ['6300', '6200', '7100'];

/** Zero-setup default fee tolerance floor per book currency (50,000 VND; equivalent ~$2 for other currencies). */
export function defaultBankFeeToleranceMin(bookCurrency = 'VND'): string {
  const code = bookCurrency.trim().toUpperCase();
  if (code === 'VND') return DEFAULT_BANK_FEE_TOLERANCE_MIN_VND;
  if (code === 'JPY') return '300';
  if (code === 'KRW') return '3000';
  return '2';
}

export type BankFeeGatewayHint =
  | 'vnpay'
  | 'momo'
  | 'zalopay'
  | 'napas'
  | 'vietqr'
  | 'stripe'
  | 'wise'
  | 'card'
  | 'wire'
  | 'other';

const MAX_VND_AMOUNT = '999999999999999';

export function isAllowedBankFeeAccount(code: string, regime?: AccountingRegime): boolean {
  const roots = regime && isInternationalRegime(regime) ? INTL_BANK_FEE_ACCOUNTS : LEARNABLE_BANK_FEE_ACCOUNTS;
  return roots.some((root) => code === root || code.startsWith(`${root}.`));
}

export type BankFeeSettlementProblem =
  | 'PERIOD_LOCKED'
  | 'NON_VND_CURRENCY'
  | 'INVALID_AMOUNT'
  | 'DIRECTION_MISMATCH'
  | 'CASH_ACCOUNT_TYPE'
  | 'CONTROL_ACCOUNT_INVALID'
  | 'FEE_ACCOUNT_INVALID'
  | 'NEGATIVE_OR_ZERO_FEE'
  | 'FEE_OUT_OF_TOLERANCE';

export interface BankFeeSettlementInput {
  direction: 'sale' | 'purchase';
  currency: string;
  bookCurrency?: string | undefined;
  bankLineDate: string;
  lockedThrough: string | null;
  // Signed bank statement amount: positive for AR inflow, negative for AP outflow.
  bankLineAmount: string;
  invoiceOpenAmount: string;
  cashAccount: string;
  controlAccount?: string | undefined;
  feeAccount?: string | undefined;
  invoiceSeries: string;
  invoiceNumber: string;
  description?: string | undefined;
  regime?: AccountingRegime | undefined;
}

export interface BankFeeSettlementPlan {
  direction: BankFeeSettlementDirection;
  voucherType: VoucherType;
  cashAccount: string;
  controlAccount: string;
  feeAccount: string;
  bankAmount: string;
  invoiceOpenAmount: string;
  feeAmount: string;
  feeRatePct: string;
  toleranceMax: string;
  remainingOpenAmount: string;
  description: string;
  journalLines: BankFeeSettlementJournalLine[];
}

export type BankFeeSettlementBuildResult =
  | { ok: true; plan: BankFeeSettlementPlan }
  | { ok: false; problems: BankFeeSettlementProblem[]; toleranceMax?: string; feeAmount?: string };

function parseDecimalSafe(raw: string): DecimalValue | null {
  try {
    const d = money(raw);
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

/**
 * Zero-setup default fee tolerance: max(currency floor, 2% of invoiceOpenAmount).
 * Returned as exact Decimal for boundary comparison (never JS floats).
 */
export function defaultBankFeeToleranceDecimal(invoiceOpenAmount: string, bookCurrency = 'VND'): DecimalValue {
  const open = money(invoiceOpenAmount);
  const minFloor = money(defaultBankFeeToleranceMin(bookCurrency));
  const pct = open.times(DEFAULT_BANK_FEE_TOLERANCE_RATE);
  return Decimal.max(minFloor, pct);
}

/** Book-currency tolerance cap floored to minor units and formatted as a canonical decimal string. */
export function defaultBankFeeTolerance(invoiceOpenAmount: string, bookCurrency = 'VND'): string {
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  return canonical(defaultBankFeeToleranceDecimal(invoiceOpenAmount, bookCurrency).toDecimalPlaces(scale, Decimal.ROUND_FLOOR));
}

export function isDateInLockedPeriod(date: string, lockedThrough: string | null): boolean {
  return lockedThrough !== null && date <= lockedThrough;
}

export function isWithinDefaultFeeTolerance(invoiceOpenAmount: string, feeAmount: string, bookCurrency = 'VND'): boolean {
  const open = parseDecimalSafe(invoiceOpenAmount);
  const fee = parseDecimalSafe(feeAmount);
  if (!open || !fee || open.lessThanOrEqualTo(0) || fee.lessThanOrEqualTo(0)) return false;
  return fee.lessThanOrEqualTo(defaultBankFeeToleranceDecimal(open.toFixed(), bookCurrency));
}

/**
 * Computes the implied bank fee delta for a pair of (direction, bankLineAmount, invoiceOpenAmount).
 * - AR ('sale'): bank line is positive net receipt; delta = invoiceOpenAmount - bankLineAmount.
 * - AP ('purchase'): bank line is negative gross outflow; delta = |bankLineAmount| - invoiceOpenAmount.
 * Returns null if amounts are invalid or direction does not match bank line sign.
 */
export function computeBankFeeDelta(
  direction: 'sale' | 'purchase',
  bankLineAmount: string,
  invoiceOpenAmount: string,
  bookCurrency = 'VND',
): { bankAbs: DecimalValue; open: DecimalValue; delta: DecimalValue } | null {
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  const signed = parseDecimalSafe(bankLineAmount);
  const open = parseDecimalSafe(invoiceOpenAmount);
  if (!signed || !open) return null;
  if (signed.decimalPlaces() > scale || open.decimalPlaces() > scale) return null;
  if (open.lessThanOrEqualTo(0) || signed.isZero()) return null;
  if (direction === 'sale' && !signed.isPositive()) return null;
  if (direction === 'purchase' && !signed.isNegative()) return null;
  const bankAbs = signed.abs();
  const delta = direction === 'sale' ? open.minus(bankAbs) : bankAbs.minus(open);
  return { bankAbs, open, delta };
}

/**
 * Validates and constructs a balanced 3-line net-of-fee bank settlement plan.
 * - AR net-of-fee receipt: Nợ 112x (bank net) + Nợ feeAccount (fee) = Có 131 (full invoice open).
 * - AP gross-of-fee payment: Nợ 331 (full invoice open) + Nợ feeAccount (fee) = Có 112x (bank gross).
 */
export function buildBankFeeSettlementPlan(input: BankFeeSettlementInput): BankFeeSettlementBuildResult {
  const problems: BankFeeSettlementProblem[] = [];
  const bookCurrency = (input.bookCurrency ?? 'VND').trim().toUpperCase();
  const scale = minorUnits(bookCurrency);

  if (isDateInLockedPeriod(input.bankLineDate, input.lockedThrough)) {
    problems.push('PERIOD_LOCKED');
  }
  if (input.currency.trim().toUpperCase() !== bookCurrency) {
    problems.push('NON_VND_CURRENCY');
  }

  const intl = input.regime !== undefined && isInternationalRegime(input.regime);
  const expectedBankRoot = intl ? accountFor(input.regime!, 'bank_account') : '112';
  const expectedControlRoot = intl
    ? accountFor(input.regime!, input.direction === 'sale' ? 'accounts_receivable' : 'accounts_payable')
    : input.direction === 'sale'
      ? '131'
      : '331';
  const controlAccount = input.controlAccount ?? expectedControlRoot;
  const feeAccount = input.feeAccount ?? (intl ? accountFor(input.regime!, 'operating_expense') : DEFAULT_BANK_FEE_ACCOUNT);

  const cashOk = intl ? input.cashAccount === expectedBankRoot : levelOneAccount(input.cashAccount) === expectedBankRoot;
  if (!cashOk) {
    problems.push('CASH_ACCOUNT_TYPE');
  }
  const controlOk = intl ? controlAccount === expectedControlRoot : levelOneAccount(controlAccount) === expectedControlRoot;
  if (!controlOk) {
    problems.push('CONTROL_ACCOUNT_INVALID');
  }
  if (
    feeAccount === input.cashAccount ||
    feeAccount === controlAccount ||
    !isAllowedBankFeeAccount(feeAccount, input.regime)
  ) {
    problems.push('FEE_ACCOUNT_INVALID');
  }

  const signed = parseDecimalSafe(input.bankLineAmount);
  const open = parseDecimalSafe(input.invoiceOpenAmount);
  if (
    !signed ||
    !open ||
    signed.decimalPlaces() > scale ||
    open.decimalPlaces() > scale ||
    open.lessThanOrEqualTo(0) ||
    signed.isZero() ||
    signed.abs().greaterThan(MAX_VND_AMOUNT) ||
    open.greaterThan(MAX_VND_AMOUNT)
  ) {
    problems.push('INVALID_AMOUNT');
    return { ok: false, problems };
  }

  if ((input.direction === 'sale' && !signed.isPositive()) || (input.direction === 'purchase' && !signed.isNegative())) {
    problems.push('DIRECTION_MISMATCH');
    return { ok: false, problems };
  }

  const bankAbs = signed.abs();
  const delta = input.direction === 'sale' ? open.minus(bankAbs) : bankAbs.minus(open);
  const toleranceDec = defaultBankFeeToleranceDecimal(canonical(open), bookCurrency);
  const toleranceMax = canonical(toleranceDec.toDecimalPlaces(scale, Decimal.ROUND_FLOOR));

  if (delta.lessThanOrEqualTo(0)) {
    problems.push('NEGATIVE_OR_ZERO_FEE');
  } else if (delta.greaterThan(toleranceDec)) {
    problems.push('FEE_OUT_OF_TOLERANCE');
  }

  if (problems.length > 0) {
    return { ok: false, problems, toleranceMax, feeAmount: canonical(delta) };
  }

  const bankAmount = canonical(bankAbs);
  const invoiceOpenAmount = canonical(open);
  const feeAmount = canonical(delta);
  const feeRatePct = delta.dividedBy(open).times(100).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed();

  const invoiceRef = `${input.invoiceSeries}/${input.invoiceNumber}`.replace(/^\/|\/$/g, '');
  const isSale = input.direction === 'sale';
  const unit = bookCurrency === 'VND' ? 'đ' : bookCurrency;
  const defaultDesc = isSale
    ? `Thu tiền HĐ ${invoiceRef} (trừ phí ngân hàng ${feeAmount} ${unit})`
    : `Chi thanh toán HĐ ${invoiceRef} (kèm phí ngân hàng ${feeAmount} ${unit})`;
  const description = (input.description?.trim() || defaultDesc).slice(0, 300);
  const feeMemo = `Phí ngân hàng / cổng thanh toán HĐ ${invoiceRef}`.slice(0, 300);
  const invoiceMemo = (isSale ? `Tất toán công nợ phải thu HĐ ${invoiceRef}` : `Tất toán công nợ phải trả HĐ ${invoiceRef}`).slice(0, 300);

  const journalLines: BankFeeSettlementJournalLine[] = isSale
    ? [
        { lineNo: 1, accountCode: input.cashAccount, debit: bankAmount, credit: '0', partyLine: false, memo: description },
        { lineNo: 2, accountCode: feeAccount, debit: feeAmount, credit: '0', partyLine: false, memo: feeMemo },
        { lineNo: 3, accountCode: controlAccount, debit: '0', credit: invoiceOpenAmount, partyLine: true, memo: invoiceMemo },
      ]
    : [
        { lineNo: 1, accountCode: controlAccount, debit: invoiceOpenAmount, credit: '0', partyLine: true, memo: invoiceMemo },
        { lineNo: 2, accountCode: feeAccount, debit: feeAmount, credit: '0', partyLine: false, memo: feeMemo },
        { lineNo: 3, accountCode: input.cashAccount, debit: '0', credit: bankAmount, partyLine: false, memo: description },
      ];

  if (!journalIsBalanced(journalLines)) {
    return { ok: false, problems: ['INVALID_AMOUNT'] };
  }

  return {
    ok: true,
    plan: {
      direction: isSale ? 'ar_net_of_fee' : 'ap_plus_fee',
      voucherType: isSale ? 'bank_credit' : 'bank_debit',
      cashAccount: input.cashAccount,
      controlAccount,
      feeAccount,
      bankAmount,
      invoiceOpenAmount,
      feeAmount,
      feeRatePct,
      toleranceMax,
      remainingOpenAmount: '0',
      description,
      journalLines,
    },
  };
}

export interface FeeCandidateScoringInput {
  bankDescription: string;
  invoiceNumber: string;
  invoiceSeries: string;
  partyTaxCode: string | null;
  partyName: string;
  feeRatePct: string;
  candidateCountForLine: number;
  candidateCountForDocument?: number | undefined;
  hasLdyTagMatch: boolean;
}

function normalizeSearchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Deterministic confidence scoring for net-of-fee bank settlement candidates.
 * Works 100% with AI off; Ly can optionally confirm high-confidence matches using PII-free facts.
 */
export function scoreFeeSettlementCandidate(input: FeeCandidateScoringInput): {
  confidence: BankFeeSettlementConfidence;
  reasons: string[];
} {
  const reasons: string[] = [];
  const normDesc = normalizeSearchText(input.bankDescription);
  const digitsOnlyNumber = input.invoiceNumber.replace(/^0+/, '');
  const hasInvoiceRef =
    input.hasLdyTagMatch ||
    (input.invoiceNumber.length >= 3 && normDesc.includes(input.invoiceNumber.toLowerCase())) ||
    (digitsOnlyNumber.length >= 4 && normDesc.includes(digitsOnlyNumber));

  const hasTaxCode = Boolean(input.partyTaxCode && input.partyTaxCode.length >= 10 && normDesc.includes(input.partyTaxCode.toLowerCase()));

  const partyTokens = normalizeSearchText(input.partyName)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !['cong', 'tnhh', 'co', 'phan', 'dich', 'thuong'].includes(w));
  const hasPartyName = partyTokens.some((token) => normDesc.includes(token));

  const gatewayHint = detectBankFeeGatewayHint(input.bankDescription);
  if (gatewayHint === 'stripe') reasons.push('stripe_fee_split');
  else if (gatewayHint === 'wise') reasons.push('wise_fee_split');

  if (input.hasLdyTagMatch) reasons.push('ldy_tag_match');
  else if (hasInvoiceRef) reasons.push('invoice_number_match');
  if (hasTaxCode) reasons.push('tax_code_match');
  if (hasPartyName) reasons.push('party_name_match');
  if (input.candidateCountForLine === 1) reasons.push('unique_open_invoice_in_tolerance');
  else reasons.push('multiple_invoices_in_tolerance');

  const docMatches = input.candidateCountForDocument ?? 1;
  if (docMatches > 1) reasons.push('multiple_bank_lines_for_invoice');

  const rate = money(input.feeRatePct);
  if (rate.lessThanOrEqualTo('0.5')) reasons.push('fee_under_0_5_pct');
  else if (rate.lessThanOrEqualTo('2')) reasons.push('fee_within_2_pct');

  const hasOpenBankingGatewaySignal = (gatewayHint === 'stripe' || gatewayHint === 'wise') && hasPartyName;
  const hasStrongTextSignal = hasInvoiceRef || hasTaxCode || hasOpenBankingGatewaySignal;
  if (hasStrongTextSignal && input.candidateCountForLine === 1 && docMatches === 1) {
    return { confidence: 'high', reasons };
  }
  if ((hasStrongTextSignal || hasPartyName || gatewayHint === 'stripe' || gatewayHint === 'wise') && input.candidateCountForLine <= 2) {
    return { confidence: 'medium', reasons };
  }
  if (input.candidateCountForLine === 1 && docMatches === 1 && rate.lessThanOrEqualTo('0.5')) {
    return { confidence: 'medium', reasons };
  }
  return { confidence: 'low', reasons };
}

/**
 * Derives a closed-enum payment channel hint from a bank statement description so no raw or
 * free-text `bank_line.description` (classified `pii` in manifest.ts) is ever sent to an LLM.
 */
export function detectBankFeeGatewayHint(description: string): BankFeeGatewayHint {
  const norm = normalizeSearchText(description);
  if (/\bvnpay\b/.test(norm)) return 'vnpay';
  if (/\bmomo\b/.test(norm)) return 'momo';
  if (/\bzalopay\b/.test(norm)) return 'zalopay';
  if (/\bvietqr\b/.test(norm)) return 'vietqr';
  if (/\bnapas\b/.test(norm)) return 'napas';
  if (/\bstripe\b/.test(norm) || /\b(ch|pi|po|txn)_[a-z0-9]{6,}\b/i.test(description)) return 'stripe';
  if (/\b(wise|transferwise)\b/.test(norm) || /\btw-[0-9]{6,}\b/i.test(description)) return 'wise';
  if (/\b(pos|visa|mastercard|card|the)\b/.test(norm)) return 'card';
  if (/\b(wire|swift|ck|chuyen khoan|ibft|phi ck|phi chuyen)\b/.test(norm)) return 'wire';
  return 'other';
}
