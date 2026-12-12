// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side helpers for the Monthly Expense Budgets & Recurring Fixed-Expense Drafts workbench (Wave 65c).
// All monetary values stay canonical decimal strings (never JS number arithmetic); the kernel enforces every rule again.
import {
  RECURRING_EXPENSE_TEMPLATE_LABEL_MAX,
  type ExpenseBudgetCategory,
  type ExpenseBudgetCategoryRow,
  type ExpenseBudgetRegime,
  type RecurringExpenseTemplateView,
  type RecurringExpenseVoucherType,
} from '@ludy/kernel-contract';

export type BudgetStatusFilter = 'all' | 'flagged' | 'over';
export type BudgetsWorkbenchTab = 'budgets' | 'recurring';

export const BUDGETS_WORKBENCH_TABS = ['budgets', 'recurring'] as const;

const MANAGER_ROLES = new Set(['owner', 'admin']);
const DRAFT_REQUESTER_ROLES = new Set(['owner', 'admin', 'member']);

export function isBudgetManagerRole(role: string | null | undefined): boolean {
  return Boolean(role && MANAGER_ROLES.has(role));
}

export function canGenerateRecurringDrafts(role: string | null | undefined): boolean {
  return Boolean(role && DRAFT_REQUESTER_ROLES.has(role));
}

export const DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY: Record<ExpenseBudgetRegime, Record<ExpenseBudgetCategory, string>> = {
  tt133: {
    rent: '6422',
    payroll_bhxh: '64221',
    ads: '6421',
    saas_software: '64227',
    utilities: '64227',
    logistics: '64217',
    office_other: '6422',
  },
  tt99: {
    rent: '6427',
    payroll_bhxh: '6421',
    ads: '641',
    saas_software: '6427',
    utilities: '6427',
    logistics: '6417',
    office_other: '6428',
  },
};

export function defaultCashAccountForVoucherType(voucherType: RecurringExpenseVoucherType): string {
  return voucherType === 'cash_payment' ? '1111' : '1121';
}

export function cashAccountPrefixForVoucherType(voucherType: RecurringExpenseVoucherType): string {
  return voucherType === 'cash_payment' ? '111' : '112';
}

export function recentBudgetMonths(todayIso: string, count = 12): string[] {
  const match = /^(\d{4})-(\d{2})/.exec(todayIso);
  const startYear = match ? Number(match[1]) : 2026;
  const startMonth = match ? Number(match[2]) : 1;
  const result: string[] = [];
  let y = startYear;
  let m = startMonth;
  for (let i = 0; i < count; i += 1) {
    result.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return result;
}

export function filterBudgetRows(
  rows: readonly ExpenseBudgetCategoryRow[],
  filter: BudgetStatusFilter,
): ExpenseBudgetCategoryRow[] {
  if (filter === 'all') return [...rows];
  if (filter === 'over') return rows.filter((row) => row.status === 'over');
  return rows.filter((row) => row.status === 'warning' || row.status === 'over');
}

export function isNegativeDecimal(amount: string): boolean {
  return amount.startsWith('-') && !/^-0(\.0+)?$/.test(amount);
}

// Progress bar width (0..100) for visual utilization bar and aria-valuenow. Never used for money math.
export function clampProgressPercent(percentUsed: string | null): number {
  if (percentUsed === null) return 0;
  const parsed = Number.parseFloat(percentUsed);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  if (parsed >= 100) return 100;
  return Math.round(parsed);
}

const NON_NEGATIVE_BUDGET_RE = /^(0|[1-9]\d{0,14})(\.\d{1,4})?$|^1000000000000000(\.0{1,4})?$/;
const GROUPED_INTEGER_RE = /^(?:\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+)$/;

export function normalizeBudgetAmount(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (trimmed === '') return '';
  if (GROUPED_INTEGER_RE.test(trimmed)) {
    return trimmed.replace(/[ .,]/g, '').replace(/^0+(?=\d)/, '');
  }
  if (/^\d+$/.test(trimmed)) {
    return trimmed.replace(/^0+(?=\d)/, '');
  }
  return trimmed;
}

export function isValidBudgetAmount(raw: string): boolean {
  const normalized = normalizeBudgetAmount(raw);
  return NON_NEGATIVE_BUDGET_RE.test(normalized);
}

export function isValidPositiveAmount(raw: string): boolean {
  const normalized = normalizeBudgetAmount(raw);
  return NON_NEGATIVE_BUDGET_RE.test(normalized) && !/^0+(\.0+)?$/.test(normalized);
}

// Exact BigInt scaled-integer sum for up to 4 fractional digits (matching numeric(20, 4)).
const SCALE = 10000n;

function toScaledBigInt(value: string): bigint {
  const trimmed = value.trim();
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  const paddedFrac = fracPart.slice(0, 4).padEnd(4, '0');
  const scaled = BigInt(intPart || '0') * SCALE + BigInt(paddedFrac || '0');
  return negative ? -scaled : scaled;
}

export function sumDecimalStrings(values: readonly string[]): string {
  let total = 0n;
  for (const v of values) {
    if (!v || !/^-?\d+(\.\d+)?$/.test(v.trim())) continue;
    total += toScaledBigInt(v);
  }
  const negative = total < 0n;
  const abs = negative ? -total : total;
  const intPart = abs / SCALE;
  const fracPart = abs % SCALE;
  const sign = negative ? '-' : '';
  if (fracPart === 0n) return `${sign}${intPart.toString()}`;
  const fracStr = fracPart.toString().padStart(4, '0').replace(/0+$/, '');
  return `${sign}${intPart.toString()}.${fracStr}`;
}

export interface RecurringTemplateDraft {
  label: string;
  category: ExpenseBudgetCategory;
  voucherType: RecurringExpenseVoucherType;
  amount: string;
  partyId: string;
  expenseAccount: string;
  cashAccount: string;
  dayOfMonth: string;
  active: boolean;
}

export type RecurringTemplateDraftError =
  | 'label'
  | 'amount'
  | 'expenseAccount'
  | 'cashAccount'
  | 'partyId'
  | 'dayOfMonth';

export function blankRecurringTemplateDraft(regime: ExpenseBudgetRegime): RecurringTemplateDraft {
  return {
    label: '',
    category: 'rent',
    voucherType: 'bank_debit',
    amount: '',
    partyId: '',
    expenseAccount: DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY[regime].rent,
    cashAccount: defaultCashAccountForVoucherType('bank_debit'),
    dayOfMonth: '5',
    active: true,
  };
}

export function draftFromRecurringTemplate(item: RecurringExpenseTemplateView): RecurringTemplateDraft {
  return {
    label: item.label,
    category: item.category,
    voucherType: item.voucherType,
    amount: item.amount,
    partyId: item.partyId ?? '',
    expenseAccount: item.expenseAccount,
    cashAccount: item.cashAccount,
    dayOfMonth: String(item.dayOfMonth),
    active: item.active,
  };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateRecurringTemplateDraft(
  draft: RecurringTemplateDraft,
): Partial<Record<RecurringTemplateDraftError, true>> {
  const errors: Partial<Record<RecurringTemplateDraftError, true>> = {};
  const label = draft.label.trim();
  if (label.length === 0 || label.length > RECURRING_EXPENSE_TEMPLATE_LABEL_MAX || hasControlChar(label)) {
    errors.label = true;
  }
  if (!isValidPositiveAmount(draft.amount)) {
    errors.amount = true;
  }
  const expenseAccount = draft.expenseAccount.trim();
  if (expenseAccount.length === 0 || expenseAccount.length > 20 || hasControlChar(expenseAccount)) {
    errors.expenseAccount = true;
  }
  const cashAccount = draft.cashAccount.trim();
  const expectedPrefix = cashAccountPrefixForVoucherType(draft.voucherType);
  if (
    cashAccount.length === 0 ||
    cashAccount.length > 20 ||
    hasControlChar(cashAccount) ||
    !cashAccount.startsWith(expectedPrefix)
  ) {
    errors.cashAccount = true;
  }
  if (expenseAccount.startsWith('331') && draft.partyId.trim() === '') {
    errors.partyId = true;
  }
  const day = Number.parseInt(draft.dayOfMonth.trim(), 10);
  if (!/^\d{1,2}$/.test(draft.dayOfMonth.trim()) || !Number.isInteger(day) || day < 1 || day > 31) {
    errors.dayOfMonth = true;
  }
  return errors;
}

export function eligibleTemplatesForDraftGeneration(
  templates: readonly RecurringExpenseTemplateView[],
): RecurringExpenseTemplateView[] {
  return templates.filter(
    (item) =>
      item.active &&
      (item.generationStatus === 'not_generated' || item.generationStatus === 'rejected'),
  );
}
