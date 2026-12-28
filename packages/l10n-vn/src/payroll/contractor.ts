// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-2, #7407; date-aware Decree 253/2026 alignment #13400):
// Deterministic contractor PIT withholding (TT111/2013 Art. 25 legacy 2M VND vs Decree 253/2026 Art. 50(2) 5M VND)
// and TT133 / TT99 accounting maps for CTV, freelancer, and seasonal contractor payouts.
// All rates and thresholds live in rules/pit.ts and remain status: 'commentary' pending accountant #2535 sign-off.
import { isCalendarDate } from '../invoice.ts';
import { Decimal, money, toMoney } from '../money.ts';
import { ruleInForce, type RuleStatus } from './rule-types.ts';
import { CONTRACTOR_PIT_RATE_DECIMALS } from './rules/currencies.ts';
import { PIT_RULES } from './rules/pit.ts';
import {
  formatPayrollAmount,
  normalizePayrollCurrency,
  payrollCurrencyMinorUnits,
  roundPayrollAmount,
} from './global-calculator.ts';
import type { PayFunction, PayrollRegime } from './posting.ts';

export const CONTRACTOR_PIT_THRESHOLD_VND = '2000000' as const;
export const CONTRACTOR_PIT_RATE_ZERO = '0.0000' as const;
export const CONTRACTOR_PIT_RATE_RESIDENT = '0.1000' as const;
export const CONTRACTOR_PIT_RATE_NON_RESIDENT = '0.2000' as const;

export type ContractorResidencyStatus = 'resident' | 'non_resident';
export type ContractorPayableChoice = '3388' | '1121' | '1111';

export interface ContractorPitRuleResolution {
  thresholdVnd: string;
  rateResident: string;
  ruleId: string;
  status: RuleStatus;
  sourceCite: string;
}

function normalizeOptionalPayoutDate(payoutDate?: string | null): string | null {
  if (payoutDate === undefined || payoutDate === null) return null;
  const trimmed = payoutDate.trim();
  if (trimmed.length === 0) return null;
  if (!isCalendarDate(trimmed)) {
    throw new RangeError(`invalid contractor payoutDate (expected YYYY-MM-DD): ${payoutDate}`);
  }
  return trimmed;
}

/**
 * Resolves the date-aware contractor PIT withholding threshold from PIT_RULES:
 * - Pre-2026-01-01 (or when payoutDate is omitted for legacy compatibility): 2,000,000 VND (TT111/2013 Art. 25).
 * - From 2026-01-01: 5,000,000 VND (Decree 253/2026/ND-CP Art. 50(2), status: 'commentary' pending accountant #2535).
 */
export function resolveContractorPitRule(payoutDate?: string | null): ContractorPitRuleResolution {
  const effectiveLookupDate = normalizeOptionalPayoutDate(payoutDate) ?? '2025-12-31';
  const rule = ruleInForce(PIT_RULES, 'pit_withholding', 'no_or_short_contract', effectiveLookupDate);
  if (rule) {
    return {
      thresholdVnd: rule.value.paymentThreshold,
      rateResident: money(rule.value.percent)
        .div(100)
        .toDecimalPlaces(CONTRACTOR_PIT_RATE_DECIMALS, Decimal.ROUND_HALF_UP)
        .toFixed(CONTRACTOR_PIT_RATE_DECIMALS),
      ruleId: rule.id,
      status: rule.status,
      sourceCite: rule.source.cite,
    };
  }
  return {
    thresholdVnd: CONTRACTOR_PIT_THRESHOLD_VND,
    rateResident: CONTRACTOR_PIT_RATE_RESIDENT,
    ruleId: 'pit_withholding.no_or_short_contract@2013-10-01',
    status: 'commentary',
    sourceCite: 'Circular 111/2013/TT-BTC Art. 25(1)(i)',
  };
}

export interface ContractorPitInput {
  grossAmount: string;
  residencyStatus: ContractorResidencyStatus;
  hasTaxCode: boolean;
  activeCommitmentId: string | null;
  existingMonthlyNonVoidGross: string;
  /** Optional YYYY-MM-DD payout date selecting TT111/2013 (2M) vs Decree 253/2026 (5M). Omit to keep legacy 2M default. */
  payoutDate?: string | null | undefined;
}

export interface ContractorPitResult {
  grossAmount: string;
  pitRate: string;
  pitAmount: string;
  netAmount: string;
  exemptionCommitmentId: string | null;
  splitPaymentWarning: boolean;
  monthlyCumulativeGross: string;
  /** Present when payoutDate is supplied: records the dated threshold and commentary rule metadata. */
  thresholdApplied?: string;
  ruleId?: string;
  ruleStatus?: RuleStatus;
  sourceCite?: string;
}

/**
 * Computes deterministic contractor PIT withholding for a single payout using Decimal:
 * - Non-resident: 20% PIT (08/CK-TNCN exemption never applies).
 * - Resident < threshold (2,000,000 VND legacy or 5,000,000 VND from 2026-01-01 when payoutDate is passed):
 *   0% PIT, with splitPaymentWarning = true when cumulative non-void monthly gross >= threshold.
 * - Resident >= threshold: 0% PIT when contractor has a personal tax code and an active 08/CK-TNCN commitment
 *   for the tax year; otherwise 10% PIT.
 */
export function computeContractorPit(input: ContractorPitInput): ContractorPitResult {
  const gross = money(input.grossAmount);
  if (!gross.isInteger() || gross.lte(0)) {
    throw new Error(`contractor payout grossAmount must be a positive whole VND amount: ${input.grossAmount}`);
  }
  const existing = money(input.existingMonthlyNonVoidGross);
  const monthlyCumulative = existing.plus(gross);
  const normalizedDate = normalizeOptionalPayoutDate(input.payoutDate);
  const hasDate = normalizedDate !== null;
  const resolved = resolveContractorPitRule(normalizedDate);
  const threshold = money(resolved.thresholdVnd);
  const residentRuleMeta = hasDate
    ? {
        thresholdApplied: resolved.thresholdVnd,
        ruleId: resolved.ruleId,
        ruleStatus: resolved.status,
        sourceCite: resolved.sourceCite,
      }
    : {};

  if (input.residencyStatus === 'non_resident') {
    const nonResidentRule = hasDate ? ruleInForce(PIT_RULES, 'pit_non_resident', 'default', normalizedDate) : undefined;
    const nonResidentRate = nonResidentRule
      ? money(nonResidentRule.value.percent)
          .div(100)
          .toDecimalPlaces(CONTRACTOR_PIT_RATE_DECIMALS, Decimal.ROUND_HALF_UP)
          .toFixed(CONTRACTOR_PIT_RATE_DECIMALS)
      : CONTRACTOR_PIT_RATE_NON_RESIDENT;
    const pitAmount = gross.times(nonResidentRate).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const netAmount = gross.minus(pitAmount);
    const nonResidentMeta = hasDate
      ? {
          ruleId: nonResidentRule?.id ?? 'pit_non_resident.default@2026-01-01',
          ruleStatus: nonResidentRule?.status ?? ('commentary' as RuleStatus),
          sourceCite:
            nonResidentRule?.source.cite ??
            'Law 109/2025/QH15: non-resident flat 20% PIT without threshold; pending accountant confirmation (#2535)',
        }
      : {};
    return {
      grossAmount: gross.toFixed(0),
      pitRate: nonResidentRate,
      pitAmount: pitAmount.toFixed(0),
      netAmount: netAmount.toFixed(0),
      exemptionCommitmentId: null,
      splitPaymentWarning: false,
      monthlyCumulativeGross: monthlyCumulative.toFixed(0),
      ...nonResidentMeta,
    };
  }

  if (gross.lt(threshold)) {
    return {
      grossAmount: gross.toFixed(0),
      pitRate: CONTRACTOR_PIT_RATE_ZERO,
      pitAmount: '0',
      netAmount: gross.toFixed(0),
      exemptionCommitmentId: null,
      splitPaymentWarning: monthlyCumulative.gte(threshold),
      monthlyCumulativeGross: monthlyCumulative.toFixed(0),
      ...residentRuleMeta,
    };
  }

  if (input.hasTaxCode && input.activeCommitmentId !== null) {
    return {
      grossAmount: gross.toFixed(0),
      pitRate: CONTRACTOR_PIT_RATE_ZERO,
      pitAmount: '0',
      netAmount: gross.toFixed(0),
      exemptionCommitmentId: input.activeCommitmentId,
      splitPaymentWarning: false,
      monthlyCumulativeGross: monthlyCumulative.toFixed(0),
      ...residentRuleMeta,
    };
  }

  const pitAmount = gross.times(resolved.rateResident).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const netAmount = gross.minus(pitAmount);
  return {
    grossAmount: gross.toFixed(0),
    pitRate: resolved.rateResident,
    pitAmount: pitAmount.toFixed(0),
    netAmount: netAmount.toFixed(0),
    exemptionCommitmentId: null,
    splitPaymentWarning: false,
    monthlyCumulativeGross: monthlyCumulative.toFixed(0),
    ...residentRuleMeta,
  };
}

export type GlobalContractorWithholdingMode = 'none' | 'flat' | 'pct_of_gross';

export interface GlobalContractorPayoutInput {
  grossAmount: string;
  currency: string;
  withholdingMode?: GlobalContractorWithholdingMode;
  withholdingFlatAmount?: string | null;
  withholdingRatePct?: string | null;
}

export interface GlobalContractorPayoutResult {
  currency: string;
  minorUnits: number;
  grossAmount: string;
  pitRate: string;
  pitAmount: string;
  netAmount: string;
  exemptionCommitmentId: null;
  splitPaymentWarning: false;
}

/**
 * Computes deterministic multi-currency contractor payout for Global Mode (`localization_pack = 'global'`)
 * using `decimal.js` with ISO 4217 minor-unit rounding (`ROUND_HALF_UP`).
 * Supports optional flat or percentage voluntary withholding with zero Vietnam 2,000,000 VND threshold
 * or 08/CK-TNCN exemption logic.
 */
export function computeGlobalContractorPayout(input: GlobalContractorPayoutInput): GlobalContractorPayoutResult {
  const currency = normalizePayrollCurrency(input.currency);
  const minorUnits = payrollCurrencyMinorUnits(currency);
  const grossRaw = money(input.grossAmount);
  if (grossRaw.lte(0)) {
    throw new Error(`global contractor payout grossAmount must be positive: ${input.grossAmount}`);
  }
  const gross = roundPayrollAmount(grossRaw, minorUnits);
  if (gross.lte(0)) {
    throw new Error(`global contractor payout grossAmount rounds to zero in ${currency}: ${input.grossAmount}`);
  }

  const mode: GlobalContractorWithholdingMode = input.withholdingMode ?? 'none';
  let pitAmount = money('0');
  let pitRate: string = CONTRACTOR_PIT_RATE_ZERO;

  if (mode === 'flat') {
    if (
      input.withholdingFlatAmount === undefined ||
      input.withholdingFlatAmount === null ||
      input.withholdingFlatAmount.trim() === ''
    ) {
      throw new Error('withholdingFlatAmount is required when withholdingMode is flat');
    }
    const flatRaw = money(input.withholdingFlatAmount);
    if (flatRaw.lt(0)) {
      throw new Error(`withholdingFlatAmount must not be negative: ${input.withholdingFlatAmount}`);
    }
    pitAmount = roundPayrollAmount(flatRaw, minorUnits);
    if (pitAmount.gt(gross)) {
      throw new Error('withholdingFlatAmount must not exceed grossAmount');
    }
    pitRate = pitAmount.isZero()
      ? CONTRACTOR_PIT_RATE_ZERO
      : pitAmount
          .div(gross)
          .toDecimalPlaces(CONTRACTOR_PIT_RATE_DECIMALS, Decimal.ROUND_HALF_UP)
          .toFixed(CONTRACTOR_PIT_RATE_DECIMALS);
  } else if (mode === 'pct_of_gross') {
    if (
      input.withholdingRatePct === undefined ||
      input.withholdingRatePct === null ||
      input.withholdingRatePct.trim() === ''
    ) {
      throw new Error('withholdingRatePct is required when withholdingMode is pct_of_gross');
    }
    const ratePct = money(input.withholdingRatePct);
    if (ratePct.lt(0) || ratePct.gt(100)) {
      throw new Error(`withholdingRatePct must be between 0 and 100: ${input.withholdingRatePct}`);
    }
    pitAmount = roundPayrollAmount(gross.times(ratePct).div(100), minorUnits);
    pitRate = ratePct
      .div(100)
      .toDecimalPlaces(CONTRACTOR_PIT_RATE_DECIMALS, Decimal.ROUND_HALF_UP)
      .toFixed(CONTRACTOR_PIT_RATE_DECIMALS);
  } else if (mode !== 'none') {
    throw new Error(`unknown global contractor withholdingMode: ${String(mode)}`);
  }

  const netAmount = gross.minus(pitAmount);
  return {
    currency,
    minorUnits,
    grossAmount: formatPayrollAmount(gross, minorUnits),
    pitRate,
    pitAmount: formatPayrollAmount(pitAmount, minorUnits),
    netAmount: formatPayrollAmount(netAmount, minorUnits),
    exemptionCommitmentId: null,
    splitPaymentWarning: false,
  };
}

export interface ContractorPostingMap {
  regime: PayrollRegime;
  expense: Record<PayFunction, string>;
  pit: string;
  payable: Record<ContractorPayableChoice, string>;
}

// Non-authoritative regulatory commentary (#2535):
// - TT133 (Circular 133/2016/TT-BTC): 6422 (admin), 6421 (sales), 154 (production/overhead), 241 (construction); Cr 3335 PIT; Cr 3388 / 1121 / 1111.
// - TT99 (Circular 99/2025/TT-BTC): 6427 (admin outside services), 6417 (sales outside services), 622 (direct production), 6277 (overhead outside services), 241 (construction); Cr 3335 PIT; Cr 3388 / 112 / 111.
export const CONTRACTOR_POSTING_MAPS: Record<PayrollRegime, ContractorPostingMap> = {
  tt133: {
    regime: 'tt133',
    expense: {
      admin: '6422',
      sales: '6421',
      production: '154',
      overhead: '154',
      construction: '241',
    },
    pit: '3335',
    payable: {
      '3388': '3388',
      '1121': '1121',
      '1111': '1111',
    },
  },
  tt99: {
    regime: 'tt99',
    expense: {
      admin: '6427',
      sales: '6417',
      production: '622',
      overhead: '6277',
      construction: '241',
    },
    pit: '3335',
    payable: {
      '3388': '3388',
      '1121': '112',
      '1111': '111',
    },
  },
  us_gaap: {
    regime: 'us_gaap',
    expense: {
      admin: '6200',
      sales: '6100',
      production: '5000',
      overhead: '6300',
      construction: '5000',
    },
    pit: '2220',
    payable: {
      '3388': '2390',
      '1121': '1010',
      '1111': '1000',
    },
  },
  uk_gaap: {
    regime: 'uk_gaap',
    expense: {
      admin: '6200',
      sales: '6100',
      production: '5000',
      overhead: '6300',
      construction: '5000',
    },
    pit: '2220',
    payable: {
      '3388': '2390',
      '1121': '1010',
      '1111': '1000',
    },
  },
  ifrs_sme: {
    regime: 'ifrs_sme',
    expense: {
      admin: '6200',
      sales: '6100',
      production: '5000',
      overhead: '6300',
      construction: '5000',
    },
    pit: '2220',
    payable: {
      '3388': '2390',
      '1121': '1010',
      '1111': '1000',
    },
  },
};

export interface ContractorPostingSourceItem {
  costFunction: PayFunction;
  grossAmount: string;
  pitAmount: string;
  netAmount: string;
}

export interface ContractorPostingLine {
  account: string;
  debit: string;
  credit: string;
}

export interface ContractorPostingBuildResult {
  regime: PayrollRegime;
  payableAccount: string;
  grossTotal: string;
  pitTotal: string;
  netTotal: string;
  lines: ContractorPostingLine[];
}

export function buildContractorPostingLines(params: {
  regime: PayrollRegime;
  payableChoice: ContractorPayableChoice;
  costFunctionOverride?: PayFunction | undefined;
  currency?: string | undefined;
  items: readonly ContractorPostingSourceItem[];
}): ContractorPostingBuildResult {
  if (params.items.length === 0) {
    throw new Error('contractor posting requires at least one payout');
  }
  const map = CONTRACTOR_POSTING_MAPS[params.regime];
  const minorUnits = params.currency !== undefined ? payrollCurrencyMinorUnits(params.currency) : null;
  const fmt = (amount: ReturnType<typeof money>): string =>
    minorUnits !== null ? formatPayrollAmount(amount, minorUnits) : toMoney(amount);
  const debitByAccount = new Map<string, ReturnType<typeof money>>();
  let grossTotal = money(0);
  let pitTotal = money(0);
  let netTotal = money(0);

  for (const item of params.items) {
    const gross = money(item.grossAmount);
    const pit = money(item.pitAmount);
    const net = money(item.netAmount);
    if (!gross.minus(pit).equals(net) || gross.lte(0) || pit.lt(0) || net.lt(0)) {
      throw new Error('contractor payout amounts fail gross - pit = net invariant');
    }
    const fn = params.costFunctionOverride ?? item.costFunction;
    const account = map.expense[fn];
    debitByAccount.set(account, (debitByAccount.get(account) ?? money(0)).plus(gross));
    grossTotal = grossTotal.plus(gross);
    pitTotal = pitTotal.plus(pit);
    netTotal = netTotal.plus(net);
  }

  const lines: ContractorPostingLine[] = [...debitByAccount.entries()]
    .filter(([, amount]) => amount.gt(0))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([account, amount]) => ({
      account,
      debit: fmt(amount),
      credit: '0',
    }));

  if (pitTotal.gt(0)) {
    lines.push({
      account: map.pit,
      debit: '0',
      credit: fmt(pitTotal),
    });
  }

  const payableAccount = map.payable[params.payableChoice];
  if (netTotal.gt(0)) {
    lines.push({
      account: payableAccount,
      debit: '0',
      credit: fmt(netTotal),
    });
  }

  const totalDebit = lines.reduce((acc, l) => acc.plus(l.debit), money(0));
  const totalCredit = lines.reduce((acc, l) => acc.plus(l.credit), money(0));
  if (!totalDebit.equals(totalCredit) || totalDebit.lte(0)) {
    throw new Error('contractor posting entry is not balanced');
  }

  return {
    regime: params.regime,
    payableAccount,
    grossTotal: fmt(grossTotal),
    pitTotal: fmt(pitTotal),
    netTotal: fmt(netTotal),
    lines,
  };
}
