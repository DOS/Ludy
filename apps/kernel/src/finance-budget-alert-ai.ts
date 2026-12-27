// SPDX-License-Identifier: AGPL-3.0-only
// Ly's monthly expense budget alert commentary on the API side (`finance.budget_alert`, Wave 65b; Refs #7892,
// plan docs/plan/expense-budgets-and-recurring-vouchers.md). Runs strictly outside any DB transaction from the
// deterministic aggregate facts computed by finance.expense_budgets.get (zero PII, zero party names, zero template labels).
// Every model call is metered under withAiScope. When AI is unconfigured, budget-exhausted, rate-limited, or refused by
// the output guard, returns a 100% deterministic fallbackText so the core screen works completely without AI.
import {
  AiBudgetExhaustedError,
  budgetAlertFactsText,
  budgetAlertFallbackText,
  budgetAlertQuiet,
  type BudgetAlertFacts,
  type InboxReader,
} from '@ludy/agent';
import type { BudgetAlertExplanation, FinanceExpenseBudgets } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface BudgetAlertAi {
  reader: Pick<InboxReader, 'budgetAlertSentence'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string | null; at: number; ttl: number }>;
}

export const BUDGET_ALERT_KEEP_MS = 30 * 60 * 1000;
export const BUDGET_ALERT_FAILED_KEEP_MS = 5 * 60 * 1000;
export const BUDGET_ALERT_KEEP_MAX = 200;

export function budgetAlertAi(reader: BudgetAlertAi['reader'], budget: DraftBudget): BudgetAlertAi {
  return { reader, budget, kept: new Map() };
}

// The org's book currency and the regime it reads its books in. A Global org with no books row of its own is reported as tt133
// by the budgets read, so the regime given here wins over it.
export interface BudgetAlertBooks {
  currency?: string | undefined;
  regime?: BudgetAlertFacts['regime'] | undefined;
}

export function budgetAlertFacts(budgets: FinanceExpenseBudgets, language: 'vi' | 'en', books: BudgetAlertBooks = {}): BudgetAlertFacts {
  return {
    language,
    month: budgets.month,
    regime: books.regime ?? budgets.regime,
    ...(books.currency !== undefined ? { currency: books.currency } : {}),
    totalBudget: budgets.kpis.totalBudget,
    totalActual: budgets.kpis.totalActual,
    flaggedCategories: budgets.categories
      .filter((row): row is typeof row & { status: 'warning' | 'over' } => row.status === 'warning' || row.status === 'over')
      .map((row) => ({
        category: row.category,
        status: row.status,
        percentUsed: row.percentUsed,
        remaining: row.remaining,
        ...(row.warningPct !== undefined ? { warningPct: row.warningPct } : {}),
      })),
  };
}

export async function explainBudgetAlert(
  ai: BudgetAlertAi,
  orgId: string,
  userId: string,
  budgets: FinanceExpenseBudgets,
  language: 'vi' | 'en',
  now: () => number = Date.now,
  books: BudgetAlertBooks = {},
): Promise<BudgetAlertExplanation> {
  const facts = budgetAlertFacts(budgets, language, books);
  const fallbackText = budgetAlertFallbackText(facts);
  const answer = (state: BudgetAlertExplanation['ai'], text: string | null = null): BudgetAlertExplanation => ({
    ai: state,
    text,
    fallbackText,
  });

  if (budgetAlertQuiet(facts)) return answer('quiet', null);
  if (!ai.reader) return answer('off', null);

  const key = `${orgId}\n${budgets.legalEntityId}\n${language}\n${budgetAlertFactsText(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < hit.ttl) {
    return hit.text === null ? answer('failed', null) : answer('used', hit.text);
  }

  const keep = (text: string | null, ttl: number) => {
    if (ai.kept.size >= BUDGET_ALERT_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { text, at: now(), ttl });
  };

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy', null);
  try {
    const result = await ai.reader.budgetAlertSentence(facts);
    if (result.kind === 'none') {
      console.error(`[finance-budget-alert-ai] note refused: ${result.code}`);
      keep(null, BUDGET_ALERT_KEEP_MS);
      return answer('failed', null);
    }
    keep(result.text, BUDGET_ALERT_KEEP_MS);
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget', null);
    console.error('[finance-budget-alert-ai] note failed', error instanceof Error ? error.name : typeof error);
    keep(null, BUDGET_ALERT_FAILED_KEEP_MS);
    return answer('failed', null);
  } finally {
    ticket.release();
  }
}
