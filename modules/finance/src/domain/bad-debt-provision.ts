// SPDX-License-Identifier: AGPL-3.0-only
// The year-end bad-debt provision worksheet (#8159) as pure functions: nothing here reads the database. The read (bad-debt-provision.ts) hands over the overdue invoices of #6881 (already put in the bands of Circular
// 48/2019/TT-BTC Art. 6 cl. 2 pt. a, REFERENCE_PERCENT) and the 2293 balance of the books; this file sets the share of each invoice (the table's, or the person's override), the required provision per invoice, and the
// top-up or release against the balance (Art. 6 cl. 3: the same required amount as the balance books nothing, a higher one is topped up to expense, a lower one is released and reduces the expense).
// The rate table is dated: Circular 48 is in force from 10/10/2019 (Art. 8 cl. 1) and, by Decision 1760/QĐ-BTC of 1/7/2026 (read in a press article, not the decision), applies to the 2025 CIT period until it is replaced or
// repealed and at the latest to 31/12/2026. After that the worksheet still computes and says so (`expired`). Money is decimal.js and decimal strings, never JS numbers; each line is rounded once, half up, to whole dong
// (a voucher takes whole dong only), so the lines add up to the total.
import {
  BAD_DEBT_KINDS,
  isInternationalRegime,
  type AccountingRegime,
  type BadDebtAccounts,
  type BadDebtOverride,
  type BadDebtProvision,
  type BadDebtRow,
  type InternationalAccountingRegime,
  type ReceivableReview,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { canonical, minorUnits } from './money.ts';
import { REFERENCE_PERCENT } from './receivable-review.ts';

export const VN_BAD_DEBT_EXPENSE_ACCOUNT = '642';
export const VN_BAD_DEBT_PROVISION_ACCOUNT = '2293';

export const BAD_DEBT_RATE_RULE = {
  source: 'Điều 6 khoản 2 điểm a TT48/2019/TT-BTC',
  validFrom: '2019-10-10',
  validTo: '2026-12-31',
} as const;

export const INTERNATIONAL_BAD_DEBT_RATE_RULES: Readonly<
  Record<InternationalAccountingRegime, { readonly source: string; readonly validFrom: string; readonly validTo: string }>
> = {
  us_gaap: {
    source: 'Ludy aging reference (US GAAP ASC 326)',
    validFrom: '2020-01-01',
    validTo: '2099-12-31',
  },
  uk_gaap: {
    source: 'Ludy aging reference (UK GAAP FRS 102 Sec. 11)',
    validFrom: '2015-01-01',
    validTo: '2099-12-31',
  },
  ifrs_sme: {
    source: 'Ludy aging reference (IFRS for SMEs Sec. 11)',
    validFrom: '2015-01-01',
    validTo: '2099-12-31',
  },
};

export function badDebtAccountsFor(regime: AccountingRegime): BadDebtAccounts {
  const provision = accountFor(regime, 'allowance_doubtful_accounts');
  if (isInternationalRegime(regime)) {
    return {
      expense: accountFor(regime, 'admin_expense'),
      provision,
    };
  }
  return {
    expense: VN_BAD_DEBT_EXPENSE_ACCOUNT,
    provision,
  };
}

export function ruleFor(asOf: string, regime: AccountingRegime = 'tt133'): BadDebtProvision['rule'] {
  if (isInternationalRegime(regime)) {
    const intl = INTERNATIONAL_BAD_DEBT_RATE_RULES[regime];
    return { source: intl.source, validFrom: intl.validFrom, validTo: intl.validTo, expired: false };
  }
  return { source: BAD_DEBT_RATE_RULE.source, validFrom: BAD_DEBT_RATE_RULE.validFrom, validTo: BAD_DEBT_RATE_RULE.validTo, expired: asOf > BAD_DEBT_RATE_RULE.validTo };
}

export type OverrideProblem = { problem: 'duplicate' | 'unknown'; documentId: string };

// The first override that names an invoice twice or an invoice that is not on the list.
export function overrideProblem(documentIds: readonly string[], overrides: readonly BadDebtOverride[]): OverrideProblem | null {
  const known = new Set(documentIds);
  const seen = new Set<string>();
  for (const override of overrides) {
    if (seen.has(override.documentId)) return { problem: 'duplicate', documentId: override.documentId };
    seen.add(override.documentId);
    if (!known.has(override.documentId)) return { problem: 'unknown', documentId: override.documentId };
  }
  return null;
}

const roundToScale = (value: InstanceType<typeof Decimal>, scale: number): InstanceType<typeof Decimal> => value.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);

// A percent as it is shown: no trailing zeros ("30", "12.5").
const percentText = (value: string): string => canonical(new Decimal(value));

type Built = Pick<BadDebtProvision, 'rows' | 'required' | 'existing' | 'difference' | 'kind' | 'overrideCount'>;

export function buildBadDebtProvision(
  invoices: ReceivableReview['invoices'],
  overrides: readonly BadDebtOverride[],
  existing: string,
  bookCurrency = 'VND',
): Built {
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  const byDocument = new Map(overrides.map((o) => [o.documentId, o.percent]));
  let required = new Decimal(0);
  let overrideCount = 0;
  const rows: BadDebtRow[] = invoices.map((invoice) => {
    const tablePercent = REFERENCE_PERCENT[invoice.band];
    const typed = byDocument.get(invoice.documentId);
    const overridden = typed !== undefined;
    if (overridden) overrideCount += 1;
    const percent = overridden ? percentText(typed) : (tablePercent ?? '0');
    const provision = roundToScale(new Decimal(invoice.amountDue).times(percent).dividedBy(100), scale);
    required = required.plus(provision);
    return {
      documentId: invoice.documentId,
      partyId: invoice.partyId,
      partyName: invoice.partyName,
      series: invoice.series,
      number: invoice.number,
      dueDate: invoice.dueDate,
      amountDue: invoice.amountDue,
      daysOverdue: invoice.daysOverdue,
      monthsOverdue: invoice.monthsOverdue,
      band: invoice.band,
      tablePercent,
      percent,
      overridden,
      provision: canonical(provision),
    };
  });
  const held = new Decimal(existing);
  const difference = required.minus(held);
  const kind: (typeof BAD_DEBT_KINDS)[number] = difference.greaterThan(0) ? 'top_up' : difference.lessThan(0) ? 'release' : 'none';
  return { rows, required: canonical(required), existing: canonical(held), difference: canonical(difference), kind, overrideCount };
}
