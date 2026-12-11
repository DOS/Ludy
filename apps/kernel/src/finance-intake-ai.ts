// SPDX-License-Identifier: AGPL-3.0-only
// API-side Tier 2 Ly AI fallback orchestration for universal multi-file intake (Wave 66a, issue #7989, Refs #7895).
// Runs strictly OUTSIDE any DB transaction, rate-limited by DraftBudget, and scoped by inFinance's withAiScope.
// Never parses XML/HTML (T12) and never writes tenant tables directly (writes go through finance.intake.item_apply_ai).
import type { InboxReader, IntakeClassifyResult } from '@ludy/agent';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface IntakeClassifyAi {
  reader: Pick<InboxReader, 'classifyIntakeDocument'> | null;
  budget: DraftBudget;
}

export function intakeClassifyAi(reader: IntakeClassifyAi['reader'], budget: DraftBudget): IntakeClassifyAi {
  return { reader, budget };
}

export async function runIntakeTier2Ai(
  ai: IntakeClassifyAi,
  orgId: string,
  userId: string,
  input: {
    filename: string;
    contentType: string;
    extractedHeaders?: readonly string[] | undefined;
    extractedSnippet?: string | undefined;
    ownTaxCodes?: readonly string[] | undefined;
    language: 'vi' | 'en';
  },
): Promise<IntakeClassifyResult> {
  if (!ai.reader) {
    return { aiStatus: 'off', targetKind: null, direction: null, confidenceTier: 'low', reason: null };
  }
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return { aiStatus: 'budget_exceeded', targetKind: null, direction: null, confidenceTier: 'low', reason: null };
  }
  try {
    return await ai.reader.classifyIntakeDocument({
      filename: input.filename,
      contentType: input.contentType,
      ...(input.extractedHeaders ? { extractedHeaders: input.extractedHeaders } : {}),
      ...(input.extractedSnippet ? { extractedSnippet: input.extractedSnippet } : {}),
      ...(input.ownTaxCodes ? { ownTaxCodes: input.ownTaxCodes } : {}),
      language: input.language,
    });
  } finally {
    ticket.release();
  }
}
