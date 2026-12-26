// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestration for AI-drafted opening invoice breakdown (#6907, Refs #6898).
// finance.opening_invoice.draft_source runs in a short read-only transaction to load the opening line facts;
// the metered LLM call and deterministic decimal.js validation then run here strictly OUTSIDE any DB transaction,
// rate-limited by DraftBudget and scoped by inFinance's withAiScope. Never writes to the opening invoice table.
import { validateOpeningInvoiceDraftCandidates, type InboxReader } from '@ludy/agent';
import {
  zOpeningInvoiceDraftFromStatementResult,
  type OpeningInvoiceDraftFromStatementResult,
  type OpeningInvoiceDraftSource,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface OpeningInvoiceDraftAi {
  reader: Pick<InboxReader, 'openingInvoiceDraft'> | null;
  budget: DraftBudget;
}

export function openingInvoiceDraftAi(reader: OpeningInvoiceDraftAi['reader'], budget: DraftBudget): OpeningInvoiceDraftAi {
  return { reader, budget };
}

export async function draftOpeningInvoices(
  ai: OpeningInvoiceDraftAi,
  orgId: string,
  userId: string,
  source: OpeningInvoiceDraftSource,
  statementText: string,
): Promise<OpeningInvoiceDraftFromStatementResult> {
  if (!ai.reader) {
    return zOpeningInvoiceDraftFromStatementResult.parse({
      ...source,
      aiStatus: 'off',
      draftRows: [],
      draftTotal: '0',
      warnings: [{ code: 'ai_off' }],
    });
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return zOpeningInvoiceDraftFromStatementResult.parse({
      ...source,
      aiStatus: 'failed',
      draftRows: [],
      draftTotal: '0',
      warnings: [{ code: 'ai_failed', detail: 'rate_limited' }],
    });
  }

  try {
    const raw = await ai.reader.openingInvoiceDraft({
      statementText,
      accountCode: source.accountCode,
      partyName: source.partyName,
      openingDate: source.openingDate,
      lineAmount: source.lineAmount,
      ...(source.bookCurrency !== undefined ? { bookCurrency: source.bookCurrency } : {}),
      ...(source.side !== undefined ? { side: source.side } : {}),
    });

    if (raw.aiStatus === 'off') {
      return zOpeningInvoiceDraftFromStatementResult.parse({
        ...source,
        aiStatus: 'off',
        draftRows: [],
        draftTotal: '0',
        warnings: [{ code: 'ai_off' }],
      });
    }

    if (raw.aiStatus === 'budget_exceeded') {
      return zOpeningInvoiceDraftFromStatementResult.parse({
        ...source,
        aiStatus: 'budget_exceeded',
        draftRows: [],
        draftTotal: '0',
        warnings: [{ code: 'budget_exceeded' }],
      });
    }

    if (raw.aiStatus === 'failed') {
      return zOpeningInvoiceDraftFromStatementResult.parse({
        ...source,
        aiStatus: 'failed',
        draftRows: [],
        draftTotal: '0',
        warnings: [{ code: raw.parseError ? 'parse_failed' : 'ai_failed' }],
      });
    }

    const validated = validateOpeningInvoiceDraftCandidates(
      raw.candidates,
      source.openingDate,
      source.lineAmount,
      source.bookCurrency,
    );
    return zOpeningInvoiceDraftFromStatementResult.parse({
      ...source,
      aiStatus: 'ok',
      draftRows: validated.draftRows,
      draftTotal: validated.draftTotal,
      warnings: validated.warnings,
    });
  } finally {
    ticket.release();
  }
}
