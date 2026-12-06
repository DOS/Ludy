// SPDX-License-Identifier: AGPL-3.0-only
// Whether a fiscal year of a legal entity has a year-end closing in force (#889), apart from year-closing.ts so a module that only needs the answer (the year-end CIT entry, #6710) does not import the voucher the closing posts through.
import { sql } from 'kysely';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { fiscalYearBounds } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { latestRevision } from './source-entry.ts';

export const yearEnd = (year: number, fiscalYearEndMonth = 12) => fiscalYearBounds(year, fiscalYearEndMonth).to;

// Whether the fiscal year has a closing in force: a closing voucher whose entry has no reversal dated in the year. A reversal
// dated later leaves the year's balances closed, so the year stays closed. Of one legal entity (#1280).
export async function isClosed(ctx: QueryContext, year: number, legalEntityId: string, fiscalYearEndMonth?: number): Promise<boolean> {
  const fyEndMonth = fiscalYearEndMonth ?? (await readFiscalYearEndMonth(ctx, legalEntityId));
  const yearEndDate = yearEnd(year, fyEndMonth);
  const row = await ctx.trx
    .selectFrom('ludy_finance.journal_voucher as v')
    .innerJoin('ludy_finance.journal_entry as e', (join) =>
      join.onRef('e.org_id', '=', 'v.org_id').onRef('e.source_id', '=', 'v.id').on('e.source_type', '=', JOURNAL_VOUCHER_SOURCE).on('e.reverses_entry_id', 'is', null).on(latestRevision('e')),
    )
    .select('v.id')
    .where('v.org_id', '=', ctx.orgId)
    .where('v.legal_entity_id', '=', legalEntityId)
    .where('v.closing_year', '=', year)
    .where('v.voucher_date', '=', yearEndDate)
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('ludy_finance.journal_entry as r').select(sql<number>`1`.as('one')).whereRef('r.org_id', '=', 'e.org_id').whereRef('r.reverses_entry_id', '=', 'e.id').where('r.entry_date', '<=', yearEndDate))),
    )
    .executeTakeFirst();
  return row !== undefined;
}
