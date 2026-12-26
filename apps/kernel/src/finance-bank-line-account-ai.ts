// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's pick of the account for an open bank line that names no party, on the API side (#5421). finance.bank.account_suggestion runs in the caller's own transaction and code decides what is on offer:
// whether the line is one to suggest for, the options (a closed list intersected with the entity's chart) and the built-in keyword's pick. The model call then runs here, outside any transaction, through the AI budget
// meter under finance.bank_line_account (the request's AI scope names the org and the member). It is told the direction, the statement's text masked (numbers, links and addresses removed) and the options as keys, and it
// answers one key or none (packages/agent bank-line-account.ts): there are no words from it to show, and a key that is not an option is nothing.
//
// A keyword's pick is deterministic and is returned with no model call, whatever the state of AI. Otherwise, with no model, a spent budget, calls too frequent, a failed call or an unusable answer, the answer names the
// state (`ai`) with no suggestion and the voucher form is as it was. It picks nothing for a person: the form's account changes only when the person presses the button, and the voucher is entered and approved as before. An answer
// is kept for a while by its facts (the masked text and the options). A failure is named, never quoted.
import { AiBudgetExhaustedError, bankLineAccountFactsText, type BankLineAccountFacts, type InboxReader } from '@ludy/agent';
import type { BankAccountSuggestRead, BankAccountSuggestion } from '@ludy/kernel-contract';
import { evaluateBankAccountSuggestionConfidence } from '@ludy/l10n-vn';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface BankLineAccountAi {
  reader: Pick<InboxReader, 'bankLineAccount'> | null;
  budget: DraftBudget;
  // Picks by org and facts, with the time they were made; `code` null is a refusal, kept shorter so a fact set the check always refuses does not pay again on every open.
  kept: Map<string, { code: string | null; at: number }>;
}

export const BANK_LINE_ACCOUNT_KEEP_MS = 30 * 60 * 1000;
export const BANK_LINE_ACCOUNT_REFUSED_KEEP_MS = 5 * 60 * 1000;
export const BANK_LINE_ACCOUNT_KEEP_MAX = 200;

export function bankLineAccountAi(reader: BankLineAccountAi['reader'], budget: DraftBudget): BankLineAccountAi {
  return { reader, budget, kept: new Map() };
}

export async function suggestBankLineAccount(
  ai: BankLineAccountAi,
  orgId: string,
  userId: string,
  read: BankAccountSuggestRead,
  now: () => number = Date.now,
): Promise<BankAccountSuggestion> {
  const answer = (state: BankAccountSuggestion['ai'], suggestion: BankAccountSuggestion['suggestion'] = null): BankAccountSuggestion => ({ ai: state, suggestion });
  const buildSuggestion = (
    account: string,
    name: string,
    source: 'learned' | 'keyword' | 'ai',
  ): NonNullable<BankAccountSuggestion['suggestion']> => {
    const confidence = evaluateBankAccountSuggestionConfidence({
      source,
      amount: read.amount,
      bookCurrency: read.bookCurrency,
      isAmbiguous: read.ambiguous,
    });
    return {
      account,
      name,
      source,
      confidenceTier: confidence.tier,
      confidenceScore: confidence.score,
      confidenceReasons: confidence.reasons,
    };
  };
  if (!read.eligible || read.options.length === 0) return answer('none');
  if (read.learned) return answer('none', buildSuggestion(read.learned.code, read.learned.name, 'learned'));
  if (read.keyword) return answer('none', buildSuggestion(read.keyword.code, read.keyword.name, 'keyword'));
  if (!ai.reader) return answer('off');
  const told: BankLineAccountFacts = { direction: read.direction, description: read.description, options: read.options };
  // The facts text holds the statement's text masked, so the key never holds a number or an address from the statement.
  const key = `${orgId}\n${bankLineAccountFactsText(told)}`;
  const optionOf = (code: string) => read.options.find((o) => o.code === code) ?? null;
  const picked = (code: string): BankAccountSuggestion => {
    const option = optionOf(code);
    return option ? answer('used', buildSuggestion(option.code, option.name, 'ai')) : answer('failed');
  };
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < (hit.code === null ? BANK_LINE_ACCOUNT_REFUSED_KEEP_MS : BANK_LINE_ACCOUNT_KEEP_MS)) return hit.code === null ? answer('failed') : picked(hit.code);
  const remember = (k: string, code: string | null) => {
    if (ai.kept.size >= BANK_LINE_ACCOUNT_KEEP_MAX) ai.kept.delete(ai.kept.keys().next().value as string);
    ai.kept.set(k, { code, at: now() });
  };
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.bankLineAccount(told);
    if (result.kind === 'none') {
      console.error(`[finance-bank-line-account-ai] pick refused: ${result.code}`);
      remember(key, null);
      return answer('failed');
    }
    // A key the check accepted maps to one of the options it was given; a code that is not among them (it cannot be, unless the options changed under it) is a refusal.
    if (!optionOf(result.code)) {
      remember(key, null);
      return answer('failed');
    }
    remember(key, result.code);
    return picked(result.code);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[finance-bank-line-account-ai] pick failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
