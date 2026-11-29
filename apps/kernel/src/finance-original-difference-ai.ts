// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's (Ly's) words on the originals (XML) that arrived after an invoice was posted, on the API side (#2376, part B of #2335). The stored posted proposal is read in the caller's own
// context (finance.original.difference: the Inbox's visibility, so another org or an entity outside the caller's scope is not found), code has already compared each original with the posted document
// and the card shows every figure from that data. The model call then runs here, outside any transaction, through the AI budget meter (the request's AI scope names the org and the member). The model is
// told closed codes only (which totals differ and which way, whether the lines line up, the signature state), never an amount, a line number or a word of the original, and it writes at most three
// sentences with no digit; the text is checked as a whole (packages/agent original-difference-note.ts).
//
// The note is read, never written: nothing here posts, changes the document or the books, or approves anything, and it is not a command. With no model, no budget, calls too frequent, a failed call or a
// refused text, the answer names the state (`ai`) and carries no model words (`note` empty); the originals and their figures always come. An answer is kept for a while by org, language and codes, so
// reopening the card does not pay for the same note twice. A failure is named, never quoted: neither the codes nor the model's answer is logged.
import { AiBudgetExhaustedError, originalDifferenceNoteFactsText, originalNoteFacts, type InboxReader, type OriginalNoteSource } from '@ludy/agent';
import type { OriginalExplain } from '@ludy/kernel-contract';
import type { OriginalsFacts } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface OriginalDifferenceAi {
  reader: Pick<InboxReader, 'originalDifferenceNote'> | null;
  budget: DraftBudget;
  // Texts by org, language and codes, with the time they were written; `text` null is a refusal, kept shorter so a set the checks always refuse does not pay again on every open.
  kept: Map<string, { text: string | null; at: number }>;
}

export const ORIGINAL_DIFFERENCE_NOTE_KEEP_MS = 30 * 60 * 1000;
export const ORIGINAL_DIFFERENCE_NOTE_REFUSED_KEEP_MS = 5 * 60 * 1000;
export const ORIGINAL_DIFFERENCE_NOTE_KEEP_MAX = 200;

export function originalDifferenceAi(reader: OriginalDifferenceAi['reader'], budget: DraftBudget): OriginalDifferenceAi {
  return { reader, budget, kept: new Map() };
}

export async function explainOriginals(
  ai: OriginalDifferenceAi,
  orgId: string,
  userId: string,
  facts: OriginalsFacts,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<OriginalExplain> {
  const answer = (state: OriginalExplain['ai'], text = ''): OriginalExplain => ({ ai: state, originals: facts.originals, note: text });
  // The originals that need a look, as the codes: none, nothing to word.
  const told = originalNoteFacts(language, facts.originals as readonly OriginalNoteSource[]);
  if (!told) return answer('off');
  if (!ai.reader) return answer('off');
  const key = `${orgId}\n${language}\n${originalDifferenceNoteFactsText(told)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < (hit.text === null ? ORIGINAL_DIFFERENCE_NOTE_REFUSED_KEEP_MS : ORIGINAL_DIFFERENCE_NOTE_KEEP_MS)) return hit.text === null ? answer('failed') : answer('used', hit.text);
  const remember = (text: string | null) => {
    if (ai.kept.size >= ORIGINAL_DIFFERENCE_NOTE_KEEP_MAX) ai.kept.delete(ai.kept.keys().next().value as string);
    ai.kept.set(key, { text, at: now() });
  };
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.originalDifferenceNote(told);
    if (result.kind === 'none') {
      console.error(`[finance-original-difference-ai] note refused: ${result.code}`);
      remember(null);
      return answer('failed');
    }
    remember(result.text);
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[finance-original-difference-ai] note failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
