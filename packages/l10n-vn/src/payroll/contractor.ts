// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-2, #7407): Deterministic contractor PIT withholding (TT111/2013 Art. 25)
// and TT133 / TT99 accounting maps for CTV, freelancer, and seasonal contractor payouts.
import { Decimal, money } from '../money.ts';
import type { PayFunction, PayrollRegime } from './posting.ts';

export const CONTRACTOR_PIT_THRESHOLD_VND = '2000000' as const;
export const CONTRACTOR_PIT_RATE_ZERO = '0.0000' as const;
export const CONTRACTOR_PIT_RATE_RESIDENT = '0.1000' as const;
export const CONTRACTOR_PIT_RATE_NON_RESIDENT = '0.2000' as const;

export type ContractorResidencyStatus = 'resident' | 'non_resident';
export type ContractorPayableChoice = '3388' | '1121' | '1111';

export interface ContractorPitInput {
  grossAmount: string;
  residencyStatus: ContractorResidencyStatus;
  hasTaxCode: boolean;
  activeCommitmentId: string | null;
  existingMonthlyNonVoidGross: string;
}

export interface ContractorPitResult {
  grossAmount: string;
  pitRate: string;
  pitAmount: string;
  netAmount: string;
  exemptionCommitmentId: string | null;
  splitPaymentWarning: boolean;
  monthlyCumulativeGross: string;
}

/**
 * Computes deterministic TT111/2013 Art. 25 PIT withholding for a single contractor payout using Decimal:
 * - Non-resident: 20% PIT (08/CK-TNCN exemption never applies).
 * - Resident < 2,000,000 VND: 0% PIT, with splitPaymentWarning = true when cumulative non-void monthly gross >= 2,000,000 VND.
 * - Resident >= 2,000,000 VND: 0% PIT when contractor has a personal tax code and an active 08/CK-TNCN commitment for the tax year; otherwise 10% PIT.
 */
export function computeContractorPit(input: ContractorPitInput): ContractorPitResult {
  const gross = money(input.grossAmount);
  if (!gross.isInteger() || gross.lte(0)) {
    throw new Error(`contractor payout grossAmount must be a positive whole VND amount: ${input.grossAmount}`);
  }
  const existing = money(input.existingMonthlyNonVoidGross);
  const monthlyCumulative = existing.plus(gross);
  const threshold = money(CONTRACTOR_PIT_THRESHOLD_VND);

  if (input.residencyStatus === 'non_resident') {
    const pitAmount = gross.times('0.2').toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const netAmount = gross.minus(pitAmount);
    return {
      grossAmount: gross.toFixed(0),
      pitRate: CONTRACTOR_PIT_RATE_NON_RESIDENT,
      pitAmount: pitAmount.toFixed(0),
      netAmount: netAmount.toFixed(0),
      exemptionCommitmentId: null,
      splitPaymentWarning: false,
      monthlyCumulativeGross: monthlyCumulative.toFixed(0),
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
    };
  }

  const pitAmount = gross.times('0.1').toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const netAmount = gross.minus(pitAmount);
  return {
    grossAmount: gross.toFixed(0),
    pitRate: CONTRACTOR_PIT_RATE_RESIDENT,
    pitAmount: pitAmount.toFixed(0),
    netAmount: netAmount.toFixed(0),
    exemptionCommitmentId: null,
    splitPaymentWarning: false,
    monthlyCumulativeGross: monthlyCumulative.toFixed(0),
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
  items: readonly ContractorPostingSourceItem[];
}): ContractorPostingBuildResult {
  if (params.items.length === 0) {
    throw new Error('contractor posting requires at least one payout');
  }
  const map = CONTRACTOR_POSTING_MAPS[params.regime];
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
      debit: amount.toFixed(0),
      credit: '0',
    }));

  if (pitTotal.gt(0)) {
    lines.push({
      account: map.pit,
      debit: '0',
      credit: pitTotal.toFixed(0),
    });
  }

  const payableAccount = map.payable[params.payableChoice];
  if (netTotal.gt(0)) {
    lines.push({
      account: payableAccount,
      debit: '0',
      credit: netTotal.toFixed(0),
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
    grossTotal: grossTotal.toFixed(0),
    pitTotal: pitTotal.toFixed(0),
    netTotal: netTotal.toFixed(0),
    lines,
  };
}
