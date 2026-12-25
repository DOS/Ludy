// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestration for Ly's staff advance settlement proposal (#6927, Refs #6916).
// finance.advance.settle_candidates runs in a short read-only transaction to load the open advance balance and
// eligible purchase documents; the metered LLM call and deterministic decimal.js validation then run here
// strictly OUTSIDE any DB transaction, rate-limited by DraftBudget and scoped by inFinance's withAiScope.
// Never writes to any ledger or document table: human approval happens via the journal voucher flow.
import { validateAdvanceSettleProposal, type InboxReader } from '@ludy/agent';
import {
  isInternationalRegime,
  zAdvanceSettleProposal,
  type AccountingRegime,
  type AdvanceSettleCandidates,
  type AdvanceSettleProposal,
} from '@ludy/kernel-contract';
import { accountFor } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface AdvanceSettleAi {
  reader: Pick<InboxReader, 'advanceSettleProposal'> | null;
  budget: DraftBudget;
}

export function advanceSettleAi(reader: AdvanceSettleAi['reader'], budget: DraftBudget): AdvanceSettleAi {
  return { reader, budget };
}

export async function proposeAdvanceSettle(
  ai: AdvanceSettleAi,
  orgId: string,
  userId: string,
  source: AdvanceSettleCandidates,
  language: 'vi' | 'en',
  currency: string = 'VND',
  regime?: AccountingRegime,
  // The regime the candidates were read in. A Global org with no books row still reads the Vietnam chart, so no code is named then.
  chartRegime: AccountingRegime | undefined = regime,
): Promise<AdvanceSettleProposal> {
  // The codes the note may cite, from the one account map (141 and 331 on Vietnam books, 1130 and 2000 on an international chart).
  const codes =
    regime && chartRegime && isInternationalRegime(regime) === isInternationalRegime(chartRegime)
      ? { advanceAccountCode: accountFor(chartRegime, 'employee_advances'), payableAccountCode: accountFor(chartRegime, 'accounts_payable') }
      : {};
  const books = regime ? { regime, ...codes } : {};
  if (source.candidates.length === 0) {
    return zAdvanceSettleProposal.parse({
      ...source,
      aiStatus: ai.reader ? 'ok' : 'off',
      selectedIds: [],
      proposedTotal: '0',
      note: null,
      warnings: ai.reader ? [] : [{ code: 'ai_off' }],
    });
  }

  if (!ai.reader) {
    return zAdvanceSettleProposal.parse({
      ...source,
      aiStatus: 'off',
      selectedIds: [],
      proposedTotal: '0',
      note: null,
      warnings: [{ code: 'ai_off' }],
    });
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return zAdvanceSettleProposal.parse({
      ...source,
      aiStatus: 'failed',
      selectedIds: [],
      proposedTotal: '0',
      note: null,
      warnings: [{ code: 'ai_failed', detail: 'rate_limited' }],
    });
  }

  try {
    const raw = await ai.reader.advanceSettleProposal({
      partyName: source.partyName,
      openBalance: source.openBalance,
      oldestDate: source.oldestDate,
      ...(currency !== 'VND' ? { currency } : {}),
      ...books,
      language,
      candidates: source.candidates.map((c) => ({
        documentId: c.documentId,
        invoiceSeries: c.invoiceSeries,
        invoiceNumber: c.invoiceNumber,
        invoiceDate: c.invoiceDate,
        supplierName: c.supplierName,
        total: c.total,
        matchReason: c.matchReason,
        summary: c.summary,
      })),
    });

    if (raw.aiStatus === 'off') {
      return zAdvanceSettleProposal.parse({
        ...source,
        aiStatus: 'off',
        selectedIds: [],
        proposedTotal: '0',
        note: null,
        warnings: [{ code: 'ai_off' }],
      });
    }

    if (raw.aiStatus === 'budget_exceeded') {
      return zAdvanceSettleProposal.parse({
        ...source,
        aiStatus: 'budget_exceeded',
        selectedIds: [],
        proposedTotal: '0',
        note: null,
        warnings: [{ code: 'budget_exceeded' }],
      });
    }

    if (raw.aiStatus === 'failed') {
      return zAdvanceSettleProposal.parse({
        ...source,
        aiStatus: 'failed',
        selectedIds: [],
        proposedTotal: '0',
        note: null,
        warnings: [{ code: raw.parseError ? 'parse_failed' : 'ai_failed' }],
      });
    }

    const validated = validateAdvanceSettleProposal(
      source.candidates,
      raw.selectedIds,
      raw.note,
      source.openBalance,
      currency,
      { ...books, language },
    );
    return zAdvanceSettleProposal.parse({
      ...source,
      aiStatus: 'ok',
      selectedIds: validated.selectedIds,
      proposedTotal: validated.proposedTotal,
      note: validated.note,
      warnings: validated.warnings,
    });
  } finally {
    ticket.release();
  }
}
