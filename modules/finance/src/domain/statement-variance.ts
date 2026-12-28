// SPDX-License-Identifier: AGPL-3.0-only
// Pure comparative financial statement variance engine & GL drilldown rule helpers
// (Wave 7C-1A, issue #10958, parent #10813).
// All money, deltaVnd, deltaPct, and materiality threshold calculations use exact decimal.js
// arithmetic (zero JS float math). Supports Vietnam TT133/TT99 (VND) and International
// regimes (US GAAP, UK GAAP, IFRS for SMEs) with currency-aware SME materiality floors (#12568).
import { Decimal, money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import {
  isInternationalRegime,
  voucherCode,
  type AccountingRegime,
  type DrilldownVoucherSourceKind,
  type StatementKind,
  type StatementLineVariance,
  type StatementMoverCategory,
  type StatementTopMover,
  type StatementsVariance,
  type StatementVarianceMap,
  type VarianceDirection,
  type VoucherType,
} from '@ludy/kernel-contract';
import { canonical, parseDecimal } from './money.ts';
import type { ReportLineDef, Take } from './tt133-reports.ts';

// Default OPC/SME materiality thresholds: at least 1,000,000 VND (or currency-scaled SME floor)
// absolute change AND at least 10% relative change when prior !== 0 (any |deltaVnd| >= minAmount
// is material when prior === 0).
export const STATEMENT_VARIANCE_MIN_AMOUNT_VND = '1000000';
export const STATEMENT_VARIANCE_MIN_AMOUNT_DEFAULT_GLOBAL = '50';
export const STATEMENT_VARIANCE_MIN_AMOUNT_BY_CURRENCY: Readonly<Record<string, string>> = {
  VND: STATEMENT_VARIANCE_MIN_AMOUNT_VND,
  JPY: '6000',
  KRW: '50000',
  USD: '50',
  EUR: '50',
  GBP: '40',
  SGD: '60',
  AUD: '75',
  CAD: '65',
  NZD: '75',
  HKD: '400',
  AED: '180',
  CNY: '350',
  THB: '1500',
  INR: '4000',
  KWD: '15',
  BHD: '20',
  CLF: '1',
};
export const STATEMENT_VARIANCE_MIN_PERCENT = '10';
export const STATEMENT_VARIANCE_TOP_MOVERS_LIMIT = 5;

/** Deterministic currency-aware financial statement variance materiality floor as a canonical decimal string. */
export function statementVarianceMinAmount(bookCurrency?: string): string {
  const code = (bookCurrency ?? 'VND').trim().toUpperCase();
  if (code === '' || code === 'VND') return STATEMENT_VARIANCE_MIN_AMOUNT_VND;
  return Object.hasOwn(STATEMENT_VARIANCE_MIN_AMOUNT_BY_CURRENCY, code)
    ? STATEMENT_VARIANCE_MIN_AMOUNT_BY_CURRENCY[code]!
    : STATEMENT_VARIANCE_MIN_AMOUNT_DEFAULT_GLOBAL;
}

/** Deterministic currency-aware financial statement variance materiality floor as an exact Decimal. */
export function statementVarianceMinAmountDecimal(bookCurrency?: string): DecimalValue {
  return new Decimal(statementVarianceMinAmount(bookCurrency));
}

export interface VarianceThresholds {
  minAmountVnd?: Money;
  minPercent?: string;
  bookCurrency?: string;
}

export interface StatementLineAmount {
  code: string;
  label: string;
  amount: Money;
  total: boolean;
}

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const DEFAULT_MIN_PERCENT = new Decimal(STATEMENT_VARIANCE_MIN_PERCENT);

function resolveThresholds(thresholds?: VarianceThresholds): { minAmount: DecimalValue; minPercent: DecimalValue } {
  const minAmount =
    thresholds?.minAmountVnd !== undefined
      ? parseDecimal(thresholds.minAmountVnd).abs()
      : statementVarianceMinAmountDecimal(thresholds?.bookCurrency);
  const minPercent = thresholds?.minPercent !== undefined ? parseDecimal(thresholds.minPercent).abs() : DEFAULT_MIN_PERCENT;
  return { minAmount, minPercent };
}

/**
 * Computes exact decimal.js variance between current and prior amounts:
 * - deltaVnd = current - prior (canonical decimal string, never "-0")
 * - deltaPct = null when prior === 0; otherwise ((current - prior) / |prior|) * 100 rounded HALF_UP to 2 decimals.
 *   Dividing by |prior| keeps the percentage sign aligned with deltaVnd on negative-to-positive and
 *   negative-to-more-negative transitions.
 * - material = |deltaVnd| >= minAmount AND (prior === 0 OR |deltaVnd| * 100 >= minPercent * |prior|).
 */
export function computeLineVariance(
  currentAmount: Money,
  priorAmount: Money,
  thresholds?: VarianceThresholds,
): StatementLineVariance {
  const current = parseDecimal(currentAmount);
  const prior = parseDecimal(priorAmount);
  const delta = current.minus(prior);
  const absDelta = delta.abs();
  const absPrior = prior.abs();
  const { minAmount, minPercent } = resolveThresholds(thresholds);

  let deltaPct: string | null = null;
  if (!absPrior.isZero()) {
    const pct = delta.dividedBy(absPrior).times(HUNDRED).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    deltaPct = pct.isZero() ? '0.00' : pct.toFixed(2);
  }

  const direction: VarianceDirection = delta.greaterThan(ZERO) ? 'up' : delta.lessThan(ZERO) ? 'down' : 'flat';
  const crossesAmount = absDelta.greaterThanOrEqualTo(minAmount);
  const crossesPercent = absPrior.isZero()
    ? !absDelta.isZero()
    : absDelta.times(HUNDRED).greaterThanOrEqualTo(minPercent.times(absPrior));

  return {
    prior: canonical(prior),
    deltaVnd: canonical(delta),
    deltaPct,
    direction,
    material: crossesAmount && crossesPercent,
  };
}

/** Computes a StatementVarianceMap keyed by line code for every line in `lines`. */
export function computeStatementVarianceMap(
  lines: ReadonlyArray<Pick<StatementLineAmount, 'code' | 'amount'>>,
  priorAmounts: Readonly<Record<string, Money>>,
  thresholds?: VarianceThresholds,
): StatementVarianceMap {
  const out: StatementVarianceMap = {};
  for (const line of lines) {
    out[line.code] = computeLineVariance(line.amount, priorAmounts[line.code] ?? '0', thresholds);
  }
  return out;
}

const B01_STRUCTURAL_SKIP_TT133 = new Set(['120', '130', '140', '150', '160', '180', '200', '300', '400', '500']);
const B01_STRUCTURAL_SKIP_TT99 = new Set([
  '100',
  '110',
  '120',
  '130',
  '140',
  '150',
  '160',
  '200',
  '210',
  '220',
  '221',
  '224',
  '227',
  '230',
  '231',
  '233',
  '240',
  '250',
  '260',
  '270',
  '280',
  '300',
  '310',
  '330',
  '400',
  '411',
  '420',
  '440',
]);
const B03_SUBTOTAL_SKIP = new Set(['20', '30', '40', '70']);
const INTL_B01_STRUCTURAL_SKIP = new Set([
  'current_assets_total',
  'non_current_assets_total',
  'total_assets',
  'current_liabilities_total',
  'non_current_liabilities_total',
  'total_liabilities',
  'total_equity',
  'total_liabilities_and_equity',
]);
const INTL_B02_SUBTOTAL_SKIP = new Set([
  'total_operating_expenses',
  'operating_income',
  'net_finance_and_fx',
  'net_other_income',
]);
const INTL_B03_SUBTOTAL_SKIP = new Set([
  'operating_total',
  'investing_total',
  'financing_total',
  'opening_cash',
  'closing_cash',
]);

const INTL_B01_CATEGORY_BY_KEY: Readonly<Record<string, StatementMoverCategory>> = {
  cash_and_equivalents: 'cash',
  accounts_receivable: 'receivables',
  allowance_doubtful_accounts: 'receivables',
  other_receivables: 'receivables',
  inventory: 'inventory',
  inventory_provision: 'inventory',
  fixed_assets: 'fixed_assets',
  accumulated_depreciation: 'fixed_assets',
  intangible_assets: 'fixed_assets',
  accumulated_amortization: 'fixed_assets',
  construction_in_progress: 'fixed_assets',
  accounts_payable: 'payables',
  short_term_loans: 'loans',
  long_term_loans: 'loans',
  share_capital: 'equity',
  additional_paid_in_capital: 'equity',
  retained_earnings: 'equity',
  current_period_net_income: 'equity',
  reserves_and_drawings: 'equity',
  total_equity: 'equity',
};

const INTL_B02_CATEGORY_BY_KEY: Readonly<Record<string, StatementMoverCategory>> = {
  revenue: 'revenue',
  sales_deductions: 'revenue',
  net_revenue: 'revenue',
  cost_of_goods_sold: 'cogs',
  gross_profit: 'margin',
  selling_expense: 'operating_expense',
  admin_expense: 'operating_expense',
  other_operating_expense: 'operating_expense',
  total_operating_expenses: 'operating_expense',
  finance_income: 'financial',
  fx_gain: 'financial',
  finance_expense: 'financial',
  fx_loss: 'financial',
  net_finance_and_fx: 'financial',
  operating_income: 'profit',
  profit_before_tax: 'profit',
  net_income: 'profit',
};

/** Maps a statement line code to a semantic mover category for P&L, Balance Sheet, and Cash Flow. */
export function statementMoverCategory(
  statement: StatementKind,
  code: string,
  regime: AccountingRegime = 'tt133',
): StatementMoverCategory {
  if (statement === 'b03') return 'cash_flow';
  if (isInternationalRegime(regime)) {
    if (statement === 'b02') {
      return Object.hasOwn(INTL_B02_CATEGORY_BY_KEY, code) ? INTL_B02_CATEGORY_BY_KEY[code]! : 'other';
    }
    return Object.hasOwn(INTL_B01_CATEGORY_BY_KEY, code) ? INTL_B01_CATEGORY_BY_KEY[code]! : 'other';
  }
  if (statement === 'b02') {
    if (code === '01' || code === '02' || code === '10') return 'revenue';
    if (code === '11') return 'cogs';
    if (code === '20') return 'margin';
    if (regime === 'tt99') {
      if (code === '25' || code === '26') return 'operating_expense';
      if (code === '21' || code === '22' || code === '23' || code === '24') return 'financial';
    } else {
      if (code === '24') return 'operating_expense';
      if (code === '21' || code === '22' || code === '23') return 'financial';
    }
    if (code === '30' || code === '40' || code === '50' || code === '60') return 'profit';
    return 'other';
  }
  // B01 Balance Sheet
  if (code === '110' || code === '111' || code === '112') return 'cash';
  if (code === '131' || code === '130' || code === '211') return 'receivables';
  if (code === '141' || code === '140' || code === '142') return 'inventory';
  if (
    (regime === 'tt133' && (code === '150' || code === '151' || code === '152')) ||
    (regime === 'tt99' &&
      (code === '220' ||
        code === '221' ||
        code === '222' ||
        code === '223' ||
        code === '224' ||
        code === '225' ||
        code === '226' ||
        code === '227' ||
        code === '228' ||
        code === '229'))
  ) {
    return 'fixed_assets';
  }
  if (code === '311' || code === '331') return 'payables';
  if ((regime === 'tt133' && code === '316') || (regime === 'tt99' && (code === '321' || code === '339'))) {
    return 'loans';
  }
  if (code.startsWith('4')) return 'equity';
  return 'other';
}

const STATEMENT_RANK_ORDER: Record<StatementKind, number> = { b02: 0, b01: 1, b03: 2 };

export function compareTopMovers(a: StatementTopMover, b: StatementTopMover): number {
  const absDiff = parseDecimal(b.deltaVnd).abs().comparedTo(parseDecimal(a.deltaVnd).abs());
  if (absDiff !== 0) return absDiff;
  if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
  if (a.deltaPct !== null && b.deltaPct !== null) {
    const pctDiff = parseDecimal(b.deltaPct).abs().comparedTo(parseDecimal(a.deltaPct).abs());
    if (pctDiff !== 0) return pctDiff;
  } else if (a.deltaPct === null && b.deltaPct !== null) {
    return -1;
  } else if (a.deltaPct !== null && b.deltaPct === null) {
    return 1;
  }
  const stmtDiff = STATEMENT_RANK_ORDER[a.statement] - STATEMENT_RANK_ORDER[b.statement];
  if (stmtDiff !== 0) return stmtDiff;
  return a.code.localeCompare(b.code);
}

function shouldSkipTopMoverCode(
  statement: StatementKind,
  code: string,
  regime: AccountingRegime,
  b02DeductionActive: boolean,
  b02TaxActive: boolean,
  hasNetRevenueLine: boolean,
  hasNetIncomeLine: boolean,
): boolean {
  if (isInternationalRegime(regime)) {
    if (statement === 'b01') return INTL_B01_STRUCTURAL_SKIP.has(code);
    if (statement === 'b02') {
      if (code === 'revenue' && !b02DeductionActive && hasNetRevenueLine) return true;
      if (INTL_B02_SUBTOTAL_SKIP.has(code)) return true;
      if (code === 'profit_before_tax' && !b02TaxActive && hasNetIncomeLine) return true;
      return false;
    }
    return INTL_B03_SUBTOTAL_SKIP.has(code);
  }
  if (statement === 'b01') {
    return regime === 'tt99' ? B01_STRUCTURAL_SKIP_TT99.has(code) : B01_STRUCTURAL_SKIP_TT133.has(code);
  }
  if (statement === 'b02') {
    // Avoid duplicating gross revenue ('01') when deductions ('02') are zero in both periods so '10' (Net Revenue) represents revenue cleanly.
    if (code === '01' && !b02DeductionActive) return true;
    // Skip intermediate subtotals ('30', '40') and duplicate PBT ('50') when CIT ('51'/'52') is zero in both periods.
    if (code === '30' || code === '40') return true;
    if (code === '50' && !b02TaxActive) return true;
    return false;
  }
  return B03_SUBTOTAL_SKIP.has(code);
}

/**
 * Ranks top material movers for a single statement in deterministic order:
 * |deltaVnd| DESC, isNew/abs(deltaPct) DESC, statement order, code ASC.
 */
export function rankTopMovers(
  statement: StatementKind,
  lines: ReadonlyArray<StatementLineAmount>,
  varianceMap: StatementVarianceMap | null,
  regime: AccountingRegime = 'tt133',
  limit: number = STATEMENT_VARIANCE_TOP_MOVERS_LIMIT,
): StatementTopMover[] {
  if (!varianceMap || limit <= 0) return [];

  let b02DeductionActive = false;
  let b02TaxActive = false;
  let hasNetRevenueLine = false;
  let hasNetIncomeLine = false;
  if (statement === 'b02') {
    if (isInternationalRegime(regime)) {
      hasNetRevenueLine = lines.some((l) => l.code === 'net_revenue');
      hasNetIncomeLine = lines.some((l) => l.code === 'net_income');
      const dedLine = lines.find((l) => l.code === 'sales_deductions');
      const dedVar = varianceMap.sales_deductions;
      b02DeductionActive =
        (dedLine !== undefined && !parseDecimal(dedLine.amount).isZero()) ||
        (dedVar !== undefined && !parseDecimal(dedVar.prior).isZero());

      const taxLine = lines.find((l) => l.code === 'income_tax_expense');
      const taxVar = varianceMap.income_tax_expense;
      b02TaxActive =
        (taxLine !== undefined && !parseDecimal(taxLine.amount).isZero()) ||
        (taxVar !== undefined && !parseDecimal(taxVar.prior).isZero());
    } else {
      const line02 = lines.find((l) => l.code === '02');
      const var02 = varianceMap['02'];
      b02DeductionActive =
        (line02 !== undefined && !parseDecimal(line02.amount).isZero()) ||
        (var02 !== undefined && !parseDecimal(var02.prior).isZero());

      const taxCodes = regime === 'tt99' ? ['51', '52'] : ['51'];
      b02TaxActive = taxCodes.some((tc) => {
        const l = lines.find((x) => x.code === tc);
        const v = varianceMap[tc];
        return (l !== undefined && !parseDecimal(l.amount).isZero()) || (v !== undefined && !parseDecimal(v.prior).isZero());
      });
    }
  }

  const movers: StatementTopMover[] = [];
  for (const line of lines) {
    if (
      shouldSkipTopMoverCode(
        statement,
        line.code,
        regime,
        b02DeductionActive,
        b02TaxActive,
        hasNetRevenueLine,
        hasNetIncomeLine,
      )
    ) {
      continue;
    }
    const v = varianceMap[line.code];
    if (!v || !v.material || v.direction === 'flat') continue;
    const priorDec = parseDecimal(v.prior);
    const currentDec = parseDecimal(line.amount);
    movers.push({
      statement,
      code: line.code,
      label: line.label,
      category: statementMoverCategory(statement, line.code, regime),
      total: line.total,
      current: canonical(currentDec),
      prior: v.prior,
      deltaVnd: v.deltaVnd,
      deltaPct: v.deltaPct,
      direction: v.direction,
      isNew: priorDec.isZero() && !currentDec.isZero(),
    });
  }

  return movers.sort(compareTopMovers).slice(0, limit);
}

export interface BuildStatementsVarianceInput {
  regime: AccountingRegime;
  bookCurrency?: string | undefined;
  b01Lines: ReadonlyArray<StatementLineAmount>;
  b01StartOfYearAmounts: Readonly<Record<string, Money>> | null;
  b02Lines: ReadonlyArray<StatementLineAmount>;
  b02LastYearAmounts: Readonly<Record<string, Money>> | null;
  b02PreviousAmounts: Readonly<Record<string, Money>> | null;
  b03Lines?: ReadonlyArray<StatementLineAmount> | undefined;
  b03LastYearAmounts?: Readonly<Record<string, Money>> | null | undefined;
  thresholds?: VarianceThresholds | undefined;
  topMoversLimit?: number | undefined;
}

/**
 * Builds the complete backward-compatible variance metadata attached onto FinancialStatements.
 */
export function buildStatementsVariance(input: BuildStatementsVarianceInput): StatementsVariance {
  const limit = input.topMoversLimit ?? STATEMENT_VARIANCE_TOP_MOVERS_LIMIT;
  const thresholds: VarianceThresholds | undefined =
    input.thresholds || input.bookCurrency
      ? {
          ...input.thresholds,
          ...(input.thresholds?.bookCurrency === undefined && input.bookCurrency
            ? { bookCurrency: input.bookCurrency }
            : {}),
        }
      : undefined;
  const b01StartOfYear = input.b01StartOfYearAmounts
    ? computeStatementVarianceMap(input.b01Lines, input.b01StartOfYearAmounts, thresholds)
    : null;
  const b02LastYear = input.b02LastYearAmounts
    ? computeStatementVarianceMap(input.b02Lines, input.b02LastYearAmounts, thresholds)
    : null;
  const b02Previous = input.b02PreviousAmounts
    ? computeStatementVarianceMap(input.b02Lines, input.b02PreviousAmounts, thresholds)
    : null;
  const b03LastYear =
    input.b03Lines && input.b03LastYearAmounts
      ? computeStatementVarianceMap(input.b03Lines, input.b03LastYearAmounts, thresholds)
      : null;

  const b02Basis: 'previous' | 'lastYear' | null = b02Previous ? 'previous' : b02LastYear ? 'lastYear' : null;
  const b02PrimaryMap = b02Basis === 'previous' ? b02Previous : b02LastYear;

  const b01Movers = rankTopMovers('b01', input.b01Lines, b01StartOfYear, input.regime, limit);
  const b02Movers = rankTopMovers('b02', input.b02Lines, b02PrimaryMap, input.regime, limit);
  const b03Movers = input.b03Lines ? rankTopMovers('b03', input.b03Lines, b03LastYear, input.regime, limit) : [];

  const combined = [...b02Movers, ...b01Movers, ...b03Movers].sort(compareTopMovers).slice(0, limit);

  return {
    b01StartOfYear,
    b02LastYear,
    b02Previous,
    b03LastYear,
    topMovers: {
      b01: b01Movers,
      b02: b02Movers,
      b02Basis,
      b03: b03Movers,
      combined,
    },
  };
}

// ---------------------------------------------------------------------------
// Line-item GL drilldown rule expansion & pure account attribution helpers
// ---------------------------------------------------------------------------

export interface ExpandedAccountRule {
  prefixes: readonly string[];
  exclude?: readonly string[] | undefined;
  skipEntriesTouching?: readonly string[] | undefined;
  take: Take;
  effectiveSign: 1 | -1;
  byParty?: true | undefined;
}

/**
 * Recursively expands a B01/B02 line definition (leaf or formula subtotal) into its leaf AccountRules
 * with effective signs so GL drilldown matches buildB01/buildB02 exactly.
 */
export function expandStatementLineRules(
  defs: readonly ReportLineDef[],
  lineCode: string,
): { def: ReportLineDef; rules: ExpandedAccountRule[] } | null {
  const byCode = new Map(defs.map((d) => [d.code, d]));
  const root = byCode.get(lineCode);
  if (!root) return null;

  const rules: ExpandedAccountRule[] = [];
  const visiting = new Set<string>();

  const walk = (code: string, parentSign: 1 | -1): void => {
    if (visiting.has(code)) throw new Error(`statement line ${code} has a cyclic formula`);
    const def = byCode.get(code);
    if (!def) throw new Error(`statement line ${code} is not defined`);
    visiting.add(code);
    for (const rule of def.rules ?? []) {
      const ruleSign = rule.sign ?? 1;
      const effectiveSign: 1 | -1 = parentSign * ruleSign === -1 ? -1 : 1;
      rules.push({
        prefixes: rule.prefixes,
        exclude: rule.exclude,
        skipEntriesTouching: rule.skipEntriesTouching,
        take: rule.take,
        effectiveSign,
        byParty: rule.byParty,
      });
    }
    for (const [sign, partCode] of def.formula ?? []) {
      const nextSign: 1 | -1 = parentSign * sign === -1 ? -1 : 1;
      walk(partCode, nextSign);
    }
    visiting.delete(code);
  };

  walk(lineCode, 1);
  return { def: root, rules };
}

/** Minimal disjoint account prefixes covering all expanded rules, for sargable SQL prefix scans. */
export function collectDisjointPrefixes(rules: ReadonlyArray<Pick<ExpandedAccountRule, 'prefixes'>>): string[] {
  const unique = new Set<string>();
  for (const r of rules) {
    for (const p of r.prefixes) unique.add(p);
  }
  const sorted = [...unique].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const disjoint: string[] = [];
  for (const p of sorted) {
    if (!disjoint.some((existing) => p.startsWith(existing))) disjoint.push(p);
  }
  return disjoint;
}

export function ruleMatchesAccount(
  rule: Pick<ExpandedAccountRule, 'prefixes' | 'exclude'>,
  accountCode: string,
): boolean {
  return (
    rule.prefixes.some((p) => accountCode.startsWith(p)) &&
    !(rule.exclude ?? []).some((p) => accountCode.startsWith(p))
  );
}

export interface RawAccountBalanceRow {
  accountCode: string;
  partyId: string | null;
  reversal: boolean;
  debit: Money;
  credit: Money;
}

interface AggBucket {
  accountCode: string;
  partyId: string | null;
  debit: DecimalValue;
  credit: DecimalValue;
}

function aggregateBalanceRows(rows: ReadonlyArray<RawAccountBalanceRow>, byParty: boolean): AggBucket[] {
  const map = new Map<string, AggBucket>();
  for (const row of rows) {
    const partyId = byParty ? row.partyId : null;
    const key = JSON.stringify([row.accountCode, partyId]);
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { accountCode: row.accountCode, partyId, debit: money(0), credit: money(0) };
      map.set(key, bucket);
    }
    const debit = parseDecimal(row.debit);
    const credit = parseDecimal(row.credit);
    if (row.reversal) {
      bucket.debit = bucket.debit.minus(credit);
      bucket.credit = bucket.credit.minus(debit);
    } else {
      bucket.debit = bucket.debit.plus(debit);
      bucket.credit = bucket.credit.plus(credit);
    }
  }
  return [...map.values()];
}

/**
 * Evaluates expanded B01 or B02 rules on raw balance rows and returns exact per-account contributions
 * matching buildB01 / buildB02 to the dong.
 */
export function evaluateRulesByAccount(
  statement: 'b01' | 'b02',
  rules: readonly ExpandedAccountRule[],
  rows: ReadonlyArray<RawAccountBalanceRow>,
  skippedRowsByKey?: ReadonlyMap<string, ReadonlyArray<RawAccountBalanceRow>>,
): Map<string, DecimalValue> {
  const perAccount = aggregateBalanceRows(rows, false);
  const perParty = statement === 'b01' ? aggregateBalanceRows(rows, true) : [];
  const totals = new Map<string, DecimalValue>();

  const add = (accountCode: string, delta: DecimalValue) => {
    if (delta.isZero()) return;
    totals.set(accountCode, (totals.get(accountCode) ?? money(0)).plus(delta));
  };

  for (const rule of rules) {
    let sourceBuckets: AggBucket[];
    if (statement === 'b01') {
      sourceBuckets = rule.byParty ? perParty : perAccount;
    } else if (rule.skipEntriesTouching && skippedRowsByKey) {
      const skipKey = JSON.stringify(rule.skipEntriesTouching);
      const filtered = skippedRowsByKey.get(skipKey);
      if (filtered === undefined) {
        throw new Error(`missing skippedRowsByKey entry for skipEntriesTouching=${skipKey}`);
      }
      sourceBuckets = aggregateBalanceRows(filtered, false);
    } else {
      sourceBuckets = perAccount;
    }

    for (const b of sourceBuckets) {
      if (!ruleMatchesAccount(rule, b.accountCode)) continue;
      let val = money(0);
      if (statement === 'b01') {
        const net = b.debit.minus(b.credit);
        if (rule.take === 'netDebit') val = net;
        else if (rule.take === 'netCredit') val = net.negated();
        else if (rule.take === 'debit' && net.greaterThan(ZERO)) val = net;
        else if (rule.take === 'credit' && net.lessThan(ZERO)) val = net.negated();
      } else {
        if (rule.take === 'debitTurnover') val = b.debit;
        else if (rule.take === 'creditTurnover') val = b.credit;
        else if (rule.take === 'netDebit') val = b.debit.minus(b.credit);
        else if (rule.take === 'netCredit') val = b.credit.minus(b.debit);
      }
      add(b.accountCode, val.times(rule.effectiveSign));
    }
  }

  return totals;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * Formats a human-readable voucher label for GL drilldown, guaranteeing no raw UUID is ever exposed.
 */
export function formatDrilldownVoucherLabel(row: {
  invoiceSeries: string | null;
  invoiceNumber: string | null;
  voucherType: VoucherType | null;
  voucherNumber: number | null;
  sourceType: string;
}): string {
  if (row.invoiceNumber) {
    const candidate = row.invoiceSeries ? `${row.invoiceSeries}-${row.invoiceNumber}` : row.invoiceNumber;
    if (!UUID_PATTERN.test(candidate)) return candidate;
  }
  if (row.voucherType && row.voucherNumber !== null) {
    return voucherCode(row.voucherType, row.voucherNumber);
  }
  switch (row.sourceType) {
    case 'finance.purchase_document':
      return 'Hóa đơn';
    case 'finance.cash_voucher':
      return 'Phiếu thu/chi';
    case 'finance.journal_voucher':
      return 'Bút toán tổng hợp';
    case 'finance.opening_balance':
      return 'Số dư đầu kỳ';
    case 'finance.depreciation':
      return 'Khấu hao TSCĐ';
    case 'finance.year_closing':
      return 'Kết chuyển cuối kỳ';
    default:
      if (row.sourceType.startsWith('hr.payroll')) return 'Bảng lương';
      if (row.sourceType.startsWith('finance.stock')) return 'Chứng từ kho';
      if (row.sourceType.startsWith('finance.bank')) return 'Giao dịch ngân hàng';
      return 'Chứng từ kế toán';
  }
}

export function drilldownSourceKind(sourceType: string): DrilldownVoucherSourceKind {
  if (sourceType === 'finance.purchase_document') return 'invoice';
  if (sourceType === 'finance.cash_voucher' || sourceType.startsWith('finance.bank')) return 'cash_bank';
  if (sourceType.startsWith('hr.payroll')) return 'payroll';
  if (sourceType === 'finance.journal_voucher') return 'manual';
  if (sourceType === 'finance.opening_balance') return 'opening';
  return 'other';
}

export function sanitizeDrilldownDescription(description: string | null | undefined, fallbackLabel: string): string {
  const trimmed = (description ?? '').trim();
  if (!trimmed || (trimmed.length === 36 && UUID_PATTERN.test(trimmed))) return fallbackLabel;
  return trimmed;
}

export {
  detectMissingRecurringSupplierBills,
  type MissingRecurringBillSeverity,
  type MissingRecurringSupplierBill,
  type MissingRecurringSupplierBillsResult,
  type SupplierBillPeriodSnapshot,
  type SupplierBillSummary,
} from './expense-variance.ts';
