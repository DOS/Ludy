// SPDX-License-Identifier: AGPL-3.0-only
// API-side metered AI column-mapping suggestion for preview-first CSV/XLSX manual cash-forecast schedule imports (#13683).
// Mirrors finance-marketplace-columns-ai.ts: receives only column headers and masked sample shapes (digits -> '9', letters -> 'a', capped at 16 chars),
// runs outside any DB transaction through the AI budget meter (`finance.cash_forecast_columns`), caches answers by facts in memory, and never throws or writes to DB.
// When AI is off, busy, over budget, refused, or fails, returns a clean state code so the client stays on its deterministic manual column picker.
import {
  AiBudgetExhaustedError,
  cashForecastColumnsFactsText,
  cashForecastColumnsHaveNews,
  type CashForecastColumnsFacts,
  type InboxReader,
} from '@ludy/agent';
import type {
  CashForecastImportColumn,
  CashForecastImportColumnAssignment,
  CashForecastImportColumnsProposal,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CashForecastColumnsAi {
  reader: Pick<InboxReader, 'cashForecastColumns'> | null;
  budget: DraftBudget;
  kept: Map<string, { assignments: readonly CashForecastImportColumnAssignment[] | null; at: number }>;
}

export const CASH_FORECAST_COLUMNS_KEEP_MS = 30 * 60 * 1000;
export const CASH_FORECAST_COLUMNS_REFUSED_KEEP_MS = 5 * 60 * 1000;
export const CASH_FORECAST_COLUMNS_KEEP_MAX = 200;

export function cashForecastColumnsAi(reader: CashForecastColumnsAi['reader'], budget: DraftBudget): CashForecastColumnsAi {
  return { reader, budget, kept: new Map() };
}

export async function proposeCashForecastColumns(
  ai: CashForecastColumnsAi,
  orgId: string,
  userId: string,
  columns: readonly CashForecastImportColumn[],
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<CashForecastImportColumnsProposal> {
  const answer = (
    state: CashForecastImportColumnsProposal['ai'],
    assignments: CashForecastImportColumnsProposal['assignments'] = [],
  ): CashForecastImportColumnsProposal => ({ ai: state, assignments });
  const told: CashForecastColumnsFacts = { language, columns };
  if (!cashForecastColumnsHaveNews(told)) return answer('none');
  if (!ai.reader) return answer('off');
  const key = `${orgId}\n${language}\n${cashForecastColumnsFactsText(told)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < (hit.assignments === null ? CASH_FORECAST_COLUMNS_REFUSED_KEEP_MS : CASH_FORECAST_COLUMNS_KEEP_MS)) {
    return hit.assignments === null ? answer('failed') : answer('used', [...hit.assignments]);
  }
  const remember = (assignments: readonly CashForecastImportColumnAssignment[] | null) => {
    if (ai.kept.size >= CASH_FORECAST_COLUMNS_KEEP_MAX) ai.kept.delete(ai.kept.keys().next().value as string);
    ai.kept.set(key, { assignments, at: now() });
  };
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.cashForecastColumns(told);
    if (result.kind === 'none') {
      console.error(`[finance-cash-forecast-columns-ai] proposal refused: ${result.code}`);
      remember(null);
      return answer('failed');
    }
    remember(result.assignments);
    return answer('used', result.assignments);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[finance-cash-forecast-columns-ai] proposal failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
