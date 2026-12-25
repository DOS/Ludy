// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Cash Basis P&L and Accrual-to-Cash Bridge (#12903).
// Classifies posted operating cash flows touching 111*/112* (VN TT133/TT99) or 1000/1010/1020 (US/UK GAAP, IFRS SME)
// while excluding internal cash transfers, capex/investing, financing, and FX revaluations, and handling reversals
// symmetrically so cancellations offset their original entries to the exact minor unit via decimal.js.
import { Decimal, money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import {
  isInternationalRegime,
  type AccountingRegime,
  type AccrualToCashBridge,
  type CashBasisPnlLine,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { accountFor, type AccountRole } from './account-map.ts';
import type { IntlCashFlowEntry } from './intl-reports.ts';
import { canonical, minorUnits, parseDecimal } from './money.ts';

export type CashPnlBucket =
  | 'cash_revenue'
  | 'cash_cogs_suppliers'
  | 'cash_opex'
  | 'cash_tax_interest'
  | 'excluded';

export interface CashBasisPnlSummary {
  cashRevenue: Money;
  cashCogsSuppliers: Money;
  cashOpex: Money;
  cashTaxInterest: Money;
  cashNetOperatingProfit: Money;
  lines: CashBasisPnlLine[];
}

export interface AccrualToCashBridgeInput {
  regime: AccountingRegime;
  accrualNetProfit: Money;
  cashNetOperatingProfit: Money;
  arOpening: Money;
  arClosing: Money;
  apOpening: Money;
  apClosing: Money;
  depreciationPeriod: Money;
}

const VN_LONG_TERM_ASSET_PREFIXES = ['211', '213', '217', '241'] as const;
const VN_INVESTING_PREFIXES = ['128', '221', '222', '228'] as const;
const VN_COGS_SUPPLIER_PREFIXES = [
  '331', '151', '152', '153', '154', '155', '156', '157', '611', '631', '632', '133',
] as const;
const VN_OPEX_PREFIXES = ['641', '642', '334', '242', '141', '811'] as const;

const hasPrefixInSet = (accounts: ReadonlySet<string>, target: string): boolean => {
  for (const code of accounts) {
    if (code.startsWith(target)) return true;
  }
  return false;
};

const matchesAnyPrefix = (code: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => code.startsWith(prefix));

function roleCodes(regime: InternationalAccountingRegime, roles: readonly AccountRole[]): string[] {
  return roles.map((role) => accountFor(regime, role));
}

function createClassifier(regime: AccountingRegime) {
  if (!isInternationalRegime(regime)) {
    const isCashAccount = (code: string): boolean =>
      code.startsWith('111') || code.startsWith('112') || (regime === 'tt99' && code.startsWith('113'));

    const classify = (accountCode: string, isInflow: boolean, entryAccounts: ReadonlySet<string>): CashPnlBucket => {
      if (accountCode.startsWith('413')) return 'excluded';
      const hasLongTermAsset = VN_LONG_TERM_ASSET_PREFIXES.some((p) => hasPrefixInSet(entryAccounts, p));
      const hasSales = hasPrefixInSet(entryAccounts, '511') || hasPrefixInSet(entryAccounts, '131');

      // Exclude investing (capex, asset disposals, financial investments) and financing (equity, loans, dividends).
      if (isInflow) {
        if (accountCode.startsWith('411') || accountCode.startsWith('341')) return 'excluded';
        if (matchesAnyPrefix(accountCode, VN_LONG_TERM_ASSET_PREFIXES)) return 'excluded';
        if ((accountCode.startsWith('711') || accountCode.startsWith('3331')) && hasLongTermAsset) return 'excluded';
        if (matchesAnyPrefix(accountCode, VN_INVESTING_PREFIXES)) return 'excluded';
      } else {
        if (accountCode.startsWith('411') || accountCode.startsWith('419') || accountCode.startsWith('341') || accountCode.startsWith('421')) {
          return 'excluded';
        }
        if (matchesAnyPrefix(accountCode, VN_LONG_TERM_ASSET_PREFIXES)) return 'excluded';
        if (accountCode.startsWith('133') && hasLongTermAsset) return 'excluded';
        if (matchesAnyPrefix(accountCode, VN_INVESTING_PREFIXES)) return 'excluded';
      }

      // Operating classifications
      if (accountCode.startsWith('131') || accountCode.startsWith('511') || accountCode.startsWith('521') || accountCode.startsWith('3387')) {
        return 'cash_revenue';
      }
      if (accountCode.startsWith('3331') && hasSales) return 'cash_revenue';
      if (accountCode.startsWith('515')) {
        if (hasSales) return 'cash_revenue';
        return isInflow ? 'excluded' : 'cash_opex';
      }
      if (matchesAnyPrefix(accountCode, VN_COGS_SUPPLIER_PREFIXES)) return 'cash_cogs_suppliers';
      if (accountCode.startsWith('6351')) return 'cash_tax_interest';
      if (accountCode.startsWith('635') && hasPrefixInSet(entryAccounts, '331')) return 'cash_cogs_suppliers';
      if (accountCode.startsWith('3334') || accountCode.startsWith('821') || accountCode.startsWith('333')) {
        return 'cash_tax_interest';
      }
      if (matchesAnyPrefix(accountCode, VN_OPEX_PREFIXES)) return 'cash_opex';
      if (accountCode.startsWith('338')) return 'cash_opex';
      return isInflow ? 'cash_revenue' : 'cash_opex';
    };

    return {
      isCashAccount,
      isCogsAccount: (code: string) => code.startsWith('632'),
      isInventoryAccount: (code: string) => matchesAnyPrefix(code, ['151', '152', '153', '154', '155', '156', '157']),
      classify,
    };
  }

  const cashPrefixes = roleCodes(regime, ['cash_on_hand', 'bank_account', 'cash_in_transit']);
  const ppePrefixes = roleCodes(regime, ['fixed_assets', 'intangible_assets', 'construction_in_progress']);
  const investmentPrefixes = roleCodes(regime, ['short_term_investments']);
  const borrowingPrefixes = roleCodes(regime, ['short_term_loans', 'long_term_loans']);
  const revenuePrefixes = roleCodes(regime, ['accounts_receivable', 'operating_revenue', 'sales_deductions', 'unearned_revenue']);
  const inventoryPrefixes = roleCodes(regime, [
    'inventory_merchandise',
    'inventory_raw_materials',
    'inventory_wip',
    'inventory_finished_goods',
  ]);
  const cogsCode = accountFor(regime, 'cost_of_goods_sold');
  const cogsSupplierPrefixes = roleCodes(regime, [
    'accounts_payable',
    'inventory_merchandise',
    'inventory_raw_materials',
    'inventory_wip',
    'inventory_finished_goods',
    'cost_of_goods_sold',
  ]);
  const opexPrefixes = roleCodes(regime, [
    'selling_expense',
    'admin_expense',
    'operating_expense',
    'payroll_payable',
    'social_insurance_payable',
    'employee_advances',
    'accrued_expenses',
    'prepaid_expenses',
    'other_expense',
  ]);
  const taxInterestPrefixes = roleCodes(regime, [
    'finance_expense',
    'income_tax_payable',
    'income_tax_expense',
    'withholding_tax_payable',
  ]);
  const vatInputCode = accountFor(regime, 'vat_input');
  const vatOutputCode = accountFor(regime, 'vat_output');
  const otherIncomeCode = accountFor(regime, 'other_income');
  const financeIncomeCode = accountFor(regime, 'finance_income');
  const fxReserveCode = accountFor(regime, 'fx_translation_reserve');
  const fxGainCode = accountFor(regime, 'fx_gain');
  const fxLossCode = accountFor(regime, 'fx_loss');
  const ownerEquityCode = accountFor(regime, 'owner_equity');
  const retainedEarningsCode = accountFor(regime, 'retained_earnings');
  const currentYearEarningsCode = accountFor(regime, 'current_year_earnings');

  const isCashAccount = (code: string): boolean => matchesAnyPrefix(code, cashPrefixes);

  const classify = (accountCode: string, isInflow: boolean, entryAccounts: ReadonlySet<string>): CashPnlBucket => {
    if (accountCode.startsWith(fxReserveCode)) return 'excluded';
    const allNonCashAreFx =
      entryAccounts.size > 0 &&
      [...entryAccounts].every(
        (c) => c.startsWith(fxReserveCode) || c.startsWith(fxGainCode) || c.startsWith(fxLossCode),
      );
    if (allNonCashAreFx && (accountCode.startsWith(fxGainCode) || accountCode.startsWith(fxLossCode))) {
      return 'excluded';
    }

    const hasPpe = ppePrefixes.some((p) => hasPrefixInSet(entryAccounts, p));
    const hasSales = revenuePrefixes.some((p) => hasPrefixInSet(entryAccounts, p));
    const hasSupplier = cogsSupplierPrefixes.some((p) => hasPrefixInSet(entryAccounts, p));

    // Exclude investing and financing cash flows.
    if (isInflow) {
      if (
        accountCode.startsWith(ownerEquityCode) ||
        (accountCode.startsWith('3') &&
          !accountCode.startsWith(retainedEarningsCode) &&
          !accountCode.startsWith(currentYearEarningsCode))
      ) {
        return 'excluded';
      }
      if (matchesAnyPrefix(accountCode, borrowingPrefixes)) return 'excluded';
      if (matchesAnyPrefix(accountCode, ppePrefixes)) return 'excluded';
      if ((accountCode.startsWith(otherIncomeCode) || accountCode.startsWith(vatOutputCode)) && hasPpe) {
        return 'excluded';
      }
      if (matchesAnyPrefix(accountCode, investmentPrefixes)) return 'excluded';
    } else {
      if (
        accountCode.startsWith(retainedEarningsCode) ||
        accountCode.startsWith(currentYearEarningsCode) ||
        accountCode.startsWith('3')
      ) {
        return 'excluded';
      }
      if (matchesAnyPrefix(accountCode, borrowingPrefixes)) return 'excluded';
      if (matchesAnyPrefix(accountCode, ppePrefixes)) return 'excluded';
      if (accountCode.startsWith(vatInputCode) && hasPpe) return 'excluded';
      if (matchesAnyPrefix(accountCode, investmentPrefixes)) return 'excluded';
    }

    if (matchesAnyPrefix(accountCode, revenuePrefixes)) return 'cash_revenue';
    if (accountCode.startsWith(vatOutputCode) && hasSales) return 'cash_revenue';
    if (matchesAnyPrefix(accountCode, cogsSupplierPrefixes)) return 'cash_cogs_suppliers';
    if (accountCode.startsWith(vatInputCode) && (!isInflow || hasSupplier)) return 'cash_cogs_suppliers';
    if (matchesAnyPrefix(accountCode, taxInterestPrefixes)) return 'cash_tax_interest';
    if (accountCode.startsWith(financeIncomeCode)) {
      if (!isInflow) return 'cash_opex';
      return regime === 'us_gaap' ? 'cash_revenue' : 'excluded';
    }
    if (matchesAnyPrefix(accountCode, opexPrefixes)) return 'cash_opex';
    return isInflow ? 'cash_revenue' : 'cash_opex';
  };

  return {
    isCashAccount,
    isCogsAccount: (code: string) => code.startsWith(cogsCode),
    isInventoryAccount: (code: string) => matchesAnyPrefix(code, inventoryPrefixes),
    classify,
  };
}

function allocateWeights(
  weights: ReadonlyMap<CashPnlBucket, DecimalValue>,
  signedAmount: DecimalValue,
  fallback: CashPnlBucket,
  precomputedTotal: DecimalValue,
  scale: number,
): Map<CashPnlBucket, DecimalValue> {
  const result = new Map<CashPnlBucket, DecimalValue>();
  if (signedAmount.isZero()) return result;
  if (weights.size === 0 || precomputedTotal.isZero()) {
    result.set(fallback, signedAmount);
    return result;
  }
  if (weights.size === 1) {
    const only = weights.keys().next().value as CashPnlBucket;
    result.set(only, signedAmount);
    return result;
  }
  if (precomputedTotal.equals(signedAmount.abs())) {
    const sign = signedAmount.greaterThan(0) ? 1 : -1;
    for (const [bucket, weight] of weights) {
      result.set(bucket, weight.times(sign));
    }
    return result;
  }
  const entries = [...weights.entries()].sort((a, b) => b[1].comparedTo(a[1]));
  let allocated = money(0);
  for (let i = 0; i < entries.length; i++) {
    const pair = entries[i];
    if (!pair) continue;
    const [bucket, weight] = pair;
    if (i === entries.length - 1) {
      result.set(bucket, signedAmount.minus(allocated));
    } else {
      const share = signedAmount.times(weight).dividedBy(precomputedTotal).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      allocated = allocated.plus(share);
      result.set(bucket, share);
    }
  }
  return result;
}

/**
 * Computes Cash Basis P&L from posted cash entries touching 111* / 112* (or Global cash equivalents).
 * - Revenue is positive for net operating inflows; customer refunds reduce Cash Revenue.
 * - COGS/Suppliers, OpEx, and Tax/Interest are positive expense magnitudes; supplier refunds reduce them.
 * - `cashNetOperatingProfit = cashRevenue - cashCogsSuppliers - cashOpex - cashTaxInterest`.
 */
export function buildCashBasisPnl(
  entries: ReadonlyArray<IntlCashFlowEntry>,
  regime: AccountingRegime = 'tt133',
  bookCurrency = 'VND',
): CashBasisPnlSummary {
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  const { isCashAccount, isCogsAccount, isInventoryAccount, classify } = createClassifier(regime);

  // Store signed operating cash contributions per bucket (inflows positive, outflows negative).
  const signedBuckets = new Map<CashPnlBucket, DecimalValue>();
  const addSigned = (bucket: CashPnlBucket, delta: DecimalValue): void => {
    if (bucket === 'excluded' || delta.isZero()) return;
    signedBuckets.set(bucket, (signedBuckets.get(bucket) ?? money(0)).plus(delta));
  };

  for (const entry of entries) {
    if (entry.fxRevaluation) continue;

    let origCashInflow = money(0);
    let origCashOutflow = money(0);
    const nonCash: Array<{ accountCode: string; origDebit: DecimalValue; origCredit: DecimalValue }> = [];
    const entryAccounts = new Set<string>();

    for (const line of entry.lines) {
      const code = line.accountCode.trim();
      const debit = parseDecimal(line.debit);
      const credit = parseDecimal(line.credit);
      const origDebit = entry.reversal ? credit : debit;
      const origCredit = entry.reversal ? debit : credit;
      if (isCashAccount(code)) {
        origCashInflow = origCashInflow.plus(origDebit);
        origCashOutflow = origCashOutflow.plus(origCredit);
      } else {
        entryAccounts.add(code);
        nonCash.push({ accountCode: code, origDebit, origCredit });
      }
    }

    // Internal cash-to-cash transfers (e.g. 111 <-> 112 or 1000 <-> 1010) have no non-cash lines.
    if (entryAccounts.size === 0) continue;

    // Net non-cash COGS/inventory pairs inside combined cash-sale+COGS vouchers so inventory release does not distort weights.
    const nonCashNets = nonCash.map((line) => ({
      accountCode: line.accountCode,
      netCredit: line.origCredit.minus(line.origDebit),
    }));
    let cogsDebit = money(0);
    let invCredit = money(0);
    let cogsCredit = money(0);
    let invDebit = money(0);
    for (const item of nonCashNets) {
      if (isCogsAccount(item.accountCode)) {
        if (item.netCredit.lessThan(0)) cogsDebit = cogsDebit.plus(item.netCredit.negated());
        else if (item.netCredit.greaterThan(0)) cogsCredit = cogsCredit.plus(item.netCredit);
      } else if (isInventoryAccount(item.accountCode)) {
        if (item.netCredit.greaterThan(0)) invCredit = invCredit.plus(item.netCredit);
        else if (item.netCredit.lessThan(0)) invDebit = invDebit.plus(item.netCredit.negated());
      }
    }
    const saleOffset = Decimal.min(cogsDebit, invCredit);
    if (saleOffset.greaterThan(0)) {
      let remCogs = saleOffset;
      let remInv = saleOffset;
      for (const item of nonCashNets) {
        if (remCogs.greaterThan(0) && isCogsAccount(item.accountCode) && item.netCredit.lessThan(0)) {
          const take = Decimal.min(remCogs, item.netCredit.negated());
          item.netCredit = item.netCredit.plus(take);
          remCogs = remCogs.minus(take);
        } else if (remInv.greaterThan(0) && isInventoryAccount(item.accountCode) && item.netCredit.greaterThan(0)) {
          const take = Decimal.min(remInv, item.netCredit);
          item.netCredit = item.netCredit.minus(take);
          remInv = remInv.minus(take);
        }
      }
    }
    const returnOffset = Decimal.min(cogsCredit, invDebit);
    if (returnOffset.greaterThan(0)) {
      let remCogs = returnOffset;
      let remInv = returnOffset;
      for (const item of nonCashNets) {
        if (remCogs.greaterThan(0) && isCogsAccount(item.accountCode) && item.netCredit.greaterThan(0)) {
          const take = Decimal.min(remCogs, item.netCredit);
          item.netCredit = item.netCredit.minus(take);
          remCogs = remCogs.minus(take);
        } else if (remInv.greaterThan(0) && isInventoryAccount(item.accountCode) && item.netCredit.lessThan(0)) {
          const take = Decimal.min(remInv, item.netCredit.negated());
          item.netCredit = item.netCredit.plus(take);
          remInv = remInv.minus(take);
        }
      }
    }

    const activeAccounts = new Set<string>();
    for (const item of nonCashNets) {
      if (!item.netCredit.isZero()) activeAccounts.add(item.accountCode);
    }
    const accountsForClassification = activeAccounts.size > 0 ? activeAccounts : entryAccounts;

    const creditWeights = new Map<CashPnlBucket, DecimalValue>();
    const debitWeights = new Map<CashPnlBucket, DecimalValue>();
    let totalNonCashCredit = money(0);
    let totalNonCashDebit = money(0);

    for (const item of nonCashNets) {
      if (item.netCredit.greaterThan(0)) {
        const bucket = classify(item.accountCode, true, accountsForClassification);
        creditWeights.set(bucket, (creditWeights.get(bucket) ?? money(0)).plus(item.netCredit));
        totalNonCashCredit = totalNonCashCredit.plus(item.netCredit);
      } else if (item.netCredit.lessThan(0)) {
        const netDebit = item.netCredit.negated();
        const bucket = classify(item.accountCode, false, accountsForClassification);
        debitWeights.set(bucket, (debitWeights.get(bucket) ?? money(0)).plus(netDebit));
        totalNonCashDebit = totalNonCashDebit.plus(netDebit);
      }
    }

    const inflowAmount = Decimal.min(origCashInflow, totalNonCashCredit);
    const outflowAmount = Decimal.min(origCashOutflow, totalNonCashDebit);
    const revSign = entry.reversal ? -1 : 1;

    for (const [bucket, amount] of allocateWeights(
      creditWeights,
      inflowAmount.times(revSign),
      'cash_revenue',
      totalNonCashCredit,
      scale,
    )) {
      addSigned(bucket, amount);
    }
    for (const [bucket, amount] of allocateWeights(
      debitWeights,
      outflowAmount.times(-revSign),
      'cash_opex',
      totalNonCashDebit,
      scale,
    )) {
      addSigned(bucket, amount);
    }
  }

  const cashRevenue = signedBuckets.get('cash_revenue') ?? money(0);
  // Outflow buckets are negative in signedBuckets; negate to express as positive P&L expense lines.
  const cashCogsSuppliers = (signedBuckets.get('cash_cogs_suppliers') ?? money(0)).negated();
  const cashOpex = (signedBuckets.get('cash_opex') ?? money(0)).negated();
  const cashTaxInterest = (signedBuckets.get('cash_tax_interest') ?? money(0)).negated();
  const cashNetOperatingProfit = cashRevenue.minus(cashCogsSuppliers).minus(cashOpex).minus(cashTaxInterest);

  const lines: CashBasisPnlLine[] = [
    {
      code: 'cash_revenue',
      labelEn: 'Cash revenue (collected from customers)',
      labelVi: 'Doanh thu thực thu (tiền thu từ khách hàng)',
      amount: canonical(cashRevenue),
      total: false,
    },
    {
      code: 'cash_cogs_suppliers',
      labelEn: 'Cash COGS & supplier payments',
      labelVi: 'Giá vốn & thanh toán nhà cung cấp thực chi',
      amount: canonical(cashCogsSuppliers),
      total: false,
    },
    {
      code: 'cash_opex',
      labelEn: 'Cash operating expenses (payroll, rent, SG&A)',
      labelVi: 'Chi phí hoạt động thực chi (lương, vận hành, quản lý)',
      amount: canonical(cashOpex),
      total: false,
    },
    {
      code: 'cash_tax_interest',
      labelEn: 'Cash tax & interest paid',
      labelVi: 'Thuế và lãi vay thực nộp',
      amount: canonical(cashTaxInterest),
      total: false,
    },
    {
      code: 'cash_net_operating_profit',
      labelEn: 'Cash net operating profit',
      labelVi: 'Lợi nhuận thuần từ hoạt động kinh doanh (Thực thu - Thực chi)',
      amount: canonical(cashNetOperatingProfit),
      total: true,
    },
  ];

  return {
    cashRevenue: canonical(cashRevenue),
    cashCogsSuppliers: canonical(cashCogsSuppliers),
    cashOpex: canonical(cashOpex),
    cashTaxInterest: canonical(cashTaxInterest),
    cashNetOperatingProfit: canonical(cashNetOperatingProfit),
    lines,
  };
}

/**
 * Builds the deterministic Accrual-to-Cash Bridge reconciling accrual profit before tax to cash net operating profit:
 *   accrualNetProfit + deltaAr + deltaAp + nonCashDepreciation + otherOperatingAdjustments === cashNetOperatingProfit
 *
 * Sign conventions:
 * - deltaAr = arOpening - arClosing (increase in AR is negative: earned revenue not yet collected in cash)
 * - deltaAp = apClosing - apOpening (increase in AP is positive: accrued expense not yet paid in cash)
 * - nonCashDepreciation = period accumulated depreciation credit movement (positive add-back)
 */
export function buildAccrualToCashBridge(input: AccrualToCashBridgeInput): AccrualToCashBridge {
  const isIntl = isInternationalRegime(input.regime);
  const accrual = parseDecimal(input.accrualNetProfit);
  const cashProfit = parseDecimal(input.cashNetOperatingProfit);
  const deltaAr = parseDecimal(input.arOpening).minus(parseDecimal(input.arClosing));
  const deltaAp = parseDecimal(input.apClosing).minus(parseDecimal(input.apOpening));
  const nonCashDepreciation = parseDecimal(input.depreciationPeriod);
  const otherOperatingAdjustments = cashProfit.minus(
    accrual.plus(deltaAr).plus(deltaAp).plus(nonCashDepreciation),
  );

  return {
    accrualNetProfit: canonical(accrual),
    deltaAr: canonical(deltaAr),
    deltaAp: canonical(deltaAp),
    nonCashDepreciation: canonical(nonCashDepreciation),
    otherOperatingAdjustments: canonical(otherOperatingAdjustments),
    cashNetOperatingProfit: canonical(cashProfit),
    arAccountCode: isIntl ? accountFor(input.regime, 'accounts_receivable') : '131',
    apAccountCode: isIntl ? accountFor(input.regime, 'accounts_payable') : '331',
    depreciationAccountCode: isIntl ? accountFor(input.regime, 'accumulated_depreciation') : '214',
  };
}
