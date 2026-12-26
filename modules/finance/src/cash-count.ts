// SPDX-License-Identifier: AGPL-3.0-only
// The cash count worksheet (kiểm quỹ, #8158 slice 1): finance.cash_count.worksheet answers, for one legal entity and a date, the book balance of each cash account (111 and its sub-accounts) as the ledger holds it, the
// entries and their reversals both counted. Read only, every role that reads the books; no model, nothing written, no approval. What was counted and the voucher the difference starts are the SPA's (the amount
// is typed there); the voucher is a proposal like any other.
// - A company reads the balance from the ledger (cash-balance.ts, the same reader as the negative-cash warning).
// - A household business keeps no chart of its own (Circular 152) but its books sit on the same ledger: when its profile on the date requires the cash and bank book S2e (the income method), the balance is the
//   ledger's 111 balance, which is what S2e's cash book lists (household-s2e.ts reads the same journal lines into cashBook, domain/household-cash.ts). A household without that book has no cash book to read:
//   `bookAvailable` is false, the accounts are empty and the screen shows the balance blank and says so.
import { money } from '@ludy/l10n-vn';
import { zCashCountWorksheetInput, type CashCountWorksheet } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery } from '@ludy/kernel-runtime';
import {
  cashCountAccountPrefix,
  defaultCashCountAccount,
  isSupportedCashCountAccount,
} from './domain/cash-count.ts';
import { canonical } from './domain/money.ts';
import { householdProfileView } from './household.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { balances } from './statements.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const cashCountWorksheet = defineQuery({
  name: 'finance.cash_count.worksheet',
  input: zCashCountWorksheetInput,
  access: ALL,
  handler: async (ctx, { date, legalEntityId: requested }): Promise<CashCountWorksheet> => {
    const legalEntityId = await resolveLegalEntity(ctx, requested);
    const kind = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('kind').where('org_id', '=', ctx.orgId).where('id', '=', legalEntityId).executeTakeFirst();
    if (kind?.kind === 'household') {
      const view = await householdProfileView(ctx, legalEntityId, date);
      const hasCashBook = view.books.some((b) => b.book === 'S2e');
      if (!hasCashBook) return { date, legalEntityId, books: 'household', bookAvailable: false, accounts: [] };
    }
    const { regime } = await effectiveBooksRegime(ctx, legalEntityId, date);
    const cashPrefix = kind?.kind === 'household' ? '111' : cashCountAccountPrefix(regime);
    const rows = await balances(ctx, legalEntityId, null, date, false, [cashPrefix], undefined, regime).execute();
    const totals = new Map<string, ReturnType<typeof money>>();
    for (const row of rows) {
      totals.set(
        row.account_code,
        (totals.get(row.account_code) ?? money(0)).plus(money(row.debit ?? '0')).minus(money(row.credit ?? '0')),
      );
    }
    const accounts: CashCountWorksheet['accounts'] = [...totals.keys()]
      .sort()
      .map((account) => ({
        account,
        bookBalance: canonical(totals.get(account) as ReturnType<typeof money>),
        supported: isSupportedCashCountAccount(account, regime),
      }));
    const books: CashCountWorksheet['books'] = kind?.kind === 'household' ? 'household' : regime === 'tt99' ? 'tt99' : 'tt133';
    if (!accounts.some((a) => a.supported)) {
      accounts.unshift({ account: defaultCashCountAccount(regime, kind?.kind), bookBalance: '0', supported: true });
    }
    return { date, legalEntityId, books, bookAvailable: true, accounts };
  },
});

export const cashCountQueries = [cashCountWorksheet];
