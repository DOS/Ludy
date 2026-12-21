// SPDX-License-Identifier: AGPL-3.0-only
// DRAFT: TT133 (Circular 133/2016/TT-BTC) Cash flow statement B03-DNN (Bao cao luu chuyen tien te), Direct method
// (PL_LCTTTT), computed from posted journal entries touching cash and bank accounts (111, 112).
// Line codes, labels, and formulas match HTKK form 683 XML v2.3.2 (133_B01A_DNN_BCTC_232.xsd).
// Pending partner accountant confirmation (#61) on line mapping and method selection (issue #967).
import { Decimal, money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import { canonical, parseDecimal } from './money.ts';
import type { ReportLine, ReportLineDef } from './tt133-reports.ts';

export const B03_DIRECT_CODES = [
  '01', '02', '03', '04', '05', '06', '07', '20',
  '21', '22', '23', '24', '25', '30',
  '31', '32', '33', '34', '35', '40',
  '50', '60', '61', '70',
] as const;

export type B03DirectCode = (typeof B03_DIRECT_CODES)[number];

// Outflows are stored as negative amounts so that every section subtotal and total is pure addition, matching TT133
// B03-DNN and HTKK PL_LCTTTT.
export const B03_DIRECT_LINES: readonly ReportLineDef[] = [
  { code: '01', label: '1. Tiền thu từ bán hàng, cung cấp dịch vụ và doanh thu khác' },
  { code: '02', label: '2. Tiền chi trả cho người cung cấp hàng hóa và dịch vụ' },
  { code: '03', label: '3. Tiền chi trả cho người lao động' },
  { code: '04', label: '4. Tiền lãi vay đã trả' },
  { code: '05', label: '5. Thuế thu nhập doanh nghiệp đã nộp' },
  { code: '06', label: '6. Tiền thu khác từ hoạt động kinh doanh' },
  { code: '07', label: '7. Tiền chi khác cho hoạt động kinh doanh' },
  {
    code: '20',
    label: 'Lưu chuyển tiền thuần từ hoạt động kinh doanh',
    formula: [[1, '01'], [1, '02'], [1, '03'], [1, '04'], [1, '05'], [1, '06'], [1, '07']],
  },
  { code: '21', label: '1. Tiền chi để mua sắm, xây dựng TSCĐ, BĐSĐT và các tài sản dài hạn khác' },
  { code: '22', label: '2. Tiền thu từ thanh lý, nhượng bán TSCĐ, BĐSĐT và các tài sản dài hạn khác' },
  { code: '23', label: '3. Tiền chi cho vay, đầu tư góp vốn vào đơn vị khác' },
  { code: '24', label: '4. Tiền thu hồi cho vay, đầu tư góp vốn vào đơn vị khác' },
  { code: '25', label: '5. Tiền thu lãi cho vay, cổ tức và lợi nhuận được chia' },
  {
    code: '30',
    label: 'Lưu chuyển tiền thuần từ hoạt động đầu tư',
    formula: [[1, '21'], [1, '22'], [1, '23'], [1, '24'], [1, '25']],
  },
  { code: '31', label: '1. Tiền thu từ phát hành cổ phiếu, nhận vốn góp của chủ sở hữu' },
  { code: '32', label: '2. Tiền trả lại vốn góp cho các chủ sở hữu, mua lại cổ phiếu của doanh nghiệp đã phát hành' },
  { code: '33', label: '3. Tiền thu từ đi vay' },
  { code: '34', label: '4. Tiền trả nợ gốc vay và nợ thuê tài chính' },
  { code: '35', label: '5. Cổ tức, lợi nhuận đã trả cho chủ sở hữu' },
  {
    code: '40',
    label: 'Lưu chuyển tiền thuần từ hoạt động tài chính',
    formula: [[1, '31'], [1, '32'], [1, '33'], [1, '34'], [1, '35']],
  },
  {
    code: '50',
    label: 'Lưu chuyển tiền thuần trong kỳ',
    formula: [[1, '20'], [1, '30'], [1, '40']],
  },
  { code: '60', label: 'Tiền và tương đương tiền đầu kỳ' },
  { code: '61', label: 'Ảnh hưởng của thay đổi tỷ giá hối đoái quy đổi ngoại tệ' },
  {
    code: '70',
    label: 'Tiền và tương đương tiền cuối kỳ',
    formula: [[1, '50'], [1, '60'], [1, '61']],
  },
];

export const B03_DIRECT_TOTAL_CODES = new Set(['20', '30', '40', '50', '70']);

export interface CashFlowEntryLine {
  accountCode: string;
  debit: Money;
  credit: Money;
}

export interface CashFlowEntry {
  entryId: string;
  reversal: boolean;
  lines: ReadonlyArray<CashFlowEntryLine>;
}

export interface B03DirectStatementLine extends ReportLine {
  total: boolean;
}

export interface B03DirectReport {
  method: 'direct';
  lines: B03DirectStatementLine[];
  closingCash: Money;
}

const isCashAccount = (code: string): boolean => code.startsWith('111') || code.startsWith('112');
const hasPrefix = (prefixes: ReadonlySet<string>, target: string): boolean => {
  for (const p of prefixes) {
    if (p.startsWith(target)) return true;
  }
  return false;
};

const SUPPLIER_PREFIXES = ['331', '151', '152', '153', '154', '155', '156', '157', '611', '631', '632', '642', '242', '133'] as const;
const LONG_TERM_ASSET_PREFIXES = ['211', '217', '241'] as const;
const INVESTING_PREFIXES = ['128', '228'] as const;

function classifyCashFlowCode(accountCode: string, isInflow: boolean, entryAccounts: ReadonlySet<string>): B03DirectCode {
  if (accountCode.startsWith('413')) return '61';
  const hasLongTermAsset = LONG_TERM_ASSET_PREFIXES.some((p) => hasPrefix(entryAccounts, p));
  const hasSales = hasPrefix(entryAccounts, '511') || hasPrefix(entryAccounts, '131');

  // Investing and financing rules come before symmetric operating rules so VAT on fixed-asset purchases
  // (133 + 211/217/241) and disposal proceeds/VAT (711/3331 + 211/217/241) stay in investing cash flows.
  if (isInflow) {
    if (accountCode.startsWith('411')) return '31';
    if (accountCode.startsWith('341')) return '33';
    if (LONG_TERM_ASSET_PREFIXES.some((p) => accountCode.startsWith(p))) return '22';
    if ((accountCode.startsWith('711') || accountCode.startsWith('3331')) && hasLongTermAsset) return '22';
    if (INVESTING_PREFIXES.some((p) => accountCode.startsWith(p))) return '24';
  } else {
    if (accountCode.startsWith('411') || accountCode.startsWith('419')) return '32';
    if (accountCode.startsWith('341')) return '34';
    if (accountCode.startsWith('421')) return '35';
    if (LONG_TERM_ASSET_PREFIXES.some((p) => accountCode.startsWith(p))) return '21';
    if (accountCode.startsWith('133') && hasLongTermAsset) return '21';
    if (INVESTING_PREFIXES.some((p) => accountCode.startsWith(p))) return '23';
  }

  // Symmetric operating classifications under TT133 so customer and supplier refunds offset their original lines.
  if (accountCode.startsWith('131') || accountCode.startsWith('511') || accountCode.startsWith('3387')) return '01';
  if (accountCode.startsWith('3331') && hasSales) return '01';
  if (accountCode.startsWith('515')) return hasSales ? '01' : isInflow ? '25' : '07';
  if (SUPPLIER_PREFIXES.some((p) => accountCode.startsWith(p))) return '02';
  if (accountCode.startsWith('334')) return '03';
  if (accountCode.startsWith('6351')) return '04';
  // Realized FX loss (635, excluding interest 6351) on a 331 vendor settlement is part of cash paid to suppliers.
  if (accountCode.startsWith('635') && hasPrefix(entryAccounts, '331')) return '02';
  if (accountCode.startsWith('3334') || accountCode.startsWith('821')) return '05';
  return isInflow ? '06' : '07';
}

function addToBucket(buckets: Map<B03DirectCode, DecimalValue>, code: B03DirectCode, delta: DecimalValue): void {
  buckets.set(code, (buckets.get(code) ?? money(0)).plus(delta));
}

function allocateSide(
  buckets: Map<B03DirectCode, DecimalValue>,
  weights: ReadonlyMap<B03DirectCode, DecimalValue>,
  totalWeight: DecimalValue,
  signedCashAmount: DecimalValue,
  fallbackCode: B03DirectCode,
): void {
  if (signedCashAmount.isZero()) return;
  if (weights.size === 0) {
    addToBucket(buckets, fallbackCode, signedCashAmount);
    return;
  }
  if (weights.size === 1) {
    const singleCode = weights.keys().next().value as B03DirectCode;
    addToBucket(buckets, singleCode, signedCashAmount);
    return;
  }
  if (totalWeight.equals(signedCashAmount.abs())) {
    const sign = signedCashAmount.greaterThan(0) ? 1 : -1;
    for (const [code, weight] of weights) {
      addToBucket(buckets, code, weight.times(sign));
    }
    return;
  }
  const entries = [...weights.entries()].sort((a, b) => b[1].comparedTo(a[1]));
  let allocated = money(0);
  for (let i = 0; i < entries.length; i++) {
    const pair = entries[i];
    if (!pair) continue;
    const [code, weight] = pair;
    if (i === entries.length - 1) {
      addToBucket(buckets, code, signedCashAmount.minus(allocated));
    } else {
      const share = signedCashAmount.times(weight).dividedBy(totalWeight).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      allocated = allocated.plus(share);
      addToBucket(buckets, code, share);
    }
  }
}

function accumulateEntry(entry: CashFlowEntry, buckets: Map<B03DirectCode, DecimalValue>): void {
  let origCashInflow = money(0);
  let origCashOutflow = money(0);
  const nonCash: Array<{ accountCode: string; origDebit: DecimalValue; origCredit: DecimalValue }> = [];
  const entryAccounts = new Set<string>();

  for (const line of entry.lines) {
    const debit = parseDecimal(line.debit);
    const credit = parseDecimal(line.credit);
    const origDebit = entry.reversal ? credit : debit;
    const origCredit = entry.reversal ? debit : credit;
    if (isCashAccount(line.accountCode)) {
      origCashInflow = origCashInflow.plus(origDebit);
      origCashOutflow = origCashOutflow.plus(origCredit);
    } else {
      entryAccounts.add(line.accountCode);
      nonCash.push({ accountCode: line.accountCode, origDebit, origCredit });
    }
  }

  if (entryAccounts.size === 0) return;

  const creditWeights = new Map<B03DirectCode, DecimalValue>();
  const debitWeights = new Map<B03DirectCode, DecimalValue>();
  let totalNonCashCredit = money(0);
  let totalNonCashDebit = money(0);

  for (const line of nonCash) {
    const netCredit = line.origCredit.minus(line.origDebit);
    if (netCredit.greaterThan(0)) {
      const code = classifyCashFlowCode(line.accountCode, true, entryAccounts);
      creditWeights.set(code, (creditWeights.get(code) ?? money(0)).plus(netCredit));
      totalNonCashCredit = totalNonCashCredit.plus(netCredit);
    } else if (netCredit.lessThan(0)) {
      const netDebit = netCredit.negated();
      const code = classifyCashFlowCode(line.accountCode, false, entryAccounts);
      debitWeights.set(code, (debitWeights.get(code) ?? money(0)).plus(netDebit));
      totalNonCashDebit = totalNonCashDebit.plus(netDebit);
    }
  }

  // Separating inflows and outflows cleanly cancels internal 111/112 transfers inside a mixed voucher while
  // preserving distinct gross receipts and payments (inflowAmount - outflowAmount === origCashDelta always holds).
  const inflowAmount = Decimal.min(origCashInflow, totalNonCashCredit);
  const outflowAmount = Decimal.min(origCashOutflow, totalNonCashDebit);
  const revSign = entry.reversal ? -1 : 1;

  allocateSide(buckets, creditWeights, totalNonCashCredit, inflowAmount.times(revSign), '06');
  allocateSide(buckets, debitWeights, totalNonCashDebit, outflowAmount.times(-revSign), '07');
}

export interface B03EntryAccountContribution {
  accountCode: string;
  amount: Money;
}

export interface B03EntryLineContribution {
  code: B03DirectCode;
  amount: Money;
  accountContributions: B03EntryAccountContribution[];
}

function allocateWeights<K extends string>(
  weights: ReadonlyMap<K, DecimalValue>,
  signedAmount: DecimalValue,
  fallbackKey?: K,
): Map<K, DecimalValue> {
  const result = new Map<K, DecimalValue>();
  if (signedAmount.isZero()) return result;
  if (weights.size === 0) {
    if (fallbackKey !== undefined) result.set(fallbackKey, signedAmount);
    return result;
  }
  if (weights.size === 1) {
    const singleKey = weights.keys().next().value as K;
    result.set(singleKey, signedAmount);
    return result;
  }
  let totalWeight = money(0);
  for (const w of weights.values()) totalWeight = totalWeight.plus(w);
  if (totalWeight.isZero()) {
    if (fallbackKey !== undefined) result.set(fallbackKey, signedAmount);
    return result;
  }
  if (totalWeight.equals(signedAmount.abs())) {
    const sign = signedAmount.greaterThan(0) ? 1 : -1;
    for (const [k, weight] of weights) {
      result.set(k, weight.times(sign));
    }
    return result;
  }
  const entries = [...weights.entries()].sort((a, b) => b[1].comparedTo(a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let allocated = money(0);
  for (let i = 0; i < entries.length; i++) {
    const pair = entries[i];
    if (!pair) continue;
    const [k, weight] = pair;
    if (i === entries.length - 1) {
      result.set(k, signedAmount.minus(allocated));
    } else {
      const share = signedAmount.times(weight).dividedBy(totalWeight).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      allocated = allocated.plus(share);
      result.set(k, share);
    }
  }
  return result;
}

/**
 * Attributes a single cash journal entry to its exact B03-DNN line codes and counterpart GL accounts,
 * matching buildB03Direct() allocations to the dong for line-item GL drilldown (#10958).
 */
export function classifyB03EntryContributions(entry: CashFlowEntry): B03EntryLineContribution[] {
  let origCashInflow = money(0);
  let origCashOutflow = money(0);
  const nonCash: Array<{ accountCode: string; origDebit: DecimalValue; origCredit: DecimalValue }> = [];
  const entryAccounts = new Set<string>();

  for (const line of entry.lines) {
    const debit = parseDecimal(line.debit);
    const credit = parseDecimal(line.credit);
    const origDebit = entry.reversal ? credit : debit;
    const origCredit = entry.reversal ? debit : credit;
    if (isCashAccount(line.accountCode)) {
      origCashInflow = origCashInflow.plus(origDebit);
      origCashOutflow = origCashOutflow.plus(origCredit);
    } else {
      entryAccounts.add(line.accountCode);
      nonCash.push({ accountCode: line.accountCode, origDebit, origCredit });
    }
  }

  if (entryAccounts.size === 0) return [];

  const creditWeights = new Map<B03DirectCode, DecimalValue>();
  const creditByAccount = new Map<B03DirectCode, Map<string, DecimalValue>>();
  const debitWeights = new Map<B03DirectCode, DecimalValue>();
  const debitByAccount = new Map<B03DirectCode, Map<string, DecimalValue>>();
  let totalNonCashCredit = money(0);
  let totalNonCashDebit = money(0);

  for (const line of nonCash) {
    const netCredit = line.origCredit.minus(line.origDebit);
    if (netCredit.greaterThan(0)) {
      const code = classifyCashFlowCode(line.accountCode, true, entryAccounts);
      creditWeights.set(code, (creditWeights.get(code) ?? money(0)).plus(netCredit));
      let acctMap = creditByAccount.get(code);
      if (!acctMap) {
        acctMap = new Map<string, DecimalValue>();
        creditByAccount.set(code, acctMap);
      }
      acctMap.set(line.accountCode, (acctMap.get(line.accountCode) ?? money(0)).plus(netCredit));
      totalNonCashCredit = totalNonCashCredit.plus(netCredit);
    } else if (netCredit.lessThan(0)) {
      const netDebit = netCredit.negated();
      const code = classifyCashFlowCode(line.accountCode, false, entryAccounts);
      debitWeights.set(code, (debitWeights.get(code) ?? money(0)).plus(netDebit));
      let acctMap = debitByAccount.get(code);
      if (!acctMap) {
        acctMap = new Map<string, DecimalValue>();
        debitByAccount.set(code, acctMap);
      }
      acctMap.set(line.accountCode, (acctMap.get(line.accountCode) ?? money(0)).plus(netDebit));
      totalNonCashDebit = totalNonCashDebit.plus(netDebit);
    }
  }

  const inflowAmount = Decimal.min(origCashInflow, totalNonCashCredit);
  const outflowAmount = Decimal.min(origCashOutflow, totalNonCashDebit);
  const revSign = entry.reversal ? -1 : 1;

  const byCode = new Map<B03DirectCode, DecimalValue>();
  const byCodeAccount = new Map<B03DirectCode, Map<string, DecimalValue>>();

  const mergeSide = (
    codeAlloc: Map<B03DirectCode, DecimalValue>,
    acctWeightsByCode: Map<B03DirectCode, Map<string, DecimalValue>>,
  ) => {
    for (const [code, amount] of codeAlloc) {
      if (amount.isZero()) continue;
      byCode.set(code, (byCode.get(code) ?? money(0)).plus(amount));
      const acctWeights = acctWeightsByCode.get(code) ?? new Map<string, DecimalValue>();
      const acctAlloc = allocateWeights(acctWeights, amount);
      let target = byCodeAccount.get(code);
      if (!target) {
        target = new Map<string, DecimalValue>();
        byCodeAccount.set(code, target);
      }
      for (const [acct, acctAmt] of acctAlloc) {
        if (!acctAmt.isZero()) {
          target.set(acct, (target.get(acct) ?? money(0)).plus(acctAmt));
        }
      }
    }
  };

  mergeSide(allocateWeights(creditWeights, inflowAmount.times(revSign), '06'), creditByAccount);
  mergeSide(allocateWeights(debitWeights, outflowAmount.times(-revSign), '07'), debitByAccount);

  const out: B03EntryLineContribution[] = [];
  for (const [code, total] of byCode) {
    if (total.isZero()) continue;
    const acctMap = byCodeAccount.get(code);
    const accountContributions: B03EntryAccountContribution[] = [];
    if (acctMap) {
      for (const [accountCode, amt] of [...acctMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (!amt.isZero()) {
          accountContributions.push({ accountCode, amount: canonical(amt) });
        }
      }
    }
    out.push({ code, amount: canonical(total), accountContributions });
  }
  return out;
}

/**
 * Computes TT133 B03-DNN (Direct method) cash flows from opening cash (111 + 112 net debit before the period) and
 * the period's journal entries that touch 111 or 112. Outflows are negative so section subtotals add linearly.
 */
export function buildB03Direct(openingCash: Money, entries: ReadonlyArray<CashFlowEntry>): B03DirectReport {
  const buckets = new Map<B03DirectCode, DecimalValue>();
  buckets.set('60', parseDecimal(openingCash));

  for (const entry of entries) {
    accumulateEntry(entry, buckets);
  }

  const computed = new Map<string, DecimalValue>();
  for (const def of B03_DIRECT_LINES) {
    if (def.formula) {
      const sum = def.formula.reduce((acc, [sign, code]) => acc.plus((computed.get(code) ?? money(0)).times(sign)), money(0));
      computed.set(def.code, sum);
    } else {
      computed.set(def.code, buckets.get(def.code as B03DirectCode) ?? money(0));
    }
  }

  const lines: B03DirectStatementLine[] = B03_DIRECT_LINES.map((def) => ({
    code: def.code,
    label: def.label,
    amount: canonical(computed.get(def.code) ?? money(0)),
    total: B03_DIRECT_TOTAL_CODES.has(def.code),
  }));

  return {
    method: 'direct',
    lines,
    closingCash: canonical(computed.get('70') ?? money(0)),
  };
}
