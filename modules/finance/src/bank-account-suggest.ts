// SPDX-License-Identifier: AGPL-3.0-only
// The accounts a bank statement line with no party may be booked to (#5421). finance.bank.account_suggestion reads, in the caller's own transaction (RLS and the legal entity scope apply), what code decides:
// whether the line is one to suggest for, the options (a closed per-direction list of @ludy/l10n-vn, intersected with the chart the entity keeps its books under on the line's date) and the built-in keyword's
// pick, if the line's words name one. Reads only: it writes nothing, makes no voucher and is not a command. The model call, when there is one, runs in the kernel's RPC outside any transaction and can only choose one
// of these options (apps/kernel finance-bank-line-account-ai.ts); a person still enters the voucher, and approving it runs finance.voucher.record as before.
//
// A line is eligible when it is open (no pending proposal, no posted voucher), its amount fits the org's book-currency minor units, and the matcher found no party (no suggested party and no candidate): a line
// with a party is a settlement of AR/AP (131/331 or 1100/2000), which the voucher form already proposes. The entity's books must be a supported bank-line regime (TT133, TT99, US GAAP, UK GAAP, IFRS for SMEs);
// any other regime has no list and nothing is offered. The options never include a party account, a cash or bank account, an inactive account or an org's own sub-account (the lists name shared chart codes only).
import { z } from 'zod';
import { zId, type BankAccountSuggestRead } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import {
  Decimal,
  bankLineAccountCodes,
  bankLineKeywordAccount,
  evaluateBankAccountSuggestionConfidence,
  type BankLineRegime,
} from '@ludy/l10n-vn';
import { chartAccounts } from './accounts.ts';
import { bankLineRegimeFor, learnedAccount } from './bank-account-rules.ts';
import { bankLineStates, findBankLine, lineMatchFor, readParties, type StoredBankLine } from './bank-match.ts';
import { minorUnits, orgBookCurrency } from './book-currency.ts';
import { booksOn, type BooksOn } from './books.ts';
import type { BankLineVoucher } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const NOTHING: BankAccountSuggestRead = { eligible: false, direction: 'out', description: '', options: [], learned: null, keyword: null };

export interface BankAccountSuggestCache {
  booksByKey: Map<string, BooksOn>;
  optionsByKey: Map<string, BankAccountSuggestRead['options']>;
}

export async function suggestBankLineAccountFromMatch(
  ctx: QueryContext,
  line: StoredBankLine,
  bookCurrency: string,
  made: Pick<BankLineVoucher, 'suggested' | 'candidates'>,
  cache?: BankAccountSuggestCache,
): Promise<{ regime: BankLineRegime | null; read: BankAccountSuggestRead }> {
  const amount = new Decimal(line.amount);
  if (amount.isZero() || amount.decimalPlaces() > minorUnits(bookCurrency)) {
    return { regime: null, read: NOTHING };
  }
  const direction = amount.isNegative() ? 'out' : 'in';
  if (made.suggested !== null || made.candidates.length > 0) {
    return { regime: null, read: NOTHING };
  }
  const booksKey = `${line.legalEntityId}:${line.date}`;
  let books = cache?.booksByKey.get(booksKey);
  if (!books) {
    books = await booksOn(ctx, line.legalEntityId, line.date);
    cache?.booksByKey.set(booksKey, books);
  }
  const regime = bankLineRegimeFor(books);
  if (regime === null) return { regime: null, read: NOTHING };
  const optionsKey = `${booksKey}:${regime}:${direction}`;
  let options = cache?.optionsByKey.get(optionsKey);
  if (!options) {
    const codes = bankLineAccountCodes(regime, direction);
    const chart = await chartAccounts(ctx, codes, { legalEntityId: line.legalEntityId, date: line.date });
    options = [];
    for (const code of codes) {
      const account = chart.get(code);
      if (account && account.active && !account.custom) options.push({ code, name: account.name });
    }
    cache?.optionsByKey.set(optionsKey, options);
  }
  if (options.length === 0) return { regime, read: NOTHING };
  const learned = await learnedAccount(ctx, line, options);
  const word = bankLineKeywordAccount(line.description, direction, regime);
  const keyword = word ? (options.find((o) => o.code === word.code) ?? null) : null;
  const absAmount = amount.abs().toFixed();
  const confidence = learned
    ? evaluateBankAccountSuggestionConfidence({
        source: 'learned',
        amount: absAmount,
        bookCurrency,
        isAmbiguous: line.ambiguous,
      })
    : keyword
      ? evaluateBankAccountSuggestionConfidence({
          source: 'keyword',
          amount: absAmount,
          bookCurrency,
          isAmbiguous: line.ambiguous,
        })
      : null;
  return {
    regime,
    read: {
      eligible: true,
      direction,
      description: line.description,
      amount: absAmount,
      bookCurrency,
      ambiguous: line.ambiguous,
      options,
      learned,
      keyword,
      ...(confidence
        ? {
            confidenceTier: confidence.tier,
            confidenceScore: confidence.score,
            confidenceReasons: confidence.reasons,
          }
        : {}),
    },
  };
}

export const bankAccountSuggestion = defineQuery({
  name: 'finance.bank.account_suggestion',
  input: z.object({ bankLineId: zId }),
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankAccountSuggestRead> => {
    const line = await findBankLine(ctx, input.bankLineId);
    if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    const state = (await bankLineStates(ctx, [line.id])).get(line.id) ?? { status: 'open' as const };
    if (state.status !== 'open') return NOTHING;
    const bookCurrency = await orgBookCurrency(ctx);
    const amount = new Decimal(line.amount);
    if (amount.isZero() || amount.decimalPlaces() > minorUnits(bookCurrency)) return NOTHING;
    // The same matcher the voucher form reads, without its costliest reason (the open-balance aggregate over journal_line, which the form's own finance.bank.line_voucher has just run): a line that names a party, or has
    // candidates by the text, an invoice or a learned rule, is a settlement, not an account to guess. A line whose only candidate is a balance has been shown with it by the form, which then does not ask here.
    const { made } = await lineMatchFor(ctx, line, state, await readParties(ctx), false);
    return (await suggestBankLineAccountFromMatch(ctx, line, bookCurrency, made)).read;
  },
});
