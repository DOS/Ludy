// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Ly Autopilot Control Center UI (Wave 31-4, Refs #13377).
// Strictly deterministic, zero React/DOM imports, zero JS floating-point money math.
import {
  EXPENSE_CAT_RULE_PRIORITY_MAX,
  EXPENSE_CAT_RULE_PRIORITY_MIN,
  type AccountingRegime,
  type CloseAutopilotBriefOut,
  type CloseAutopilotStep,
  type CloseAutopilotStepKey,
  type CloseAutopilotStepStatus,
  type ExpenseCatRuleOut,
  type FinanceCloseAutopilotPreviewResult,
} from '@ludy/kernel-contract';
import type { AiAvailability } from './ai-availability.ts';

export const AUTOPILOT_INNER_TABS = ['close', 'rules'] as const;
export type AutopilotInnerTab = (typeof AUTOPILOT_INNER_TABS)[number];

export const AUTOPILOT_STEP_LABELS_ORDER: readonly CloseAutopilotStepKey[] = [
  'lock_blockers',
  'bank_reconciliation',
  'uncategorized_expenses',
  'missing_invoices',
  'pending_overhead_allocation',
  'depreciation_allocation',
  'recurring_expenses',
  'vat_offset',
  'cit_proposal',
  'accrual_proposals',
];

export const AUTOPILOT_REGIME_LABELS: Readonly<Record<AccountingRegime, string>> = {
  tt133: 'TT133',
  tt99: 'TT99',
  us_gaap: 'US GAAP',
  uk_gaap: 'UK GAAP',
  ifrs_sme: 'IFRS for SMEs',
};

export function formatAutopilotRegimeLabel(regime: AccountingRegime): string {
  return AUTOPILOT_REGIME_LABELS[regime] ?? regime.toUpperCase();
}

export function canManageAutopilotRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function isPeriodLockedOrClosed(
  preview: Pick<FinanceCloseAutopilotPreviewResult, 'periodLocked' | 'yearClosed'> | null | undefined,
): boolean {
  return Boolean(preview?.periodLocked || preview?.yearClosed);
}

export function isZeroDecimal(raw: string | null | undefined): boolean {
  if (!raw) return true;
  return /^-?0+(?:\.0+)?$/.test(raw.trim());
}

export function stepBadgeVariant(
  status: CloseAutopilotStepStatus,
): 'success' | 'warning' | 'destructive' | 'proposal' | 'outline' {
  switch (status) {
    case 'ready':
      return 'success';
    case 'action_needed':
      return 'warning';
    case 'blocked':
      return 'destructive';
    case 'draft_prepared':
      return 'proposal';
    case 'not_applicable':
      return 'outline';
  }
}

export function sortAutopilotSteps(steps: readonly CloseAutopilotStep[]): CloseAutopilotStep[] {
  const rank = new Map<CloseAutopilotStepKey, number>(
    AUTOPILOT_STEP_LABELS_ORDER.map((key, idx) => [key, idx]),
  );
  return [...steps].sort((a, b) => (rank.get(a.key) ?? 99) - (rank.get(b.key) ?? 99));
}

export interface PartitionedExpenseCatRules {
  pending: ExpenseCatRuleOut[];
  managed: ExpenseCatRuleOut[];
  activeCount: number;
  disabledCount: number;
  rejected: ExpenseCatRuleOut[];
}

export function partitionExpenseCatRules(
  rules: readonly ExpenseCatRuleOut[],
): PartitionedExpenseCatRules {
  const pending: ExpenseCatRuleOut[] = [];
  const managed: ExpenseCatRuleOut[] = [];
  const rejected: ExpenseCatRuleOut[] = [];
  let activeCount = 0;
  let disabledCount = 0;

  for (const rule of rules) {
    if (rule.status === 'pending_approval') {
      pending.push(rule);
    } else if (rule.status === 'active') {
      managed.push(rule);
      activeCount += 1;
    } else if (rule.status === 'disabled') {
      managed.push(rule);
      disabledCount += 1;
    } else if (rule.status === 'rejected') {
      rejected.push(rule);
    }
  }

  const byPriorityThenUpdated = (a: ExpenseCatRuleOut, b: ExpenseCatRuleOut) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.updatedAt.localeCompare(a.updatedAt);
  };

  pending.sort(byPriorityThenUpdated);
  managed.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return byPriorityThenUpdated(a, b);
  });
  rejected.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return {
    pending,
    managed,
    activeCount,
    disabledCount,
    rejected,
  };
}

export interface AutopilotMetricsSummary {
  draftPacksPrepared: number;
  draftEligibleSteps: number;
  openItemsCount: number;
  activeRulesCount: number;
  disabledRulesCount: number;
  pendingCandidatesCount: number;
  autoCategorizedDraftsCount: number | null;
  aiStatus: AiAvailability['status'];
  aiPercentUsed: number | null;
}

export function buildAutopilotMetrics(args: {
  preview: FinanceCloseAutopilotPreviewResult | null | undefined;
  rules: readonly ExpenseCatRuleOut[] | null | undefined;
  autoCategorizedCount?: number | null | undefined;
  aiAvailability: AiAvailability;
}): AutopilotMetricsSummary {
  const partitioned = partitionExpenseCatRules(args.rules ?? []);
  return {
    draftPacksPrepared: args.preview?.summary.pendingApprovalCount ?? 0,
    draftEligibleSteps: args.preview?.summary.draftEligibleCount ?? 0,
    openItemsCount: args.preview?.summary.totalOpenItems ?? 0,
    activeRulesCount: partitioned.activeCount,
    disabledRulesCount: partitioned.disabledCount,
    pendingCandidatesCount: partitioned.pending.length,
    autoCategorizedDraftsCount:
      typeof args.autoCategorizedCount === 'number' && Number.isFinite(args.autoCategorizedCount)
        ? Math.max(0, Math.trunc(args.autoCategorizedCount))
        : null,
    aiStatus: args.aiAvailability.status,
    aiPercentUsed: args.aiAvailability.percent,
  };
}

export type PriorityValidationResult =
  | { ok: true; value: number }
  | { ok: false; error: 'invalid' | 'range' };

export function validateRulePriorityInput(raw: string): PriorityValidationResult {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: 'invalid' };
  const parsed = Number.parseInt(trimmed, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < EXPENSE_CAT_RULE_PRIORITY_MIN ||
    parsed > EXPENSE_CAT_RULE_PRIORITY_MAX
  ) {
    return { ok: false, error: 'range' };
  }
  return { ok: true, value: parsed };
}

export function ruleMatcherDisplay(rule: Pick<ExpenseCatRuleOut, 'matchLabel' | 'normalizedPayee' | 'keyword'>): string {
  const parts: string[] = [];
  if (rule.matchLabel?.trim()) return rule.matchLabel.trim();
  if (rule.normalizedPayee?.trim()) parts.push(rule.normalizedPayee.trim());
  if (rule.keyword?.trim()) parts.push(rule.keyword.trim());
  return parts.join(' + ') || '--';
}

export function resolveAutopilotBriefTone(
  aiState: CloseAutopilotBriefOut['ai'] | undefined,
): 'proposal' | 'success' | 'warning' | 'outline' {
  switch (aiState) {
    case 'used':
      return 'proposal';
    case 'quiet':
      return 'success';
    case 'budget':
    case 'busy':
      return 'warning';
    case 'off':
    case 'failed':
    case undefined:
      return 'outline';
  }
}

export function autopilotStepTargetPath(
  slug: string,
  key: CloseAutopilotStepKey,
  month: string,
): { to: string; search?: Record<string, string>; hash?: string } | null {
  switch (key) {
    case 'bank_reconciliation':
      return { to: `/${slug}/bank`, search: { month } };
    case 'uncategorized_expenses':
    case 'accrual_proposals':
      return { to: `/${slug}/inbox`, search: { status: 'pending' } };
    case 'missing_invoices':
      return { to: `/${slug}/portal-invoices`, search: { period: month } };
    case 'pending_overhead_allocation':
      return { to: `/${slug}/accounting/costing` };
    case 'depreciation_allocation':
      return { to: `/${slug}/fixed-assets` };
    case 'recurring_expenses':
      return { to: `/${slug}/budgets` };
    case 'vat_offset':
      return { to: `/${slug}/vat`, search: { period: month } };
    case 'cit_proposal':
      return { to: `/${slug}/accounting/form-01-tndn` };
    case 'lock_blockers':
      return { to: `/${slug}/ledger` };
  }
}

export function filterRulesByQuery(
  rules: readonly ExpenseCatRuleOut[],
  query: string,
): ExpenseCatRuleOut[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rules];
  return rules.filter((r) => {
    const hay = [
      r.matchLabel ?? '',
      r.normalizedPayee ?? '',
      r.keyword ?? '',
      r.expenseAccountCode,
      r.vatRateCode ?? '',
      r.costObject ?? '',
      r.regime,
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(needle);
  });
}
