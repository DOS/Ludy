// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for Wave 64a (issue #7911):
// 1. Deterministic 6-Pair Cross-Audit and Tax Risk Score (0-100) with mutually exclusive risk bands.
// 2. Reconciled Managerial P&L by sales channel, top products/SKUs, and top customers (duplicate_of folded)
//    with explicit unattributed reconciliation rows and Operating Contribution clearly labeled as before
//    financial income (515) / financial expense (635).
// All monetary math uses decimal.js via @ludy/l10n-vn (never JS floating-point numbers).
import {
  Decimal,
  money,
  resolveCitDeductibilityLegalRefId,
  resolveNonCashPaymentLegalRefId,
  type DecimalValue,
  type LegalCitationId,
  type Money,
} from '@ludy/l10n-vn';
import type { CitInterestCarryforwardEntry } from '@ludy/kernel-contract';
import { canonical } from './money.ts';
import {
  CIT_DECREE_441_EFFECTIVE_TAX_YEAR,
  CIT_DECREE_441_ISSUED_DATE,
  CIT_DECREE_441_LEGAL_REF_ID,
  type CitDecree441Category,
  type CitDecree441TriggerReason,
} from './cit-non-cash-decree-441.ts';
import { nonCashThreshold, type NonCashThreshold } from './non-cash-payment.ts';
import type { SupplierRiskScanResult } from './supplier-risk.ts';
import type {
  TaxRiskEvidenceSnapshot,
  TaxRiskExplanationDisposition,
  TaxRiskExplanationState,
} from './tax-risk-explanation.ts';
import type { StatementsRegime } from './tt99-reports.ts';
import { vatCutFindings, vatCutReport, type VatCutTransitionFacts, type VatCutTransitionReport } from './vat-cut-transition.ts';

export const TAX_RISK_PAIR_KEYS = [
  'invoices_vat',
  'vat_ledger',
  'bank_cash_arap',
  'payroll_ledger',
  'stock_ledger',
  'cash_threshold_unusual',
  'cit_deductibility_provisional',
] as const;
export type TaxRiskPairKey = (typeof TAX_RISK_PAIR_KEYS)[number];

export const TAX_RISK_SEVERITIES = ['high', 'medium', 'low'] as const;
export type TaxRiskSeverity = (typeof TAX_RISK_SEVERITIES)[number];

export const TAX_RISK_BANDS = ['low_risk', 'needs_review', 'high_risk', 'no_data'] as const;
export type TaxRiskBand = (typeof TAX_RISK_BANDS)[number];

export const TAX_RISK_PAIR_STATUSES = ['clean', 'finding', 'not_applicable'] as const;
export type TaxRiskPairStatus = (typeof TAX_RISK_PAIR_STATUSES)[number];

export const TAX_RISK_SCORE_MAX = 100;
export const TAX_RISK_HIGH_WEIGHT = 20;
export const TAX_RISK_HIGH_CAP = 80;
export const TAX_RISK_MEDIUM_WEIGHT = 5;
export const TAX_RISK_MEDIUM_CAP = 25;
export const TAX_RISK_LOW_WEIGHT = 1;
export const TAX_RISK_LOW_CAP = 10;

export interface TaxRiskFinding {
  pair: TaxRiskPairKey;
  code: string;
  severity: TaxRiskSeverity;
  hardBlocker: boolean;
  count: number;
  amount: Money | null;
  legalRefId?: LegalCitationId | undefined;
  asOfDate?: string | undefined;
  findingKey?: string;
  explanationState?: TaxRiskExplanationState;
  latestDisposition?: TaxRiskExplanationDisposition | null;
  latestVersion?: number | null;
  latestRecordedAt?: string | null;
  previousSnapshot?: TaxRiskEvidenceSnapshot | null;
  currentSnapshot?: TaxRiskEvidenceSnapshot;
  currentFingerprint?: string;
}

export interface TaxRiskPairSummary {
  key: TaxRiskPairKey;
  status: TaxRiskPairStatus;
  highestSeverity: TaxRiskSeverity | null;
  findings: TaxRiskFinding[];
}

export interface TaxRiskSeverityCounts {
  high: number;
  medium: number;
  low: number;
  hardBlockers: number;
}

export interface TaxRiskScoreResult {
  score: number;
  riskBand: TaxRiskBand;
  counts: TaxRiskSeverityCounts;
}

export interface TaxRiskDecree441Candidate {
  id: string;
  findingCode: 'cit_decree441_cash_purchase_review' | 'cit_decree441_cash_payroll_review';
  sourceKind: 'cash_voucher' | 'purchase_document';
  reference: string;
  transactionDate: string;
  counterparty: string | null;
  amount: Money;
  groupDayTotal: Money;
  category: CitDecree441Category;
  triggerReason: CitDecree441TriggerReason;
  legalRefId: LegalCitationId;
}

export interface TaxRiskDecree441ScanStatus {
  vouchersScanned: number;
  purchaseDocumentsScanned: number;
  vouchersTruncated: boolean;
  purchaseDocumentsTruncated: boolean;
  truncated: boolean;
}

export interface TaxRiskAuditReport extends TaxRiskScoreResult {
  month: string;
  legalEntityId: string;
  regime: StatementsRegime;
  hasData?: boolean | undefined;
  pairs: TaxRiskPairSummary[];
  findings: TaxRiskFinding[];
  supplierRisk?: SupplierRiskScanResult | undefined;
  decree441Candidates?: TaxRiskDecree441Candidate[] | undefined;
  decree441Truncated?: boolean | undefined;
  decree441Scan?: TaxRiskDecree441ScanStatus | undefined;
  // The end of the 8% VAT rate (#14427): present from the last month of the rate on, and in a later month only when it found something.
  vatCutTransition?: VatCutTransitionReport | undefined;
  explainedCount?: number;
  reopenedCount?: number;
}

export interface CashVoucherThresholdInput {
  id: string;
  voucherDate: string;
  amount: Money;
  partyId: string | null;
}

export type CashVoucherThresholdReason = 'single' | 'same_day_total';

// Finds posted 111% cash payment vouchers at or above the dated statutory non-cash threshold
// (5,000,000 VND from 2025-07-01 under Law 48/2024/QH15 Art. 14 & Decree 181/2025/ND-CP Art. 26;
// 20,000,000 VND prior under Circular 219/2013/TT-BTC Art. 15), either singly or summed per
// (partyId, voucherDate) on the same day.
export function findCashVouchersAboveThreshold(
  vouchers: readonly CashVoucherThresholdInput[],
  rules?: readonly NonCashThreshold[],
): Map<string, CashVoucherThresholdReason> {
  const flagged = new Map<string, CashVoucherThresholdReason>();
  const byPartyDay = new Map<string, CashVoucherThresholdInput[]>();

  for (const v of vouchers) {
    const threshold = nonCashThreshold(v.voucherDate, rules);
    const amt = money(v.amount).abs();
    if (amt.greaterThanOrEqualTo(money(threshold.amount))) {
      flagged.set(v.id, 'single');
    }
    if (v.partyId === null || v.partyId.trim() === '') continue;
    const key = `${v.partyId}\0${v.voucherDate}`;
    const list = byPartyDay.get(key);
    if (list) list.push(v);
    else byPartyDay.set(key, [v]);
  }

  for (const group of byPartyDay.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    if (!first) continue;
    const threshold = nonCashThreshold(first.voucherDate, rules);
    let dayTotal = money(0);
    for (const v of group) {
      dayTotal = dayTotal.plus(money(v.amount).abs());
    }
    if (!dayTotal.greaterThanOrEqualTo(money(threshold.amount))) continue;
    for (const v of group) {
      if (!flagged.has(v.id)) flagged.set(v.id, 'same_day_total');
    }
  }

  return flagged;
}

// Deterministic 0-100 score from distinct finding counts by severity.
export function computeTaxRiskScore(counts: Pick<TaxRiskSeverityCounts, 'high' | 'medium' | 'low'>): number {
  const highDeduction = Math.min(TAX_RISK_HIGH_CAP, Math.max(0, counts.high) * TAX_RISK_HIGH_WEIGHT);
  const mediumDeduction = Math.min(TAX_RISK_MEDIUM_CAP, Math.max(0, counts.medium) * TAX_RISK_MEDIUM_WEIGHT);
  const lowDeduction = Math.min(TAX_RISK_LOW_CAP, Math.max(0, counts.low) * TAX_RISK_LOW_WEIGHT);
  return Math.max(0, TAX_RISK_SCORE_MAX - highDeduction - mediumDeduction - lowDeduction);
}

// Mutually exclusive risk band classification.
// high_risk MUST be evaluated strictly BEFORE needs_review so high === 1 && score < 60 maps to high_risk.
export function classifyTaxRiskBand(input: { high: number; score: number }): TaxRiskBand {
  if (input.high >= 2 || input.score < 60) return 'high_risk';
  if (input.high === 1 || (input.score >= 60 && input.score < 85)) return 'needs_review';
  return 'low_risk';
}

export function scoreTaxRiskFindings(findings: readonly TaxRiskFinding[]): TaxRiskScoreResult {
  let high = 0;
  let medium = 0;
  let low = 0;
  let hardBlockers = 0;
  for (const f of findings) {
    if (f.severity === 'high') high += 1;
    else if (f.severity === 'medium') medium += 1;
    else low += 1;
    if (f.hardBlocker) hardBlockers += 1;
  }
  const score = computeTaxRiskScore({ high, medium, low });
  const riskBand = classifyTaxRiskBand({ high, score });
  return { score, riskBand, counts: { high, medium, low, hardBlockers } };
}

export const DECREE132_EBITDA_CAP_RATE = '0.30';
export const DECREE132_CARRYFORWARD_YEARS = 5;
export const PROVISIONAL_CIT_MIN_RATIO = '0.80';
export const PROVISIONAL_CIT_LATE_INTEREST_DAILY_RATE = '0.0003';

export const TK811_PENALTY_KEYWORDS = [
  'phạt',
  'chậm nộp',
  'vi phạm hành chính',
  'truy thu',
] as const;

export function hasTk811PenaltyKeyword(description: string | null | undefined): boolean {
  if (!description) return false;
  const lower = description.toLowerCase();
  return TK811_PENALTY_KEYWORDS.some((kw) => lower.includes(kw));
}

export interface Decree132InterestCapInput {
  year: number;
  interestExpense6351: Money;
  interestIncome515: Money;
  operatingProfit: Money;
  depreciation: Money;
  priorCarryforward: readonly CitInterestCarryforwardEntry[];
}

export interface Decree132FifoAllocation {
  originYear: number;
  expiresAfterYear: number;
  openingRemaining: Money;
  deductedThisYear: Money;
  closingRemaining: Money;
  expiredAtYearEnd: boolean;
}

export interface Decree132InterestCapResult {
  netInterest: Money;
  ebitda: Money;
  cap: Money;
  disallowedInterest: Money;
  newCarryforward: { originYear: number; remainingAmount: Money; expiresAfterYear: number } | null;
  deductibleFromCarryforward: Money;
  expiringAtYearEndAmount: Money;
  expiringCount: number;
  fifoAllocations: Decree132FifoAllocation[];
}

// Decree 132/2020/ND-CP Art. 16.3: 30% EBITDA net interest deductibility cap and 5-year FIFO carry-forward.
export function evaluateDecree132InterestCap(input: Decree132InterestCapInput): Decree132InterestCapResult {
  const zero = money(0);
  const netInterestDec = Decimal.max(zero, money(input.interestExpense6351).minus(money(input.interestIncome515)));
  const ebitdaDec = money(input.operatingProfit).plus(netInterestDec).plus(money(input.depreciation));
  const capDec = Decimal.max(zero, ebitdaDec.times(DECREE132_EBITDA_CAP_RATE)).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const disallowedDec = netInterestDec.greaterThan(capDec)
    ? netInterestDec.minus(capDec).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    : zero;

  const newCarryforward = disallowedDec.greaterThan(0)
    ? {
        originYear: input.year,
        remainingAmount: canonical(disallowedDec),
        expiresAfterYear: input.year + DECREE132_CARRYFORWARD_YEARS,
      }
    : null;

  let availableRoom = capDec.greaterThan(netInterestDec)
    ? capDec.minus(netInterestDec).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    : zero;

  const eligible = input.priorCarryforward
    .filter(
      (e) =>
        e.originYear < input.year &&
        input.year <= e.originYear + DECREE132_CARRYFORWARD_YEARS &&
        money(e.remainingAmount).greaterThan(0),
    )
    .slice()
    .sort((a, b) => a.originYear - b.originYear);

  let deductibleTotal = zero;
  let expiringTotal = zero;
  let expiringCount = 0;
  const fifoAllocations: Decree132FifoAllocation[] = [];

  for (const entry of eligible) {
    const opening = money(entry.remainingAmount);
    const deducted = availableRoom.greaterThan(0)
      ? Decimal.min(availableRoom, opening).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      : zero;
    const closing = opening.minus(deducted);
    availableRoom = availableRoom.minus(deducted);
    deductibleTotal = deductibleTotal.plus(deducted);

    const expiresAfterYear = entry.originYear + DECREE132_CARRYFORWARD_YEARS;
    const expiredAtYearEnd = expiresAfterYear === input.year && closing.greaterThan(0);
    if (expiredAtYearEnd) {
      expiringTotal = expiringTotal.plus(closing);
      expiringCount += 1;
    }

    fifoAllocations.push({
      originYear: entry.originYear,
      expiresAfterYear,
      openingRemaining: canonical(opening),
      deductedThisYear: canonical(deducted),
      closingRemaining: canonical(closing),
      expiredAtYearEnd,
    });
  }

  return {
    netInterest: canonical(netInterestDec),
    ebitda: canonical(ebitdaDec),
    cap: canonical(capDec),
    disallowedInterest: canonical(disallowedDec),
    newCarryforward,
    deductibleFromCarryforward: canonical(deductibleTotal),
    expiringAtYearEndAmount: canonical(expiringTotal),
    expiringCount,
    fifoAllocations,
  };
}

export interface ProvisionalCit80PctInput {
  year: number;
  monthNumber: number;
  today: string;
  estimateYtd: Money;
  provisionalPaid3334: Money;
  calendarYear?: boolean | undefined;
}

export interface ProvisionalCit80PctResult {
  applicable: boolean;
  deadline: string;
  threshold80Pct: Money;
  shortfall: Money;
  overdue: boolean;
  lateDays: number;
  lateInterestEstimate: Money;
}

export interface ProvisionalCit3334Entry {
  entryDate: string;
  debit: Money;
  description: string | null;
}

const PROVISIONAL_CIT_YEAR_PATTERNS: readonly RegExp[] = [
  // Structured tags: [cit:2026], [cit-payment:2026], [cit-provisional:2026], [cit-prior:2026]
  /\[(?:cit|cit-payment|cit-provisional|cit-prior):(20\d{2})\]/gi,
  // Quarter + year: Q4/2026, Q4 / 2026, Q4-2026, Q4 2026, Q4.2026, Quy 4/2026, Quy 4 nam 2026, Quy IV/2026
  /(?:^|[\s(,;:/-])(?:q(?:u[yý])?\s*(?:[1-4]|iv|i{1,3}))\s*(?:[/. -]\s*|n[ăa]m\s+)(20\d{2})(?=$|[\s),.;:/]|-(?!\d{2}))/gi,
  // Explicit Vietnamese year: nam 2026, nam tai chinh 2026, ky 2026, ky tinh thue 2026
  /(?:^|[\s(,;:/-])(?:n[ăa]m(?:\s+t[àa]i\s+ch[íi]nh)?|k[ỳy](?:\s+t[íi]nh\s+thu[ếe])?)\s*:?\s*(20\d{2})(?=$|[\s),.;:/]|-(?!\d{2}))/gi,
  // Explicit English/acronym year: FY2026, FY 2026, tax year 2026, CIT 2026, CIT for 2026, TNDN 2026
  /(?:^|[\s(,;:/-])(?:fy|tax\s+year|cit(?:\s+for)?|tndn)\s*[-:/ ]?\s*(20\d{2})(?=$|[\s),.;:/]|-(?!\d{2}))/gi,
];

// Parses an explicit tax year attribution from an account 3334 payment entry description.
// Ignores bare payment dates (e.g. "UNC ngay 20/01/2027") and returns null if ambiguous (multiple distinct years).
export function parseProvisionalCitTaxYear(description: string | null | undefined): number | null {
  if (!description) return null;
  const normalized = description.normalize('NFC').toLowerCase();
  const years = new Set<number>();
  for (const pattern of PROVISIONAL_CIT_YEAR_PATTERNS) {
    for (const match of normalized.matchAll(pattern)) {
      const year = Number(match[1]);
      if (Number.isInteger(year) && year >= 2000 && year <= 2100) {
        years.add(year);
      }
    }
  }
  if (years.size !== 1) return null;
  const [onlyYear] = years;
  return onlyYear ?? null;
}

// Separates the account 3334 payment cutoff from the annual estimate cutoff:
// December audits allow on-time January provisional payments up to (year + 1)-01-30 (Decree 91/2022).
export function provisionalCitPaymentCutoff(year: number, monthNumber: number, periodLastDate: string): string {
  return monthNumber === 12 ? `${year + 1}-01-30` : periodLastDate;
}

// Sums account 3334 debit payments attributable to `year` without double-counting across years:
// - In-year entries (year-01-01 .. periodLastDate): included unless explicitly attributed to a different tax year.
// - Post-year-end on-time January entries ((year+1)-01-01 .. (year+1)-01-30, December audits only):
//   included ONLY when explicitly attributed to `year`.
export function sumProvisionalCitPayments3334(input: {
  year: number;
  monthNumber: number;
  periodLastDate: string;
  entries: readonly ProvisionalCit3334Entry[];
}): Money {
  const yearStart = `${input.year}-01-01`;
  const paymentCutoff = provisionalCitPaymentCutoff(input.year, input.monthNumber, input.periodLastDate);
  let total = money(0);

  for (const entry of input.entries) {
    if (entry.entryDate < yearStart || entry.entryDate > paymentCutoff) continue;
    const debit = money(entry.debit);
    if (!debit.greaterThan(0)) continue;

    const attributedYear = parseProvisionalCitTaxYear(entry.description);
    if (entry.entryDate <= input.periodLastDate) {
      if (attributedYear !== null && attributedYear !== input.year) continue;
      total = total.plus(debit);
    } else {
      if (attributedYear !== input.year) continue;
      total = total.plus(debit);
    }
  }

  return canonical(total);
}

function utcDaysBetween(fromIso: string, toIso: string): number {
  const fromMs = Date.parse(`${fromIso}T00:00:00Z`);
  const toMs = Date.parse(`${toIso}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;
  return Math.floor((toMs - fromMs) / 86_400_000);
}

// Decree 126/2020/ND-CP & Decree 91/2022/ND-CP: 4-quarter provisional CIT >= 80% of annual CIT due by Jan 30
// of the following year; 0.03%/day late-payment interest estimate on shortfall after Jan 30.
export function evaluateProvisionalCit80Pct(input: ProvisionalCit80PctInput): ProvisionalCit80PctResult {
  const deadline = `${input.year + 1}-01-30`;
  if (input.calendarYear === false || input.monthNumber < 10) {
    return {
      applicable: false,
      deadline,
      threshold80Pct: '0',
      shortfall: '0',
      overdue: false,
      lateDays: 0,
      lateInterestEstimate: '0',
    };
  }
  const est = money(input.estimateYtd);
  if (!est.greaterThan(0)) {
    return {
      applicable: true,
      deadline,
      threshold80Pct: '0',
      shortfall: '0',
      overdue: false,
      lateDays: 0,
      lateInterestEstimate: '0',
    };
  }
  const threshold = est.times(PROVISIONAL_CIT_MIN_RATIO).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const paid = Decimal.max(money(0), money(input.provisionalPaid3334));
  const shortfall = paid.lessThan(threshold)
    ? threshold.minus(paid).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    : money(0);
  const overdue = input.today > deadline;
  const lateDays = overdue ? utcDaysBetween(deadline, input.today) : 0;
  const lateInterest =
    overdue && shortfall.greaterThan(0) && lateDays > 0
      ? shortfall
          .times(PROVISIONAL_CIT_LATE_INTEREST_DAILY_RATE)
          .times(lateDays)
          .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      : money(0);

  return {
    applicable: true,
    deadline,
    threshold80Pct: canonical(threshold),
    shortfall: canonical(shortfall),
    overdue,
    lateDays,
    lateInterestEstimate: canonical(lateInterest),
  };
}

export interface TaxRiskPair7Facts {
  applicable: boolean;
  year: number;
  monthNumber: number;
  today: string;
  hasRelatedPartyTransactions: boolean;
  interestExpense6351: Money;
  interestIncome515: Money;
  operatingProfit: Money;
  depreciation: Money;
  priorDisallowedInterestCarryforward: readonly CitInterestCarryforwardEntry[];
  tk811TotalDebit: Money;
  tk811EntryCount: number;
  tk811PenaltyEntryCount: number;
  registeredCharterCapital: Money | null;
  paidInCapital4111: Money;
  ytdWelfareExpense: Money;
  ytd334SalaryCredit: Money;
  citEstimateYtd: Money | null;
  provisionalPaid3334: Money;
  calendarYear?: boolean | undefined;
  decree441PurchaseCandidateCount?: number | undefined;
  decree441PurchaseCandidateAmount?: Money | undefined;
  decree441PayrollCandidateCount?: number | undefined;
  decree441PayrollCandidateAmount?: Money | undefined;
  decree441Candidates?: readonly TaxRiskDecree441Candidate[] | undefined;
  decree441Truncated?: boolean | undefined;
  decree441VouchersScanned?: number | undefined;
  decree441PurchaseDocumentsScanned?: number | undefined;
  decree441VouchersTruncated?: boolean | undefined;
  decree441PurchaseDocumentsTruncated?: boolean | undefined;
  decree441ScanTruncated?: boolean | undefined;
}

export interface TaxRiskAuditFacts {
  month: string;
  legalEntityId: string;
  regime: StatementsRegime;
  hasData?: boolean | undefined;
  pair1InvoicesVat: {
    portalListUploaded: boolean;
    missingPortalCount: number;
    amountMismatchCount: number;
    supplementarySalesCount: number;
    salesNumberGapCount: number;
    rateSplitWarningCount: number;
  };
  pair2VatLedger: {
    inputDifference: Money;
    outputDifference: Money;
    explainedByMarketplaceOrOpening: boolean;
  };
  pair3BankCashArAp: {
    bankMismatchCount: number;
    bankMismatchTotal: Money;
    negativeCashDays: number;
    balanceBreakCount: number;
    unbookedBankLines: number;
    duplicateLineCount: number;
    unallocatedArApLines: number;
    openStaffAdvances: number;
    manualBankVoucherCount: number;
  };
  pair4PayrollLedger: {
    account334NetDebit: Money;
    account338NetDebit: Money;
    reversedUnreplacedPayrollRuns: number;
    pendingPayrollProposals: number;
  };
  pair5StockLedger: {
    hasStockActivity: boolean;
    stockCloseOpen: boolean;
    stockPeriodClosed: boolean;
    negativeClosingItems: number;
    inventory156Difference: Money;
    waitingShortage1381Applies: boolean;
    waitingShortage1381Balance: Money;
    cogs632Difference: Money;
  };
  pair6CashThresholdUnusual: {
    unresolvedNonCashInvoices: number;
    unresolvedNonCashVatAtRisk: Money;
    cashVouchersAboveThreshold: number;
    cashVouchersAboveThresholdTotal: Money;
    unreviewedDuplicateInvoices: number;
    unreviewedControlManual: number;
    unreviewedAmountOutliers: number;
    unreviewedNewAccounts: number;
    unreviewedOffDay: number;
  };
  pair7CitDeductibilityProvisional?: TaxRiskPair7Facts;
  vatCutTransition?: VatCutTransitionFacts | undefined;
}

function highestSeverityOf(findings: readonly TaxRiskFinding[]): TaxRiskSeverity | null {
  if (findings.some((f) => f.severity === 'high')) return 'high';
  if (findings.some((f) => f.severity === 'medium')) return 'medium';
  if (findings.some((f) => f.severity === 'low')) return 'low';
  return null;
}

function summarizePair(key: TaxRiskPairKey, findings: TaxRiskFinding[], notApplicable = false): TaxRiskPairSummary {
  if (notApplicable && findings.length === 0) {
    return { key, status: 'not_applicable', highestSeverity: null, findings: [] };
  }
  return {
    key,
    status: findings.length > 0 ? 'finding' : 'clean',
    highestSeverity: highestSeverityOf(findings),
    findings,
  };
}

function hasHardBlockerFact(facts: TaxRiskAuditFacts): boolean {
  if (
    facts.pair1InvoicesVat.missingPortalCount + facts.pair1InvoicesVat.amountMismatchCount > 0 ||
    facts.pair1InvoicesVat.supplementarySalesCount > 0
  ) {
    return true;
  }
  if (
    !facts.pair2VatLedger.explainedByMarketplaceOrOpening &&
    (!money(facts.pair2VatLedger.inputDifference).isZero() ||
      !money(facts.pair2VatLedger.outputDifference).isZero())
  ) {
    return true;
  }
  if (
    facts.pair3BankCashArAp.bankMismatchCount > 0 ||
    facts.pair3BankCashArAp.negativeCashDays > 0 ||
    facts.pair3BankCashArAp.balanceBreakCount > 0
  ) {
    return true;
  }
  if (
    money(facts.pair4PayrollLedger.account334NetDebit).greaterThan(0) ||
    money(facts.pair4PayrollLedger.account338NetDebit).greaterThan(0) ||
    facts.pair4PayrollLedger.reversedUnreplacedPayrollRuns > 0
  ) {
    return true;
  }
  if (
    facts.pair5StockLedger.stockCloseOpen ||
    facts.pair5StockLedger.negativeClosingItems > 0 ||
    (facts.pair5StockLedger.stockPeriodClosed &&
      !money(facts.pair5StockLedger.inventory156Difference).isZero())
  ) {
    return true;
  }
  if (
    facts.pair6CashThresholdUnusual.unresolvedNonCashInvoices > 0 ||
    facts.pair6CashThresholdUnusual.cashVouchersAboveThreshold > 0 ||
    facts.pair6CashThresholdUnusual.unreviewedDuplicateInvoices > 0
  ) {
    return true;
  }
  return false;
}

export function evaluateTaxRiskAudit(facts: TaxRiskAuditFacts): TaxRiskAuditReport {
  if (facts.hasData === false && !hasHardBlockerFact(facts)) {
    return {
      month: facts.month,
      legalEntityId: facts.legalEntityId,
      regime: facts.regime,
      hasData: false,
      score: 0,
      riskBand: 'no_data',
      counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
      pairs: TAX_RISK_PAIR_KEYS.map((key) => ({
        key,
        status: 'not_applicable' as const,
        highestSeverity: null,
        findings: [],
      })),
      findings: [],
    };
  }

  // Pair 1: Invoices <-> VAT Return (01/GTGT)
  const p1: TaxRiskFinding[] = [];
  const portalMismatchTotal = facts.pair1InvoicesVat.missingPortalCount + facts.pair1InvoicesVat.amountMismatchCount;
  if (portalMismatchTotal > 0) {
    p1.push({
      pair: 'invoices_vat',
      code: 'portal_invoice_mismatch',
      severity: 'high',
      hardBlocker: true,
      count: portalMismatchTotal,
      amount: null,
    });
  }
  if (facts.pair1InvoicesVat.supplementarySalesCount > 0) {
    p1.push({
      pair: 'invoices_vat',
      code: 'unfiled_supplementary_sales',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair1InvoicesVat.supplementarySalesCount,
      amount: null,
    });
  }
  if (facts.pair1InvoicesVat.salesNumberGapCount > 0) {
    p1.push({
      pair: 'invoices_vat',
      code: 'sales_number_gaps',
      severity: 'medium',
      hardBlocker: false,
      count: facts.pair1InvoicesVat.salesNumberGapCount,
      amount: null,
    });
  }
  if (facts.pair1InvoicesVat.rateSplitWarningCount > 0) {
    p1.push({
      pair: 'invoices_vat',
      code: 'vat_rate_split_estimate',
      severity: 'medium',
      hardBlocker: false,
      count: facts.pair1InvoicesVat.rateSplitWarningCount,
      amount: null,
    });
  }
  if (!facts.pair1InvoicesVat.portalListUploaded) {
    p1.push({
      pair: 'invoices_vat',
      code: 'portal_list_not_uploaded',
      severity: 'low',
      hardBlocker: false,
      count: 1,
      amount: null,
    });
  }

  const vatCut = facts.vatCutTransition;
  const vatCutFound = vatCut ? vatCutFindings(vatCut) : [];
  for (const f of vatCutFound) p1.push({ pair: 'invoices_vat', hardBlocker: false, ...f });

  // Pair 2: VAT Return <-> 133 / 3331 Ledger
  const p2: TaxRiskFinding[] = [];
  const inputDiff = money(facts.pair2VatLedger.inputDifference);
  const outputDiff = money(facts.pair2VatLedger.outputDifference);
  if (!inputDiff.isZero()) {
    const severity: TaxRiskSeverity = facts.pair2VatLedger.explainedByMarketplaceOrOpening ? 'medium' : 'high';
    p2.push({
      pair: 'vat_ledger',
      code: 'input_vat_133_mismatch',
      severity,
      hardBlocker: severity === 'high',
      count: 1,
      amount: canonical(inputDiff.abs()),
    });
  }
  if (!outputDiff.isZero()) {
    const severity: TaxRiskSeverity = facts.pair2VatLedger.explainedByMarketplaceOrOpening ? 'medium' : 'high';
    p2.push({
      pair: 'vat_ledger',
      code: 'output_vat_3331_mismatch',
      severity,
      hardBlocker: severity === 'high',
      count: 1,
      amount: canonical(outputDiff.abs()),
    });
  }

  // Pair 3: Bank Statements <-> Cash / AR / AP (112 / 131 / 331)
  const p3: TaxRiskFinding[] = [];
  if (facts.pair3BankCashArAp.bankMismatchCount > 0) {
    p3.push({
      pair: 'bank_cash_arap',
      code: 'bank_112_balance_mismatch',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair3BankCashArAp.bankMismatchCount,
      amount: canonical(money(facts.pair3BankCashArAp.bankMismatchTotal).abs()),
    });
  }
  if (facts.pair3BankCashArAp.negativeCashDays > 0) {
    p3.push({
      pair: 'bank_cash_arap',
      code: 'negative_cash_111_days',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair3BankCashArAp.negativeCashDays,
      amount: null,
    });
  }
  if (facts.pair3BankCashArAp.balanceBreakCount > 0) {
    p3.push({
      pair: 'bank_cash_arap',
      code: 'bank_statement_balance_break',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair3BankCashArAp.balanceBreakCount,
      amount: null,
    });
  }
  if (facts.pair3BankCashArAp.unbookedBankLines > 0) {
    p3.push({
      pair: 'bank_cash_arap',
      code: 'unbooked_bank_lines',
      severity: 'medium',
      hardBlocker: false,
      count: facts.pair3BankCashArAp.unbookedBankLines,
      amount: null,
    });
  }
  if (facts.pair3BankCashArAp.duplicateLineCount > 0) {
    p3.push({
      pair: 'bank_cash_arap',
      code: 'duplicate_bank_lines',
      severity: 'medium',
      hardBlocker: false,
      count: facts.pair3BankCashArAp.duplicateLineCount,
      amount: null,
    });
  }
  if (facts.pair3BankCashArAp.unallocatedArApLines > 0) {
    p3.push({
      pair: 'bank_cash_arap',
      code: 'unallocated_ar_ap_lines',
      severity: 'medium',
      hardBlocker: false,
      count: facts.pair3BankCashArAp.unallocatedArApLines,
      amount: null,
    });
  }
  if (facts.pair3BankCashArAp.openStaffAdvances > 0) {
    p3.push({
      pair: 'bank_cash_arap',
      code: 'open_staff_advances_141',
      severity: 'low',
      hardBlocker: false,
      count: facts.pair3BankCashArAp.openStaffAdvances,
      amount: null,
    });
  }
  if (facts.pair3BankCashArAp.manualBankVoucherCount > 0) {
    p3.push({
      pair: 'bank_cash_arap',
      code: 'manual_bank_112_vouchers',
      severity: 'low',
      hardBlocker: false,
      count: facts.pair3BankCashArAp.manualBankVoucherCount,
      amount: null,
    });
  }

  // Pair 4: Payroll Postings <-> 334 / 338 Ledger
  const p4: TaxRiskFinding[] = [];
  const net334 = money(facts.pair4PayrollLedger.account334NetDebit);
  const net338 = money(facts.pair4PayrollLedger.account338NetDebit);
  if (net334.greaterThan(0)) {
    p4.push({
      pair: 'payroll_ledger',
      code: 'payroll_334_debit_overpayment',
      severity: 'high',
      hardBlocker: true,
      count: 1,
      amount: canonical(net334),
    });
  }
  if (net338.greaterThan(0)) {
    p4.push({
      pair: 'payroll_ledger',
      code: 'payroll_338_debit_overpayment',
      severity: 'high',
      hardBlocker: true,
      count: 1,
      amount: canonical(net338),
    });
  }
  if (facts.pair4PayrollLedger.reversedUnreplacedPayrollRuns > 0) {
    p4.push({
      pair: 'payroll_ledger',
      code: 'payroll_reversed_unreplaced',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair4PayrollLedger.reversedUnreplacedPayrollRuns,
      amount: null,
    });
  }
  if (facts.pair4PayrollLedger.pendingPayrollProposals > 0) {
    p4.push({
      pair: 'payroll_ledger',
      code: 'payroll_pending_proposals',
      severity: 'medium',
      hardBlocker: false,
      count: facts.pair4PayrollLedger.pendingPayrollProposals,
      amount: null,
    });
  }
  if (net334.lessThan(0)) {
    p4.push({
      pair: 'payroll_ledger',
      code: 'payroll_334_unpaid_balance',
      severity: 'medium',
      hardBlocker: false,
      count: 1,
      amount: canonical(net334.abs()),
    });
  }
  if (net338.lessThan(0)) {
    p4.push({
      pair: 'payroll_ledger',
      code: 'payroll_338_outstanding_payable',
      severity: 'low',
      hardBlocker: false,
      count: 1,
      amount: canonical(net338.abs()),
    });
  }

  // Pair 5: Stock Sub-Ledger <-> 156 / 632 Ledger
  const p5: TaxRiskFinding[] = [];
  if (facts.pair5StockLedger.stockCloseOpen) {
    p5.push({
      pair: 'stock_ledger',
      code: 'stock_close_open',
      severity: 'high',
      hardBlocker: true,
      count: 1,
      amount: null,
    });
  }
  if (facts.pair5StockLedger.negativeClosingItems > 0) {
    p5.push({
      pair: 'stock_ledger',
      code: 'stock_negative_closing',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair5StockLedger.negativeClosingItems,
      amount: null,
    });
  }
  const inv156Diff = money(facts.pair5StockLedger.inventory156Difference);
  if (facts.pair5StockLedger.stockPeriodClosed && !inv156Diff.isZero()) {
    p5.push({
      pair: 'stock_ledger',
      code: 'stock_156_ledger_mismatch',
      severity: 'high',
      hardBlocker: true,
      count: 1,
      amount: canonical(inv156Diff.abs()),
    });
  }
  if (facts.pair5StockLedger.waitingShortage1381Applies) {
    p5.push({
      pair: 'stock_ledger',
      code: 'stock_1381_waiting_shortage',
      severity: 'medium',
      hardBlocker: false,
      count: 1,
      amount: canonical(money(facts.pair5StockLedger.waitingShortage1381Balance).abs()),
    });
  }
  const cogs632Diff = money(facts.pair5StockLedger.cogs632Difference);
  if (facts.pair5StockLedger.stockPeriodClosed && !cogs632Diff.isZero()) {
    p5.push({
      pair: 'stock_ledger',
      code: 'stock_632_cogs_variance',
      severity: 'medium',
      hardBlocker: false,
      count: 1,
      amount: canonical(cogs632Diff.abs()),
    });
  }

  // Pair 6: Cash Vouchers >= Statutory Threshold & Unusual Entries
  const p6: TaxRiskFinding[] = [];
  if (facts.pair6CashThresholdUnusual.unresolvedNonCashInvoices > 0) {
    p6.push({
      pair: 'cash_threshold_unusual',
      code: 'non_cash_invoice_unchecked',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair6CashThresholdUnusual.unresolvedNonCashInvoices,
      amount: canonical(money(facts.pair6CashThresholdUnusual.unresolvedNonCashVatAtRisk).abs()),
    });
  }
  if (facts.pair6CashThresholdUnusual.cashVouchersAboveThreshold > 0) {
    p6.push({
      pair: 'cash_threshold_unusual',
      code: 'cash_voucher_above_threshold',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair6CashThresholdUnusual.cashVouchersAboveThreshold,
      amount: canonical(money(facts.pair6CashThresholdUnusual.cashVouchersAboveThresholdTotal).abs()),
    });
  }
  if (facts.pair6CashThresholdUnusual.unreviewedDuplicateInvoices > 0) {
    p6.push({
      pair: 'cash_threshold_unusual',
      code: 'unusual_duplicate_invoice',
      severity: 'high',
      hardBlocker: true,
      count: facts.pair6CashThresholdUnusual.unreviewedDuplicateInvoices,
      amount: null,
    });
  }
  if (facts.pair6CashThresholdUnusual.unreviewedControlManual > 0) {
    p6.push({
      pair: 'cash_threshold_unusual',
      code: 'unusual_control_manual',
      severity: 'high',
      hardBlocker: false,
      count: facts.pair6CashThresholdUnusual.unreviewedControlManual,
      amount: null,
    });
  }
  if (facts.pair6CashThresholdUnusual.unreviewedAmountOutliers > 0) {
    p6.push({
      pair: 'cash_threshold_unusual',
      code: 'unusual_amount_outlier',
      severity: 'medium',
      hardBlocker: false,
      count: facts.pair6CashThresholdUnusual.unreviewedAmountOutliers,
      amount: null,
    });
  }
  if (facts.pair6CashThresholdUnusual.unreviewedNewAccounts > 0) {
    p6.push({
      pair: 'cash_threshold_unusual',
      code: 'unusual_new_account',
      severity: 'medium',
      hardBlocker: false,
      count: facts.pair6CashThresholdUnusual.unreviewedNewAccounts,
      amount: null,
    });
  }
  if (facts.pair6CashThresholdUnusual.unreviewedOffDay > 0) {
    p6.push({
      pair: 'cash_threshold_unusual',
      code: 'unusual_off_day',
      severity: 'low',
      hardBlocker: false,
      count: facts.pair6CashThresholdUnusual.unreviewedOffDay,
      amount: null,
    });
  }

  // Pair 7: CIT Deductibility & 80% Provisional CIT (Decree 132, Circular 96, Decree 126/91)
  const p7: TaxRiskFinding[] = [];
  const p7Facts = facts.pair7CitDeductibilityProvisional;
  const p7Applicable = p7Facts?.applicable === true;
  let decree441Candidates: TaxRiskDecree441Candidate[] | undefined;
  let decree441Truncated: boolean | undefined;
  if (p7Applicable && p7Facts) {
    // 1. Decree 132/2020 Art. 16.3: 30% EBITDA net interest cap + 5-year FIFO carry-forward
    if (p7Facts.hasRelatedPartyTransactions) {
      const d132 = evaluateDecree132InterestCap({
        year: p7Facts.year,
        interestExpense6351: p7Facts.interestExpense6351,
        interestIncome515: p7Facts.interestIncome515,
        operatingProfit: p7Facts.operatingProfit,
        depreciation: p7Facts.depreciation,
        priorCarryforward: p7Facts.priorDisallowedInterestCarryforward,
      });
      if (money(d132.disallowedInterest).greaterThan(0)) {
        p7.push({
          pair: 'cit_deductibility_provisional',
          code: 'cit_decree132_interest_cap',
          severity: 'high',
          hardBlocker: false,
          count: 1,
          amount: d132.disallowedInterest,
        });
      }
      if (money(d132.expiringAtYearEndAmount).greaterThan(0)) {
        p7.push({
          pair: 'cit_deductibility_provisional',
          code: 'cit_decree132_carryforward_expiring',
          severity: 'medium',
          hardBlocker: false,
          count: d132.expiringCount,
          amount: d132.expiringAtYearEndAmount,
        });
      }
    }

    // 2. Circular 96/2015 Art. 4: TK 811% other expenses / penalties
    const tk811Total = money(p7Facts.tk811TotalDebit);
    if (tk811Total.greaterThan(0) && p7Facts.tk811EntryCount > 0) {
      p7.push({
        pair: 'cit_deductibility_provisional',
        code: 'cit_tt96_tk811_penalties',
        severity: p7Facts.tk811PenaltyEntryCount > 0 ? 'high' : 'medium',
        hardBlocker: false,
        count: p7Facts.tk811EntryCount,
        amount: canonical(tk811Total),
      });
    }

    // 3. Circular 96/2015 Art. 4: Unpaid charter capital interest check
    const int6351 = money(p7Facts.interestExpense6351);
    if (int6351.greaterThan(0)) {
      const paidIn = money(p7Facts.paidInCapital4111);
      if (p7Facts.registeredCharterCapital !== null) {
        const shortfall = money(p7Facts.registeredCharterCapital).minus(paidIn);
        if (shortfall.greaterThan(0)) {
          p7.push({
            pair: 'cit_deductibility_provisional',
            code: 'cit_tt96_unpaid_charter_capital',
            severity: 'high',
            hardBlocker: false,
            count: 1,
            amount: canonical(shortfall),
          });
        }
      } else if (paidIn.lessThanOrEqualTo(0)) {
        p7.push({
          pair: 'cit_deductibility_provisional',
          code: 'cit_tt96_unpaid_charter_capital',
          severity: 'low',
          hardBlocker: false,
          count: 1,
          amount: canonical(int6351),
        });
      }
    }

    // 4. Circular 96/2015 Art. 4: Staff welfare cap vs 1 month average actual salary
    const welfare = money(p7Facts.ytdWelfareExpense);
    if (welfare.greaterThan(0) && p7Facts.monthNumber >= 1) {
      const avgMonthlySalary = Decimal.max(money(0), money(p7Facts.ytd334SalaryCredit)).dividedBy(p7Facts.monthNumber);
      if (welfare.greaterThan(avgMonthlySalary)) {
        const excess = welfare.minus(avgMonthlySalary).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
        if (excess.greaterThan(0)) {
          p7.push({
            pair: 'cit_deductibility_provisional',
            code: 'cit_tt96_welfare_cap',
            severity: 'medium',
            hardBlocker: false,
            count: 1,
            amount: canonical(excess),
          });
        }
      }
    }

    // 5. Decree 126/2020 & Decree 91/2022: 80% Provisional CIT + 0.03%/day late interest after Jan 30
    if (p7Facts.calendarYear !== false && p7Facts.citEstimateYtd !== null) {
      const prov = evaluateProvisionalCit80Pct({
        year: p7Facts.year,
        monthNumber: p7Facts.monthNumber,
        today: p7Facts.today,
        estimateYtd: p7Facts.citEstimateYtd,
        provisionalPaid3334: p7Facts.provisionalPaid3334,
        calendarYear: p7Facts.calendarYear ?? true,
      });
      if (prov.applicable && money(prov.shortfall).greaterThan(0)) {
        p7.push({
          pair: 'cit_deductibility_provisional',
          code: 'cit_provisional_under_80pct',
          severity: prov.overdue ? 'high' : 'medium',
          hardBlocker: false,
          count: 1,
          amount: prov.shortfall,
        });
      }
    }

    // 6. Decree 441/2026/ND-CP (tax year 2026+): CIT deductible-expense non-cash payment exceptions
    //    separated from VAT input-deduction checks; never auto-concludes deductibility.
    if (p7Facts.year >= CIT_DECREE_441_EFFECTIVE_TAX_YEAR) {
      const purchaseCount = p7Facts.decree441PurchaseCandidateCount ?? 0;
      if (purchaseCount > 0) {
        p7.push({
          pair: 'cit_deductibility_provisional',
          code: 'cit_decree441_cash_purchase_review',
          severity: 'medium',
          hardBlocker: false,
          count: purchaseCount,
          amount: canonical(money(p7Facts.decree441PurchaseCandidateAmount ?? '0').abs()),
        });
      }
      const payrollCount = p7Facts.decree441PayrollCandidateCount ?? 0;
      if (payrollCount > 0) {
        p7.push({
          pair: 'cit_deductibility_provisional',
          code: 'cit_decree441_cash_payroll_review',
          severity: 'medium',
          hardBlocker: false,
          count: payrollCount,
          amount: canonical(money(p7Facts.decree441PayrollCandidateAmount ?? '0').abs()),
        });
      }
      if (p7Facts.decree441Candidates && p7Facts.decree441Candidates.length > 0) {
        decree441Candidates = [...p7Facts.decree441Candidates];
      }
      if (
        p7Facts.decree441Truncated ||
        p7Facts.decree441ScanTruncated ||
        p7Facts.decree441VouchersTruncated ||
        p7Facts.decree441PurchaseDocumentsTruncated
      ) {
        decree441Truncated = true;
      }
    }
  }

  const pairs: TaxRiskPairSummary[] = [
    summarizePair('invoices_vat', p1),
    summarizePair('vat_ledger', p2),
    summarizePair('bank_cash_arap', p3),
    summarizePair('payroll_ledger', p4),
    summarizePair('stock_ledger', p5, !facts.pair5StockLedger.hasStockActivity),
    summarizePair('cash_threshold_unusual', p6),
    summarizePair('cit_deductibility_provisional', p7, !p7Applicable),
  ];

  const findings = pairs.flatMap((pair) => pair.findings);
  const scored = scoreTaxRiskFindings(findings);

  const hasDecree441ScanStats =
    p7Applicable &&
    p7Facts !== undefined &&
    p7Facts.year >= CIT_DECREE_441_EFFECTIVE_TAX_YEAR &&
    (p7Facts.decree441ScanTruncated !== undefined ||
      p7Facts.decree441VouchersScanned !== undefined ||
      p7Facts.decree441PurchaseDocumentsScanned !== undefined ||
      p7Facts.decree441VouchersTruncated !== undefined ||
      p7Facts.decree441PurchaseDocumentsTruncated !== undefined);
  const decree441Scan: TaxRiskDecree441ScanStatus | undefined = hasDecree441ScanStats
    ? {
        vouchersScanned: p7Facts.decree441VouchersScanned ?? 0,
        purchaseDocumentsScanned: p7Facts.decree441PurchaseDocumentsScanned ?? 0,
        vouchersTruncated: p7Facts.decree441VouchersTruncated ?? false,
        purchaseDocumentsTruncated: p7Facts.decree441PurchaseDocumentsTruncated ?? false,
        truncated: Boolean(decree441Truncated),
      }
    : undefined;

  return {
    month: facts.month,
    legalEntityId: facts.legalEntityId,
    regime: facts.regime,
    hasData: true,
    ...scored,
    pairs,
    findings,
    ...(decree441Candidates ? { decree441Candidates } : {}),
    ...(decree441Truncated ? { decree441Truncated } : {}),
    ...(decree441Scan ? { decree441Scan } : {}),
    ...(vatCut && (vatCut.window.stage !== 'later' || vatCutFound.length > 0) ? { vatCutTransition: vatCutReport(vatCut) } : {}),
  };
}

/**
 * Resolves the canonical Vietnamese tax-law citation ID for any TaxRiskFinding code as of a YYYY-MM-DD date.
 * Automatically switches between Circular 219/2013/TT-BTC Art. 15 (< 2025-07-01) and Law 48/2024/QH15 /
 * Decree 181/2025/ND-CP Art. 26 (>= 2025-07-01), and between TT 133/2016 and TT 99/2025 by regime.
 */
export function legalRefIdForTaxRiskCode(
  code: string,
  asOfDate: string,
  regime: StatementsRegime,
): LegalCitationId {
  switch (code) {
    case 'portal_invoice_mismatch':
    case 'sales_number_gaps':
    case 'portal_list_not_uploaded':
    case 'unusual_duplicate_invoice':
    case 'vat_cut_rate_after_end':
      return 'vn/nd/123-2020-cp/art-10';
    case 'vat_rate_split_estimate':
    case 'input_vat_133_mismatch':
      return asOfDate >= '2025-07-01' ? 'vn/luat/gtgt-48-2024-qh15/art-14' : 'vn/tt/219-2013-btc/art-15';
    case 'non_cash_invoice_unchecked':
    case 'cash_voucher_above_threshold':
      return resolveNonCashPaymentLegalRefId(asOfDate);
    case 'unfiled_supplementary_sales':
    case 'output_vat_3331_mismatch':
    case 'unusual_control_manual':
    case 'unusual_amount_outlier':
    case 'unusual_new_account':
    case 'unusual_off_day':
    case 'vat_cut_late_spike':
    case 'vat_cut_timing_mismatch':
    case 'vat_cut_missing_evidence':
      return 'vn/luat/qlt-38-2019-qh14/art-17';
    case 'stock_close_open':
    case 'stock_negative_closing':
    case 'stock_156_ledger_mismatch':
    case 'stock_1381_waiting_shortage':
    case 'stock_632_cogs_variance':
      return 'vn/tt/48-2019-btc/art-4';
    case 'cit_decree132_interest_cap':
    case 'cit_decree132_carryforward_expiring':
      return 'vn/nd/132-2020-cp/art-16';
    case 'cit_tt96_tk811_penalties':
    case 'cit_tt96_unpaid_charter_capital':
    case 'cit_tt96_welfare_cap':
      return resolveCitDeductibilityLegalRefId(asOfDate);
    case 'cit_provisional_under_80pct':
      return 'vn/nd/126-2020-cp/art-8';
    case 'cit_decree441_cash_purchase_review':
    case 'cit_decree441_cash_payroll_review':
      return CIT_DECREE_441_LEGAL_REF_ID;
    case 'bank_112_balance_mismatch':
    case 'negative_cash_111_days':
    case 'bank_statement_balance_break':
    case 'unbooked_bank_lines':
    case 'duplicate_bank_lines':
    case 'unallocated_ar_ap_lines':
    case 'open_staff_advances_141':
    case 'manual_bank_112_vouchers':
    case 'payroll_334_debit_overpayment':
    case 'payroll_338_debit_overpayment':
    case 'payroll_reversed_unreplaced':
    case 'payroll_pending_proposals':
    case 'payroll_334_unpaid_balance':
    case 'payroll_338_outstanding_payable':
      return regime === 'tt99' && asOfDate >= '2026-01-01'
        ? 'vn/tt/99-2025-btc/art-1'
        : 'vn/tt/133-2016-btc/art-12';
    default:
      return 'vn/luat/qlt-38-2019-qh14/art-17';
  }
}

/**
 * Attaches canonical legalRefId and asOfDate onto every TaxRiskFinding in a TaxRiskAuditReport
 * while preserving score, riskBand, counts, pair summaries, and existing explanation metadata.
 */
export function attachTaxRiskLegalCitations(
  report: TaxRiskAuditReport,
  asOfDate: string,
): TaxRiskAuditReport {
  const enrich = (finding: TaxRiskFinding): TaxRiskFinding => {
    const isDecree441 =
      finding.code === 'cit_decree441_cash_purchase_review' ||
      finding.code === 'cit_decree441_cash_payroll_review';
    const effectiveAsOf =
      isDecree441 && asOfDate < CIT_DECREE_441_ISSUED_DATE ? CIT_DECREE_441_ISSUED_DATE : asOfDate;
    return {
      ...finding,
      legalRefId: finding.legalRefId ?? legalRefIdForTaxRiskCode(finding.code, effectiveAsOf, report.regime),
      asOfDate: finding.asOfDate ?? effectiveAsOf,
    };
  };
  const pairs = report.pairs.map((pair) => ({
    ...pair,
    findings: pair.findings.map(enrich),
  }));
  const findings = pairs.flatMap((pair) => pair.findings);
  return {
    ...report,
    pairs,
    findings,
  };
}

// ---------------------------------------------------------------------------
// Managerial P&L (Wave 64a, issue #7911)
// ---------------------------------------------------------------------------

export const MANAGERIAL_PNL_CHANNELS = ['shopee', 'tiktok', 'lazada', 'direct', 'unattributed'] as const;
export type ManagerialPnlChannel = (typeof MANAGERIAL_PNL_CHANNELS)[number];

export const MANAGERIAL_PNL_OPERATING_CONTRIBUTION_LABEL =
  'Operating Contribution (before financial income 515 / expense 635)';

export const MANAGERIAL_PNL_TOP_LIMIT_DEFAULT = 10;
export const MANAGERIAL_PNL_TOP_LIMIT_MAX = 25;

export interface ManagerialPnlLedgerLine {
  accountCode: string;
  debit: Money;
  credit: Money;
  // True when this line belongs to an entry that also touches account 521% (TT99 closing entry Dr 511 / Cr 521).
  entryTouches521?: boolean;
}

export interface ManagerialPnlChannelInput {
  channel: Exclude<ManagerialPnlChannel, 'unattributed'>;
  netRevenue: Money;
  cogs: Money;
  platformFees?: Money;
}

export interface ManagerialPnlSkuInput {
  itemId: string;
  skuCode: string;
  itemName: string;
  netRevenue: Money;
  cogs: Money;
}

export interface ManagerialPnlCustomerInput {
  partyId: string;
  duplicateOf?: string | null;
  customerName: string;
  netRevenue: Money;
  cogs: Money;
}

export interface ManagerialPnlOverflowInput {
  count: number;
  netRevenue: Money;
  cogs: Money;
}

export interface ManagerialPnlInput {
  month: string;
  legalEntityId: string;
  regime: StatementsRegime;
  stockClosePending?: boolean;
  topLimit?: number;
  lines: readonly ManagerialPnlLedgerLine[];
  previousLines?: readonly ManagerialPnlLedgerLine[] | null;
  channels?: readonly ManagerialPnlChannelInput[];
  skus?: readonly ManagerialPnlSkuInput[];
  customers?: readonly ManagerialPnlCustomerInput[];
  skuOverflow?: ManagerialPnlOverflowInput | null;
  customerOverflow?: ManagerialPnlOverflowInput | null;
}

export interface ManagerialPnlSummary {
  grossRevenue: Money;
  revenueDeductions: Money;
  netRevenue: Money;
  cogs: Money;
  grossProfit: Money;
  grossMarginPct: string | null;
  sellingExpenses: Money;
  adminExpenses: Money;
  operatingExpenses: Money;
  // Explicitly distinct from statutory B02 Line 30 (which includes 515 financial income and 635 financial expense).
  operatingContribution: Money;
  operatingContributionLabel: string;
  operatingContributionMarginPct: string | null;
}

export interface ManagerialPnlComparison {
  previousNetRevenue: Money;
  netRevenueDelta: Money;
  netRevenueChangePct: string | null;
  previousGrossMarginPct: string | null;
  grossMarginDeltaBps: string | null;
  previousOperatingContribution: Money;
  operatingContributionDelta: Money;
}

export interface ManagerialPnlChannelRow {
  channel: ManagerialPnlChannel;
  netRevenue: Money;
  cogs: Money;
  grossProfit: Money;
  grossMarginPct: string | null;
  platformFees: Money;
  contributionAfterFees: Money;
  revenueSharePct: string | null;
}

export interface ManagerialPnlSkuRow {
  itemId: string | null;
  skuCode: string | null;
  itemName: string;
  kind: 'item' | 'other_items' | 'unattributed';
  netRevenue: Money;
  cogs: Money;
  grossProfit: Money;
  grossMarginPct: string | null;
  revenueSharePct: string | null;
}

export interface ManagerialPnlCustomerRow {
  partyId: string | null;
  customerName: string;
  kind: 'customer' | 'other_customers' | 'unattributed';
  netRevenue: Money;
  cogs: Money;
  grossProfit: Money;
  grossMarginPct: string | null;
  revenueSharePct: string | null;
}

export interface ManagerialPnlReport {
  month: string;
  legalEntityId: string;
  regime: StatementsRegime;
  stockClosePending: boolean;
  summary: ManagerialPnlSummary;
  comparison: ManagerialPnlComparison | null;
  byChannel: ManagerialPnlChannelRow[];
  bySku: ManagerialPnlSkuRow[];
  byCustomer: ManagerialPnlCustomerRow[];
  skuOverflowCount?: number;
  customerOverflowCount?: number;
}

function pctString(numerator: DecimalValue, denominator: DecimalValue): string | null {
  if (denominator.isZero()) return null;
  const pct = numerator.dividedBy(denominator).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return pct.isZero() ? '0.00' : pct.toFixed(2);
}

export function summarizeManagerialPnlLines(
  regime: StatementsRegime,
  lines: readonly ManagerialPnlLedgerLine[],
): ManagerialPnlSummary {
  let grossRevenue = money(0);
  let revenueDeductions = money(0);
  let cogs = money(0);
  let sellingExpenses = money(0);
  let adminExpenses = money(0);

  for (const line of lines) {
    const code = line.accountCode;
    const debit = money(line.debit);
    const credit = money(line.credit);

    if (code.startsWith('511')) {
      grossRevenue = grossRevenue.plus(credit);
      if (regime === 'tt99') {
        if (!line.entryTouches521) {
          revenueDeductions = revenueDeductions.plus(debit);
        }
      } else {
        revenueDeductions = revenueDeductions.plus(debit);
      }
    } else if (regime === 'tt99' && code.startsWith('521')) {
      revenueDeductions = revenueDeductions.plus(debit);
    } else if (code.startsWith('632')) {
      cogs = cogs.plus(debit).minus(credit);
    } else if (regime === 'tt99') {
      if (code.startsWith('641')) {
        sellingExpenses = sellingExpenses.plus(debit).minus(credit);
      } else if (code.startsWith('642')) {
        adminExpenses = adminExpenses.plus(debit).minus(credit);
      }
    } else if (code.startsWith('6421')) {
      sellingExpenses = sellingExpenses.plus(debit).minus(credit);
    } else if (code.startsWith('642')) {
      adminExpenses = adminExpenses.plus(debit).minus(credit);
    }
  }

  const netRevenue = grossRevenue.minus(revenueDeductions);
  const grossProfit = netRevenue.minus(cogs);
  const operatingExpenses = sellingExpenses.plus(adminExpenses);
  const operatingContribution = grossProfit.minus(operatingExpenses);

  return {
    grossRevenue: canonical(grossRevenue),
    revenueDeductions: canonical(revenueDeductions),
    netRevenue: canonical(netRevenue),
    cogs: canonical(cogs),
    grossProfit: canonical(grossProfit),
    grossMarginPct: pctString(grossProfit, netRevenue),
    sellingExpenses: canonical(sellingExpenses),
    adminExpenses: canonical(adminExpenses),
    operatingExpenses: canonical(operatingExpenses),
    operatingContribution: canonical(operatingContribution),
    operatingContributionLabel: MANAGERIAL_PNL_OPERATING_CONTRIBUTION_LABEL,
    operatingContributionMarginPct: pctString(operatingContribution, netRevenue),
  };
}

function buildChannelBreakdown(
  totalNetRevenue: DecimalValue,
  totalCogs: DecimalValue,
  channels: readonly ManagerialPnlChannelInput[],
): ManagerialPnlChannelRow[] {
  const knownChannels: readonly Exclude<ManagerialPnlChannel, 'unattributed'>[] = [
    'shopee',
    'tiktok',
    'lazada',
    'direct',
  ];
  const acc = new Map<Exclude<ManagerialPnlChannel, 'unattributed'>, { rev: DecimalValue; cogs: DecimalValue; fees: DecimalValue }>();
  for (const ch of knownChannels) {
    acc.set(ch, { rev: money(0), cogs: money(0), fees: money(0) });
  }
  for (const row of channels) {
    const slot = acc.get(row.channel);
    if (!slot) continue;
    slot.rev = slot.rev.plus(money(row.netRevenue));
    slot.cogs = slot.cogs.plus(money(row.cogs));
    slot.fees = slot.fees.plus(money(row.platformFees ?? '0'));
  }

  let attributedRev = money(0);
  let attributedCogs = money(0);
  const rows: ManagerialPnlChannelRow[] = [];

  for (const ch of knownChannels) {
    const slot = acc.get(ch);
    if (!slot) continue;
    if (slot.rev.isZero() && slot.cogs.isZero() && slot.fees.isZero()) continue;
    attributedRev = attributedRev.plus(slot.rev);
    attributedCogs = attributedCogs.plus(slot.cogs);
    const grossProfit = slot.rev.minus(slot.cogs);
    const contributionAfterFees = grossProfit.minus(slot.fees);
    rows.push({
      channel: ch,
      netRevenue: canonical(slot.rev),
      cogs: canonical(slot.cogs),
      grossProfit: canonical(grossProfit),
      grossMarginPct: pctString(grossProfit, slot.rev),
      platformFees: canonical(slot.fees),
      contributionAfterFees: canonical(contributionAfterFees),
      revenueSharePct: pctString(slot.rev, totalNetRevenue),
    });
  }

  rows.sort((a, b) => {
    const cmp = money(b.netRevenue).comparedTo(money(a.netRevenue));
    return cmp !== 0 ? cmp : a.channel.localeCompare(b.channel);
  });

  const unattributedRev = totalNetRevenue.minus(attributedRev);
  const unattributedCogs = totalCogs.minus(attributedCogs);
  if (!unattributedRev.isZero() || !unattributedCogs.isZero() || rows.length === 0) {
    const unattributedGp = unattributedRev.minus(unattributedCogs);
    rows.push({
      channel: 'unattributed',
      netRevenue: canonical(unattributedRev),
      cogs: canonical(unattributedCogs),
      grossProfit: canonical(unattributedGp),
      grossMarginPct: pctString(unattributedGp, unattributedRev),
      platformFees: '0',
      contributionAfterFees: canonical(unattributedGp),
      revenueSharePct: pctString(unattributedRev, totalNetRevenue),
    });
  }

  return rows;
}

function buildSkuBreakdown(
  totalNetRevenue: DecimalValue,
  totalCogs: DecimalValue,
  skus: readonly ManagerialPnlSkuInput[],
  topLimit: number,
  overflow?: ManagerialPnlOverflowInput | null,
): ManagerialPnlSkuRow[] {
  const merged = new Map<string, { itemId: string; skuCode: string; itemName: string; rev: DecimalValue; cogs: DecimalValue }>();
  for (const s of skus) {
    const existing = merged.get(s.itemId);
    if (existing) {
      existing.rev = existing.rev.plus(money(s.netRevenue));
      existing.cogs = existing.cogs.plus(money(s.cogs));
    } else {
      merged.set(s.itemId, {
        itemId: s.itemId,
        skuCode: s.skuCode,
        itemName: s.itemName,
        rev: money(s.netRevenue),
        cogs: money(s.cogs),
      });
    }
  }

  const sorted = [...merged.values()]
    .filter((r) => !r.rev.isZero() || !r.cogs.isZero())
    .sort((a, b) => {
      const cmp = b.rev.comparedTo(a.rev);
      if (cmp !== 0) return cmp;
      const skuCmp = a.skuCode.localeCompare(b.skuCode);
      return skuCmp !== 0 ? skuCmp : a.itemId.localeCompare(b.itemId);
    });

  const top = sorted.slice(0, topLimit);
  const rest = sorted.slice(topLimit);

  let accountedRev = money(0);
  let accountedCogs = money(0);
  const rows: ManagerialPnlSkuRow[] = [];

  for (const item of top) {
    accountedRev = accountedRev.plus(item.rev);
    accountedCogs = accountedCogs.plus(item.cogs);
    const gp = item.rev.minus(item.cogs);
    rows.push({
      itemId: item.itemId,
      skuCode: item.skuCode,
      itemName: item.itemName,
      kind: 'item',
      netRevenue: canonical(item.rev),
      cogs: canonical(item.cogs),
      grossProfit: canonical(gp),
      grossMarginPct: pctString(gp, item.rev),
      revenueSharePct: pctString(item.rev, totalNetRevenue),
    });
  }

  const hasOverflow = overflow !== undefined && overflow !== null && overflow.count > 0;
  if (rest.length > 0 || hasOverflow) {
    let otherRev = hasOverflow ? money(overflow.netRevenue) : money(0);
    let otherCogs = hasOverflow ? money(overflow.cogs) : money(0);
    for (const item of rest) {
      otherRev = otherRev.plus(item.rev);
      otherCogs = otherCogs.plus(item.cogs);
    }
    accountedRev = accountedRev.plus(otherRev);
    accountedCogs = accountedCogs.plus(otherCogs);
    const otherGp = otherRev.minus(otherCogs);
    rows.push({
      itemId: null,
      skuCode: null,
      itemName: 'other_items',
      kind: 'other_items',
      netRevenue: canonical(otherRev),
      cogs: canonical(otherCogs),
      grossProfit: canonical(otherGp),
      grossMarginPct: pctString(otherGp, otherRev),
      revenueSharePct: pctString(otherRev, totalNetRevenue),
    });
  }

  const unattributedRev = totalNetRevenue.minus(accountedRev);
  const unattributedCogs = totalCogs.minus(accountedCogs);
  if (!unattributedRev.isZero() || !unattributedCogs.isZero() || rows.length === 0) {
    const unattributedGp = unattributedRev.minus(unattributedCogs);
    rows.push({
      itemId: null,
      skuCode: null,
      itemName: 'unattributed',
      kind: 'unattributed',
      netRevenue: canonical(unattributedRev),
      cogs: canonical(unattributedCogs),
      grossProfit: canonical(unattributedGp),
      grossMarginPct: pctString(unattributedGp, unattributedRev),
      revenueSharePct: pctString(unattributedRev, totalNetRevenue),
    });
  }

  return rows;
}

function buildCustomerBreakdown(
  totalNetRevenue: DecimalValue,
  totalCogs: DecimalValue,
  customers: readonly ManagerialPnlCustomerInput[],
  topLimit: number,
  overflow?: ManagerialPnlOverflowInput | null,
): ManagerialPnlCustomerRow[] {
  // Fold duplicate_of into the canonical partyId when present.
  const merged = new Map<string, { partyId: string; customerName: string; rev: DecimalValue; cogs: DecimalValue }>();
  for (const c of customers) {
    const canonicalId = c.duplicateOf ?? c.partyId;
    const isCanonical = c.duplicateOf === undefined || c.duplicateOf === null;
    const existing = merged.get(canonicalId);
    if (existing) {
      existing.rev = existing.rev.plus(money(c.netRevenue));
      existing.cogs = existing.cogs.plus(money(c.cogs));
      if (isCanonical) existing.customerName = c.customerName;
    } else {
      merged.set(canonicalId, {
        partyId: canonicalId,
        customerName: c.customerName,
        rev: money(c.netRevenue),
        cogs: money(c.cogs),
      });
    }
  }

  const sorted = [...merged.values()]
    .filter((r) => !r.rev.isZero() || !r.cogs.isZero())
    .sort((a, b) => {
      const cmp = b.rev.comparedTo(a.rev);
      return cmp !== 0 ? cmp : a.partyId.localeCompare(b.partyId);
    });

  const top = sorted.slice(0, topLimit);
  const rest = sorted.slice(topLimit);

  let accountedRev = money(0);
  let accountedCogs = money(0);
  const rows: ManagerialPnlCustomerRow[] = [];

  for (const cust of top) {
    accountedRev = accountedRev.plus(cust.rev);
    accountedCogs = accountedCogs.plus(cust.cogs);
    const gp = cust.rev.minus(cust.cogs);
    rows.push({
      partyId: cust.partyId,
      customerName: cust.customerName,
      kind: 'customer',
      netRevenue: canonical(cust.rev),
      cogs: canonical(cust.cogs),
      grossProfit: canonical(gp),
      grossMarginPct: pctString(gp, cust.rev),
      revenueSharePct: pctString(cust.rev, totalNetRevenue),
    });
  }

  const hasOverflow = overflow !== undefined && overflow !== null && overflow.count > 0;
  if (rest.length > 0 || hasOverflow) {
    let otherRev = hasOverflow ? money(overflow.netRevenue) : money(0);
    let otherCogs = hasOverflow ? money(overflow.cogs) : money(0);
    for (const cust of rest) {
      otherRev = otherRev.plus(cust.rev);
      otherCogs = otherCogs.plus(cust.cogs);
    }
    accountedRev = accountedRev.plus(otherRev);
    accountedCogs = accountedCogs.plus(otherCogs);
    const otherGp = otherRev.minus(otherCogs);
    rows.push({
      partyId: null,
      customerName: 'other_customers',
      kind: 'other_customers',
      netRevenue: canonical(otherRev),
      cogs: canonical(otherCogs),
      grossProfit: canonical(otherGp),
      grossMarginPct: pctString(otherGp, otherRev),
      revenueSharePct: pctString(otherRev, totalNetRevenue),
    });
  }

  const unattributedRev = totalNetRevenue.minus(accountedRev);
  const unattributedCogs = totalCogs.minus(accountedCogs);
  if (!unattributedRev.isZero() || !unattributedCogs.isZero() || rows.length === 0) {
    const unattributedGp = unattributedRev.minus(unattributedCogs);
    rows.push({
      partyId: null,
      customerName: 'unattributed',
      kind: 'unattributed',
      netRevenue: canonical(unattributedRev),
      cogs: canonical(unattributedCogs),
      grossProfit: canonical(unattributedGp),
      grossMarginPct: pctString(unattributedGp, unattributedRev),
      revenueSharePct: pctString(unattributedRev, totalNetRevenue),
    });
  }

  return rows;
}

export function buildManagerialPnl(input: ManagerialPnlInput): ManagerialPnlReport {
  const topLimit = Math.max(
    1,
    Math.min(MANAGERIAL_PNL_TOP_LIMIT_MAX, input.topLimit ?? MANAGERIAL_PNL_TOP_LIMIT_DEFAULT),
  );
  const summary = summarizeManagerialPnlLines(input.regime, input.lines);
  const totalNetRevenue = money(summary.netRevenue);
  const totalCogs = money(summary.cogs);

  let comparison: ManagerialPnlComparison | null = null;
  if (input.previousLines !== undefined && input.previousLines !== null) {
    const prev = summarizeManagerialPnlLines(input.regime, input.previousLines);
    const prevNetRev = money(prev.netRevenue);
    const netRevenueDelta = totalNetRevenue.minus(prevNetRev);
    const prevOpContrib = money(prev.operatingContribution);
    const operatingContributionDelta = money(summary.operatingContribution).minus(prevOpContrib);
    const grossMarginDeltaBps =
      summary.grossMarginPct !== null && prev.grossMarginPct !== null
        ? canonical(money(summary.grossMarginPct).minus(money(prev.grossMarginPct)).times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP))
        : null;
    comparison = {
      previousNetRevenue: prev.netRevenue,
      netRevenueDelta: canonical(netRevenueDelta),
      netRevenueChangePct: pctString(netRevenueDelta, prevNetRev),
      previousGrossMarginPct: prev.grossMarginPct,
      grossMarginDeltaBps,
      previousOperatingContribution: prev.operatingContribution,
      operatingContributionDelta: canonical(operatingContributionDelta),
    };
  }

  const skuOverflowCount = input.skuOverflow && input.skuOverflow.count > 0 ? input.skuOverflow.count : 0;
  const customerOverflowCount = input.customerOverflow && input.customerOverflow.count > 0 ? input.customerOverflow.count : 0;

  return {
    month: input.month,
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    stockClosePending: input.stockClosePending ?? false,
    summary,
    comparison,
    byChannel: buildChannelBreakdown(totalNetRevenue, totalCogs, input.channels ?? []),
    bySku: buildSkuBreakdown(totalNetRevenue, totalCogs, input.skus ?? [], topLimit, input.skuOverflow),
    byCustomer: buildCustomerBreakdown(totalNetRevenue, totalCogs, input.customers ?? [], topLimit, input.customerOverflow),
    ...(skuOverflowCount > 0 ? { skuOverflowCount } : {}),
    ...(customerOverflowCount > 0 ? { customerOverflowCount } : {}),
  };
}
