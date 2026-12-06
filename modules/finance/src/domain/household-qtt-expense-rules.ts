// SPDX-License-Identifier: AGPL-3.0-only
// Decree 68/2026/ND-CP Art. 6.1-6.2 expense deductibility rules for the household income-method annual PIT finalization 02/CNKD-TNCN-QTT (#6782).
// Pure and deterministic over ledger expense lines (TT133 classes 6 and 8), using decimal.js for all money comparisons and sums.
import {
  HOUSEHOLD_EXPENSE_GROUPS,
  type HouseholdQttExpenseDecision,
  type HouseholdQttExpenseFlagReason,
  type HouseholdQttExpenseStatus,
  type HouseholdQttFlaggedExpense,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';

type Group = (typeof HOUSEHOLD_EXPENSE_GROUPS)[number];

// Decree 68/2026/ND-CP Art. 6.1: a single payment/expense of 5,000,000 VND or more requires non-cash payment.
export const HOUSEHOLD_CASH_LIMIT_VND = '5000000';

export interface QttExpenseCandidate {
  entryId: string;
  lineNo: number;
  date: string;
  accountCode: string;
  group: Group | null;
  reference: string | null;
  description: string;
  memo: string | null;
  // Positive net debit (debit - credit > 0), decimal string.
  amount: string;
  hasDocument: boolean;
  paidInCash: boolean;
  hasPitCounterparty: boolean;
  hasCompulsoryInsuranceCounterparty: boolean;
  hasWagesCounterparty: boolean;
}

export interface QttExpenseOverrideRecord {
  decision: HouseholdQttExpenseDecision;
  note: string | null;
  decidedAt: string;
}

export interface QttExpenseRuleOptions {
  representativeName?: string | null;
}

const NO_DOCUMENT_TEXT_RE = /không\s+(?:có\s+)?(?:hóa\s+đơn|chứng\s+từ)|thiếu\s+(?:hóa\s+đơn|chứng\s+từ)|\bno\s+(?:invoice|document|receipt)s?\b/i;

const COMPULSORY_INSURANCE_RE =
  /bảo\s+hiểm\s+(?:bắt\s+buộc|xã\s+hội|y\s+tế|thất\s+nghiệp)|\b(?:bhxh|bhyt|bhtn)\b|\b(?:compulsory|social|health|unemployment)\s+insurance\b/i;

const WAGE_TERM_RE = /tiền\s+lương|tiền\s+công|\blương\b|thù\s+lao|phụ\s+cấp|\b(?:wage|wages|salary|salaries|payroll|remuneration)\b/i;

const OWNER_FAMILY_RE =
  /chủ\s+hộ|chủ\s+cơ\s+sở|cá\s+nhân\s+kinh\s+doanh|người\s+nhà|thành\s+viên\s+gia\s+đình|gia\s+đình|\b(?:vợ|chồng|con\s+cái)\b|\b(?:owner|proprietor|family\s+member|family|spouse)\b/i;

const FINES_RE =
  /tiền\s+phạt|phạt\s+(?:vi\s+phạm|hành\s+chính|chậm\s+nộp|thuế)|tiền\s+chậm\s+nộp|vi\s+phạm\s+hành\s+chính|truy\s+thu\s+thuế|\b(?:administrative\s+fine|tax\s+penalty|late\s+payment\s+penalty|penalties|penalty|fines?)\b/i;

const PERSONAL_EXPENSE_RE =
  /chi\s+(?:tiêu\s+|phí\s+)?(?:cá\s+nhân|gia\s+đình)|sinh\s+hoạt\s+gia\s+đình|tiêu\s+dùng\s+cá\s+nhân|việc\s+riêng|không\s+phục\s+vụ\s+(?:sản\s+xuất\s+)?kinh\s+doanh|ngoài\s+hoạt\s+động\s+kinh\s+doanh|\b(?:personal|family|private)\s+(?:expense|expenses|cost|costs|spending)\b|\bnon-?business\b/i;

const EMPLOYEE_PIT_RE = /thuế\s+(?:tncn|thu\s+nhập\s+cá\s+nhân)\s+(?:nhân\s+viên|người\s+lao\s+động)|khấu\s+trừ\s+thuế\s+tncn\s+(?:nhân\s+viên|người\s+lao\s+động)|\b(?:employee|staff)\s+pit\b/i;

const HOUSEHOLD_PIT_RE = /thuế\s+(?:tncn|thu\s+nhập\s+cá\s+nhân)|\b(?:household|owner)\s+pit\b|\bpersonal\s+income\s+tax\b/i;

function normalizeText(value: string): string {
  return value.normalize('NFC').trim();
}

function matchesRepresentativeName(text: string, representativeName: string | null | undefined): boolean {
  if (!representativeName) return false;
  const normalized = normalizeText(representativeName).toLowerCase();
  if (normalized.length < 3) return false;
  return text.toLowerCase().includes(normalized);
}

export function statusFromDecision(decision: HouseholdQttExpenseDecision | null): HouseholdQttExpenseStatus {
  if (decision === 'confirm_exclude') return 'confirmed_excluded';
  if (decision === 'override_deductible') return 'overridden_deductible';
  return 'excluded';
}

export function overrideKey(entryId: string, lineNo: number): string {
  return `${entryId}:${lineNo}`;
}

/**
 * Evaluates a single positive class 6/8 expense line against Decree 68/2026/ND-CP Art. 6.1-6.2.
 * Returns all matching non-deductible reason codes in deterministic priority order (empty when deductible).
 */
export function evaluateQttExpenseLine(candidate: QttExpenseCandidate, options?: QttExpenseRuleOptions): HouseholdQttExpenseFlagReason[] {
  const amount = money(candidate.amount);
  if (amount.lte(0)) return [];

  const text = normalizeText([candidate.description, candidate.memo ?? ''].filter(Boolean).join(' '));
  const reasons: HouseholdQttExpenseFlagReason[] = [];

  // 1. Household's own PIT (Decree 68 Art. 6.2). Employee PIT withheld on behalf of staff is not the household's own PIT.
  if (!EMPLOYEE_PIT_RE.test(text) && (candidate.hasPitCounterparty || HOUSEHOLD_PIT_RE.test(text))) {
    reasons.push('household_pit');
  }

  // 2. Administrative penalties / tax fines / late-payment penalties (Decree 68 Art. 6.2).
  if (FINES_RE.test(text)) {
    reasons.push('fines');
  }

  // 3. Personal and family non-business expenses (Decree 68 Art. 6.2).
  if (PERSONAL_EXPENSE_RE.test(text)) {
    reasons.push('personal_expense');
  }

  // 4. Wages/salary of owner and family members, EXCEPT their compulsory insurance contributions (Decree 68 Art. 6.2).
  const isCompulsoryInsurance = candidate.hasCompulsoryInsuranceCounterparty || COMPULSORY_INSURANCE_RE.test(text);
  if (!isCompulsoryInsurance) {
    const isWage = candidate.hasWagesCounterparty || candidate.group === 'wages_insurance' || WAGE_TERM_RE.test(text);
    const isOwnerOrFamily = OWNER_FAMILY_RE.test(text) || matchesRepresentativeName(text, options?.representativeName);
    if (isWage && isOwnerOrFamily) {
      reasons.push('owner_family_wages');
    }
  }

  // 5. Single payment/expense >= 5,000,000 VND paid in cash (Decree 68 Art. 6.1).
  if (candidate.paidInCash && amount.gte(money(HOUSEHOLD_CASH_LIMIT_VND))) {
    reasons.push('cash_over_5m');
  }

  // 6. Expense with no supporting invoice or document (Decree 68 Art. 6.1).
  if (!candidate.hasDocument || NO_DOCUMENT_TEXT_RE.test(text)) {
    reasons.push('no_document');
  }

  return reasons;
}

export interface QttExpenseEvaluation {
  flaggedExpenses: HouseholdQttFlaggedExpense[];
  excludedByGroup: Record<Group, string>;
  excludedUnmapped: string;
  excludedExpensesTotal: string;
}

export function applyQttExpenseRules(
  candidates: readonly QttExpenseCandidate[],
  overrides: ReadonlyMap<string, QttExpenseOverrideRecord>,
  options?: QttExpenseRuleOptions,
): QttExpenseEvaluation {
  const excludedByGroup = Object.fromEntries(HOUSEHOLD_EXPENSE_GROUPS.map((g) => [g, money(0)])) as Record<Group, ReturnType<typeof money>>;
  let excludedUnmapped = money(0);
  let excludedTotal = money(0);
  const flaggedExpenses: HouseholdQttFlaggedExpense[] = [];

  for (const candidate of candidates) {
    const reasons = evaluateQttExpenseLine(candidate, options);
    if (reasons.length === 0) continue;

    const override = overrides.get(overrideKey(candidate.entryId, candidate.lineNo)) ?? null;
    const status = statusFromDecision(override?.decision ?? null);
    const amount = money(candidate.amount);

    if (status !== 'overridden_deductible') {
      excludedTotal = excludedTotal.plus(amount);
      if (candidate.group !== null) {
        excludedByGroup[candidate.group] = excludedByGroup[candidate.group].plus(amount);
      } else {
        excludedUnmapped = excludedUnmapped.plus(amount);
      }
    }

    flaggedExpenses.push({
      entryId: candidate.entryId,
      lineNo: candidate.lineNo,
      date: candidate.date,
      accountCode: candidate.accountCode,
      group: candidate.group,
      reference: candidate.reference,
      description: candidate.description,
      amount: toMoney(amount),
      reason: reasons[0]!,
      reasons,
      status,
      note: override?.note ?? null,
      decidedAt: override?.decidedAt ?? null,
    });
  }

  return {
    flaggedExpenses,
    excludedByGroup: Object.fromEntries(HOUSEHOLD_EXPENSE_GROUPS.map((g) => [g, toMoney(excludedByGroup[g])])) as Record<Group, string>,
    excludedUnmapped: toMoney(excludedUnmapped),
    excludedExpensesTotal: toMoney(excludedTotal),
  };
}
