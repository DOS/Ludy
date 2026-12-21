// SPDX-License-Identifier: AGPL-3.0-only
// Regime-aware semantic account map and 4-digit international chart seeds (Refs #11253, #11290).
// Single source of truth for mapping semantic AccountRole values to concrete account codes across
// Vietnam TT133, Vietnam TT99, US GAAP, UK GAAP, and IFRS for SMEs.
import {
  isInternationalRegime,
  type AccountingRegime,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';

export { isInternationalRegime };

export const ACCOUNT_CLASSES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const;
export type AccountClass = (typeof ACCOUNT_CLASSES)[number];

export const ACCOUNT_NORMAL_SIDES = ['debit', 'credit'] as const;
export type AccountNormalSide = (typeof ACCOUNT_NORMAL_SIDES)[number];

export const ACCOUNT_ROLES = [
  // Assets (1xxx)
  'cash_on_hand',
  'bank_account',
  'cash_in_transit',
  'short_term_investments',
  'accounts_receivable',
  'allowance_doubtful_accounts',
  'other_receivables',
  'employee_advances',
  'vat_input',
  'inventory_merchandise',
  'inventory_raw_materials',
  'inventory_wip',
  'inventory_finished_goods',
  'inventory_provision',
  'prepaid_expenses',
  'security_deposits_paid',
  'fixed_assets',
  'accumulated_depreciation',
  'intangible_assets',
  'accumulated_amortization',
  'construction_in_progress',
  // Liabilities (2xxx)
  'accounts_payable',
  'accrued_expenses',
  'payroll_payable',
  'social_insurance_payable',
  'vat_output',
  'income_tax_payable',
  'withholding_tax_payable',
  'unearned_revenue',
  'security_deposits_received',
  'other_payables',
  'short_term_loans',
  'long_term_loans',
  // Equity (3xxx)
  'owner_equity',
  'retained_earnings',
  'current_year_earnings',
  'fx_translation_reserve',
  // Revenue (4xxx)
  'operating_revenue',
  'sales_deductions',
  'other_income',
  // Cost of Goods Sold (5xxx)
  'cost_of_goods_sold',
  // Operating Expenses (6xxx)
  'selling_expense',
  'admin_expense',
  'operating_expense',
  // Finance Income/Expense, FX, Other Expense (7xxx)
  'finance_income',
  'fx_gain',
  'finance_expense',
  'fx_loss',
  'other_expense',
  // Income Tax & P&L Summary (8xxx)
  'income_tax_expense',
  'pnl_summary',
] as const;

export type AccountRole = (typeof ACCOUNT_ROLES)[number];

export interface InternationalChartAccountSeed {
  readonly role: AccountRole;
  readonly code: string;
  readonly name: string;
  readonly parentCode: null;
  readonly accountClass: AccountClass;
  readonly normalSide: AccountNormalSide;
}

interface RoleDefinition {
  readonly tt133: string;
  readonly tt99: string;
  readonly intlCode: string;
  readonly accountClass: AccountClass;
  readonly normalSide: AccountNormalSide;
  readonly names: Readonly<Record<InternationalAccountingRegime, string>>;
}

// Every TT133 code matches supabase/migrations/20261019060000_crove_finance_sub_accounts.sql.
// Every TT99 code matches supabase/migrations/20261103020000_crove_finance_books_regime.sql.
// Every international code is a unique 4-digit code in 1000..8999 with parentCode: null.
const ROLE_DEFINITIONS: Readonly<Record<AccountRole, RoleDefinition>> = {
  cash_on_hand: {
    tt133: '111',
    tt99: '111',
    intlCode: '1000',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Cash on Hand',
      uk_gaap: 'Cash in Hand',
      ifrs_sme: 'Cash on Hand',
    },
  },
  bank_account: {
    tt133: '112',
    tt99: '112',
    intlCode: '1010',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Cash in Bank',
      uk_gaap: 'Cash at Bank',
      ifrs_sme: 'Cash at Bank',
    },
  },
  cash_in_transit: {
    tt133: '112',
    tt99: '113',
    intlCode: '1020',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Cash in Transit',
      uk_gaap: 'Cash in Transit',
      ifrs_sme: 'Cash in Transit',
    },
  },
  short_term_investments: {
    tt133: '128',
    tt99: '128',
    intlCode: '1050',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Short-Term Investments',
      uk_gaap: 'Current Asset Investments',
      ifrs_sme: 'Short-Term Financial Assets',
    },
  },
  accounts_receivable: {
    tt133: '131',
    tt99: '131',
    intlCode: '1100',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Accounts Receivable',
      uk_gaap: 'Trade Debtors',
      ifrs_sme: 'Trade Receivables',
    },
  },
  allowance_doubtful_accounts: {
    tt133: '2293',
    tt99: '2293',
    intlCode: '1110',
    accountClass: 'asset',
    normalSide: 'credit',
    names: {
      us_gaap: 'Allowance for Credit Losses',
      uk_gaap: 'Provision for Doubtful Debts',
      ifrs_sme: 'Allowance for Impairment of Receivables',
    },
  },
  other_receivables: {
    tt133: '1388',
    tt99: '1388',
    intlCode: '1120',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Other Receivables',
      uk_gaap: 'Other Debtors',
      ifrs_sme: 'Other Receivables',
    },
  },
  employee_advances: {
    tt133: '141',
    tt99: '141',
    intlCode: '1130',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Employee Advances',
      uk_gaap: 'Staff Advances',
      ifrs_sme: 'Employee Advances',
    },
  },
  vat_input: {
    tt133: '1331',
    tt99: '1331',
    intlCode: '1150',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Input Sales Tax / VAT Receivable',
      uk_gaap: 'Input VAT',
      ifrs_sme: 'Input VAT / GST Receivable',
    },
  },
  inventory_merchandise: {
    tt133: '156',
    tt99: '156',
    intlCode: '1200',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Merchandise Inventory',
      uk_gaap: 'Stock - Goods for Resale',
      ifrs_sme: 'Inventories - Merchandise',
    },
  },
  inventory_raw_materials: {
    tt133: '152',
    tt99: '152',
    intlCode: '1210',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Raw Materials Inventory',
      uk_gaap: 'Stock - Raw Materials',
      ifrs_sme: 'Inventories - Raw Materials',
    },
  },
  inventory_wip: {
    tt133: '154',
    tt99: '154',
    intlCode: '1220',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Work in Process Inventory',
      uk_gaap: 'Work in Progress',
      ifrs_sme: 'Inventories - Work in Progress',
    },
  },
  inventory_finished_goods: {
    tt133: '155',
    tt99: '155',
    intlCode: '1230',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Finished Goods Inventory',
      uk_gaap: 'Stock - Finished Goods',
      ifrs_sme: 'Inventories - Finished Goods',
    },
  },
  inventory_provision: {
    tt133: '2294',
    tt99: '2294',
    intlCode: '1290',
    accountClass: 'asset',
    normalSide: 'credit',
    names: {
      us_gaap: 'Inventory Valuation Allowance',
      uk_gaap: 'Provision for Obsolete Stock',
      ifrs_sme: 'Allowance for Inventory Write-Down',
    },
  },
  prepaid_expenses: {
    tt133: '242',
    tt99: '242',
    intlCode: '1300',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Prepaid Expenses',
      uk_gaap: 'Prepayments',
      ifrs_sme: 'Prepaid Expenses',
    },
  },
  security_deposits_paid: {
    tt133: '1386',
    tt99: '244',
    intlCode: '1350',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Security Deposits Paid',
      uk_gaap: 'Deposits Paid',
      ifrs_sme: 'Refundable Deposits Paid',
    },
  },
  fixed_assets: {
    tt133: '211',
    tt99: '211',
    intlCode: '1500',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Property, Plant and Equipment',
      uk_gaap: 'Tangible Fixed Assets',
      ifrs_sme: 'Property, Plant and Equipment',
    },
  },
  accumulated_depreciation: {
    tt133: '214',
    tt99: '214',
    intlCode: '1510',
    accountClass: 'asset',
    normalSide: 'credit',
    names: {
      us_gaap: 'Accumulated Depreciation',
      uk_gaap: 'Accumulated Depreciation',
      ifrs_sme: 'Accumulated Depreciation',
    },
  },
  intangible_assets: {
    tt133: '2113',
    tt99: '213',
    intlCode: '1600',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Intangible Assets',
      uk_gaap: 'Intangible Fixed Assets',
      ifrs_sme: 'Intangible Assets',
    },
  },
  accumulated_amortization: {
    tt133: '2143',
    tt99: '2143',
    intlCode: '1610',
    accountClass: 'asset',
    normalSide: 'credit',
    names: {
      us_gaap: 'Accumulated Amortization',
      uk_gaap: 'Accumulated Amortisation',
      ifrs_sme: 'Accumulated Amortisation',
    },
  },
  construction_in_progress: {
    tt133: '241',
    tt99: '241',
    intlCode: '1700',
    accountClass: 'asset',
    normalSide: 'debit',
    names: {
      us_gaap: 'Construction in Progress',
      uk_gaap: 'Assets Under Construction',
      ifrs_sme: 'Assets Under Construction',
    },
  },
  accounts_payable: {
    tt133: '331',
    tt99: '331',
    intlCode: '2000',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Accounts Payable',
      uk_gaap: 'Trade Creditors',
      ifrs_sme: 'Trade Payables',
    },
  },
  accrued_expenses: {
    tt133: '335',
    tt99: '335',
    intlCode: '2100',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Accrued Expenses',
      uk_gaap: 'Accruals',
      ifrs_sme: 'Accrued Liabilities',
    },
  },
  payroll_payable: {
    tt133: '334',
    tt99: '334',
    intlCode: '2110',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Salaries and Wages Payable',
      uk_gaap: 'Net Wages and Salaries Payable',
      ifrs_sme: 'Employee Benefits Payable',
    },
  },
  social_insurance_payable: {
    tt133: '3383',
    tt99: '3383',
    intlCode: '2120',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Payroll Taxes and Benefits Payable',
      uk_gaap: 'National Insurance and Pension Payable',
      ifrs_sme: 'Social Security Contributions Payable',
    },
  },
  vat_output: {
    tt133: '33311',
    tt99: '33311',
    intlCode: '2200',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Sales Tax Payable',
      uk_gaap: 'Output VAT',
      ifrs_sme: 'Output VAT / GST Payable',
    },
  },
  income_tax_payable: {
    tt133: '3334',
    tt99: '3334',
    intlCode: '2210',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Income Tax Payable',
      uk_gaap: 'Corporation Tax Payable',
      ifrs_sme: 'Current Tax Liabilities',
    },
  },
  withholding_tax_payable: {
    tt133: '3335',
    tt99: '3335',
    intlCode: '2220',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Withholding Tax Payable',
      uk_gaap: 'PAYE and Withholding Tax Payable',
      ifrs_sme: 'Withholding Tax Payable',
    },
  },
  unearned_revenue: {
    tt133: '3387',
    tt99: '3387',
    intlCode: '2300',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Deferred Revenue',
      uk_gaap: 'Deferred Income',
      ifrs_sme: 'Contract Liabilities (Deferred Revenue)',
    },
  },
  security_deposits_received: {
    tt133: '3386',
    tt99: '344',
    intlCode: '2350',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Customer Deposits Held',
      uk_gaap: 'Deposits Received',
      ifrs_sme: 'Refundable Deposits Received',
    },
  },
  other_payables: {
    tt133: '3388',
    tt99: '3388',
    intlCode: '2390',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Other Current Liabilities',
      uk_gaap: 'Other Creditors',
      ifrs_sme: 'Other Payables',
    },
  },
  short_term_loans: {
    tt133: '3411',
    tt99: '3411',
    intlCode: '2400',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Short-Term Debt and Notes Payable',
      uk_gaap: 'Short-Term Borrowings',
      ifrs_sme: 'Current Borrowings',
    },
  },
  long_term_loans: {
    tt133: '341',
    tt99: '341',
    intlCode: '2500',
    accountClass: 'liability',
    normalSide: 'credit',
    names: {
      us_gaap: 'Long-Term Debt',
      uk_gaap: 'Long-Term Borrowings',
      ifrs_sme: 'Non-Current Borrowings',
    },
  },
  owner_equity: {
    tt133: '411',
    tt99: '411',
    intlCode: '3000',
    accountClass: 'equity',
    normalSide: 'credit',
    names: {
      us_gaap: 'Common Stock and Paid-In Capital',
      uk_gaap: 'Called Up Share Capital',
      ifrs_sme: 'Issued Capital',
    },
  },
  retained_earnings: {
    tt133: '421',
    tt99: '421',
    intlCode: '3100',
    accountClass: 'equity',
    normalSide: 'credit',
    names: {
      us_gaap: 'Retained Earnings',
      uk_gaap: 'Profit and Loss Reserve',
      ifrs_sme: 'Retained Earnings',
    },
  },
  current_year_earnings: {
    tt133: '4212',
    tt99: '4212',
    intlCode: '3200',
    accountClass: 'equity',
    normalSide: 'credit',
    names: {
      us_gaap: 'Current Year Earnings',
      uk_gaap: 'Current Year Profit or Loss',
      ifrs_sme: 'Current Period Profit or Loss',
    },
  },
  fx_translation_reserve: {
    tt133: '413',
    tt99: '413',
    intlCode: '3300',
    accountClass: 'equity',
    normalSide: 'credit',
    names: {
      us_gaap: 'Foreign Currency Translation Adjustment',
      uk_gaap: 'Foreign Exchange Translation Reserve',
      ifrs_sme: 'Foreign Currency Translation Reserve',
    },
  },
  operating_revenue: {
    tt133: '511',
    tt99: '511',
    intlCode: '4000',
    accountClass: 'revenue',
    normalSide: 'credit',
    names: {
      us_gaap: 'Operating Revenue',
      uk_gaap: 'Turnover',
      ifrs_sme: 'Revenue',
    },
  },
  sales_deductions: {
    tt133: '511',
    tt99: '521',
    intlCode: '4100',
    accountClass: 'revenue',
    normalSide: 'debit',
    names: {
      us_gaap: 'Sales Returns and Allowances',
      uk_gaap: 'Sales Discounts and Returns',
      ifrs_sme: 'Sales Returns and Discounts',
    },
  },
  other_income: {
    tt133: '711',
    tt99: '711',
    intlCode: '4900',
    accountClass: 'revenue',
    normalSide: 'credit',
    names: {
      us_gaap: 'Other Income',
      uk_gaap: 'Other Operating Income',
      ifrs_sme: 'Other Income',
    },
  },
  cost_of_goods_sold: {
    tt133: '632',
    tt99: '632',
    intlCode: '5000',
    accountClass: 'expense',
    normalSide: 'debit',
    names: {
      us_gaap: 'Cost of Goods Sold',
      uk_gaap: 'Cost of Sales',
      ifrs_sme: 'Cost of Sales',
    },
  },
  selling_expense: {
    tt133: '6421',
    tt99: '641',
    intlCode: '6100',
    accountClass: 'expense',
    normalSide: 'debit',
    names: {
      us_gaap: 'Selling and Marketing Expenses',
      uk_gaap: 'Distribution Costs',
      ifrs_sme: 'Distribution and Selling Expenses',
    },
  },
  admin_expense: {
    tt133: '6422',
    tt99: '642',
    intlCode: '6200',
    accountClass: 'expense',
    normalSide: 'debit',
    names: {
      us_gaap: 'General and Administrative Expenses',
      uk_gaap: 'Administrative Expenses',
      ifrs_sme: 'Administrative Expenses',
    },
  },
  operating_expense: {
    tt133: '642',
    tt99: '642',
    intlCode: '6300',
    accountClass: 'expense',
    normalSide: 'debit',
    names: {
      us_gaap: 'Other Operating Expenses',
      uk_gaap: 'Other Operating Charges',
      ifrs_sme: 'Other Operating Expenses',
    },
  },
  finance_income: {
    tt133: '515',
    tt99: '515',
    intlCode: '7000',
    accountClass: 'revenue',
    normalSide: 'credit',
    names: {
      us_gaap: 'Interest and Finance Income',
      uk_gaap: 'Interest Receivable and Similar Income',
      ifrs_sme: 'Finance Income',
    },
  },
  fx_gain: {
    tt133: '515',
    tt99: '515',
    intlCode: '7050',
    accountClass: 'revenue',
    normalSide: 'credit',
    names: {
      us_gaap: 'Foreign Exchange Gain',
      uk_gaap: 'Foreign Exchange Gain',
      ifrs_sme: 'Foreign Exchange Gain',
    },
  },
  finance_expense: {
    tt133: '635',
    tt99: '635',
    intlCode: '7100',
    accountClass: 'expense',
    normalSide: 'debit',
    names: {
      us_gaap: 'Interest and Finance Expense',
      uk_gaap: 'Interest Payable and Similar Expenses',
      ifrs_sme: 'Finance Costs',
    },
  },
  fx_loss: {
    tt133: '635',
    tt99: '635',
    intlCode: '7150',
    accountClass: 'expense',
    normalSide: 'debit',
    names: {
      us_gaap: 'Foreign Exchange Loss',
      uk_gaap: 'Foreign Exchange Loss',
      ifrs_sme: 'Foreign Exchange Loss',
    },
  },
  other_expense: {
    tt133: '811',
    tt99: '811',
    intlCode: '7900',
    accountClass: 'expense',
    normalSide: 'debit',
    names: {
      us_gaap: 'Other Non-Operating Expenses',
      uk_gaap: 'Other Expenses',
      ifrs_sme: 'Other Expenses',
    },
  },
  income_tax_expense: {
    tt133: '821',
    tt99: '821',
    intlCode: '8000',
    accountClass: 'expense',
    normalSide: 'debit',
    names: {
      us_gaap: 'Income Tax Expense',
      uk_gaap: 'Tax on Profit',
      ifrs_sme: 'Income Tax Expense',
    },
  },
  pnl_summary: {
    tt133: '911',
    tt99: '911',
    intlCode: '8900',
    accountClass: 'equity',
    normalSide: 'credit',
    names: {
      us_gaap: 'Income Summary',
      uk_gaap: 'Profit and Loss Summary',
      ifrs_sme: 'Profit or Loss Summary',
    },
  },
};

/**
 * Returns the canonical account code for a semantic role under the given accounting regime.
 */
export function accountFor(regime: AccountingRegime, role: AccountRole): string {
  const def = ROLE_DEFINITIONS[role];
  if (regime === 'tt133') return def.tt133;
  if (regime === 'tt99') return def.tt99;
  return def.intlCode;
}

/**
 * Returns the account code prefix for matching postings and sub-accounts of a semantic role
 * under the given accounting regime (usable with JS startsWith or SQL LIKE '<prefix>%').
 */
export function accountPrefix(regime: AccountingRegime, role: AccountRole): string {
  return accountFor(regime, role);
}

/**
 * Returns the deterministic 4-digit chart of accounts seed (codes 1000..8999, parentCode: null)
 * for an international accounting standard (us_gaap, uk_gaap, or ifrs_sme).
 */
export function internationalChartSeed(
  regime: InternationalAccountingRegime,
): readonly InternationalChartAccountSeed[] {
  return ACCOUNT_ROLES.map((role) => {
    const def = ROLE_DEFINITIONS[role];
    return {
      role,
      code: def.intlCode,
      name: def.names[regime],
      parentCode: null,
      accountClass: def.accountClass,
      normalSide: def.normalSide,
    };
  });
}
