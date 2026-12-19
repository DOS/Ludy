// SPDX-License-Identifier: AGPL-3.0-only
// Ly's PII-free review assistant wrapper for Finance Document Requests (`finance.document_request_assist`,
// Wave 6A-1; Refs #10430, #10429). Runs strictly outside any DB transaction from aggregate-only match-candidate
// facts (zero PII). Budget-metered via withAiScope; falls back 100% deterministically when AI is off/busy/exhausted.
import {
  AiBudgetExhaustedError,
  documentRequestAssistFactsText,
  documentRequestAssistFallbackText,
  documentRequestAssistQuiet,
  type DocumentRequestAssistFacts,
  type InboxReader,
} from '@ludy/agent';
import type { DocumentRequestAssistExplanation, DocumentRequestMatchCandidatesResult } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface DocumentRequestAssistAi {
  reader: Pick<InboxReader, 'documentRequestAssist'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string | null; at: number; ttl: number }>;
}

export const DOCUMENT_REQUEST_ASSIST_KEEP_MS = 15 * 60 * 1000;
export const DOCUMENT_REQUEST_ASSIST_FAILED_KEEP_MS = 5 * 60 * 1000;
export const DOCUMENT_REQUEST_ASSIST_KEEP_MAX = 200;

export function documentRequestAssistAi(
  reader: DocumentRequestAssistAi['reader'],
  budget: DraftBudget,
): DocumentRequestAssistAi {
  return { reader, budget, kept: new Map() };
}

export function documentRequestAssistFacts(
  result: DocumentRequestMatchCandidatesResult,
  language: 'vi' | 'en',
): DocumentRequestAssistFacts {
  let openItemCount = 0;
  let receivedPendingReviewCount = 0;
  let exactMatchCount = 0;
  let nearVarianceMatchCount = 0;
  let ambiguousItemCount = 0;

  for (const item of result.items) {
    if (item.itemStatus === 'pending' || item.itemStatus === 'received') {
      openItemCount += 1;
      if (item.receivedCount > 0 || result.generalFiles.length > 0) {
        receivedPendingReviewCount += 1;
      }
      if (item.candidates.length > 1) {
        ambiguousItemCount += 1;
      }
      const top = item.candidates[0];
      if (top?.amountMatch === 'exact') exactMatchCount += 1;
      else if (top?.amountMatch === 'near') nearVarianceMatchCount += 1;
    }
  }

  return {
    language,
    openItemCount,
    receivedPendingReviewCount,
    generalUploadCount: result.generalFiles.length,
    exactMatchCount,
    nearVarianceMatchCount,
    ambiguousItemCount,
    overdue: result.overdue,
  };
}

export async function explainDocumentRequestAssist(
  ai: DocumentRequestAssistAi,
  orgId: string,
  userId: string,
  result: DocumentRequestMatchCandidatesResult,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<DocumentRequestAssistExplanation> {
  const facts = documentRequestAssistFacts(result, language);
  const fallbackText = documentRequestAssistFallbackText(facts);
  const answer = (
    state: DocumentRequestAssistExplanation['ai'],
    text: string | null = null,
  ): DocumentRequestAssistExplanation => ({
    ai: state,
    text,
    fallbackText,
  });

  if (documentRequestAssistQuiet(facts)) return answer('quiet', null);
  if (!ai.reader) return answer('off', null);

  const key = `${orgId}\n${result.requestId}\n${language}\n${documentRequestAssistFactsText(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < hit.ttl) {
    return hit.text === null ? answer('failed', null) : answer('used', hit.text);
  }

  const keep = (text: string | null, ttl: number) => {
    if (ai.kept.size >= DOCUMENT_REQUEST_ASSIST_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { text, at: now(), ttl });
  };

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy', null);
  try {
    const out = await ai.reader.documentRequestAssist(facts);
    if (out.kind === 'none') {
      console.error(`[finance-document-request-ai] note refused: ${out.code}`);
      keep(null, DOCUMENT_REQUEST_ASSIST_KEEP_MS);
      return answer('failed', null);
    }
    keep(out.text, DOCUMENT_REQUEST_ASSIST_KEEP_MS);
    return answer('used', out.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget', null);
    console.error('[finance-document-request-ai] note failed', error instanceof Error ? error.name : typeof error);
    keep(null, DOCUMENT_REQUEST_ASSIST_FAILED_KEEP_MS);
    return answer('failed', null);
  } finally {
    ticket.release();
  }
}
