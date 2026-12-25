// SPDX-License-Identifier: AGPL-3.0-only
// finance.receivable.review (#6881): the open sales invoices of ONE company that are past their due date, one row each, with the longer bands of the year-end doubtful-debt review (domain/receivable-review.ts), read only.
// Nothing is posted, provided for or stored and no model is called; a person (the accountant) decides which debts to provide for, and the share shown per band is a reference (Circular 48/2019/TT-BTC Art. 6 cl. 2 pt. a).
// The invoices and their due dates are the reminders' own (loadCustomers: the 131 balance of each customer laid over its sales invoices newest first, each due at the invoice date plus the customer's terms, else the org's),
// so this list and the aging cards agree. A balance no invoice covers has no due date: it is the `undated` figure and in no band. A household has no receivables ledger of this kind, so only a company is read.
//
// Cost (performance is on the review checklist): the same bounded read as finance.aging (at most CASH_FORECAST_PARTIES_MAX customers, the largest balances first, and CASH_FORECAST_DOCUMENTS_MAX invoices, newest first;
// one row more than a bound tells it was hit) and at most RECEIVABLE_REVIEW_ROWS_MAX rows are returned; the bands count every invoice read.
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { CASH_FORECAST_DOCUMENTS_MAX, CASH_FORECAST_PARTIES_MAX, zId, zReceivableReviewInput, type ReceivableReview, type ReceivableReviewInput } from '@ludy/kernel-contract';
import { defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { buildReceivableReview, type ReviewInvoice } from './domain/receivable-review.ts';
import { canonical } from './domain/money.ts';
import { orgLocale } from './book-currency.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { loadCustomers, receivableAccountPrefix } from './payment-reminders.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export async function receivableReview(ctx: QueryContext, input: ReceivableReviewInput): Promise<ReceivableReview> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const [today, locale] = await Promise.all([databaseToday(ctx.trx), orgLocale(ctx)]);
  const asOf = input.asOf !== undefined && input.asOf < today ? input.asOf : today;
  const accountPrefix = await receivableAccountPrefix(ctx, entity, asOf);
  const seen = { documents: 0 };
  const customers = await loadCustomers(ctx, entity, asOf, undefined, {
    customers: CASH_FORECAST_PARTIES_MAX + 1,
    documents: CASH_FORECAST_DOCUMENTS_MAX,
    entriesTo: asOf,
    seen,
    accountPrefix,
  });
  let truncated = customers.length > CASH_FORECAST_PARTIES_MAX || seen.documents > CASH_FORECAST_DOCUMENTS_MAX;
  let undated = new Decimal(0);
  const invoices: ReviewInvoice[] = [];
  for (const customer of customers.slice(0, CASH_FORECAST_PARTIES_MAX)) {
    undated = undated.plus(customer.receivable.other);
    for (const open of customer.receivable.open) {
      invoices.push({
        documentId: open.id,
        partyId: customer.partyId,
        partyName: customer.name,
        series: open.series,
        number: open.number,
        date: open.date,
        dueDate: open.dueDate,
        amountDue: open.amountDue,
        daysOverdue: open.daysOverdue,
        ...(open.opening ? { opening: true } : {}),
        ...(customer.pausedUntil ? { pausedUntil: customer.pausedUntil } : {}),
      });
    }
  }
  const built = buildReceivableReview(invoices, asOf, input.rows);
  if (built.listed > built.invoices.length) truncated = true;
  return {
    asOf,
    legalEntityId: entity,
    currency: locale.baseCurrency,
    localizationPack: locale.localizationPack,
    bands: built.bands,
    invoices: built.invoices,
    overdueTotal: built.overdueTotal,
    referenceTotal: built.referenceTotal,
    undated: canonical(undated),
    truncated,
  };
}

export const financeReceivableReviewQuery = defineQuery({
  name: 'finance.receivable.review',
  input: zReceivableReviewInput,
  access: ALL,
  handler: (ctx, input) => receivableReview(ctx, input),
});

// Records one Excel export of the list after the workbook is built (#6894), as the other finance exports do. It changes nothing: its audit row (the number of invoices listed and the legal entity) is the record of who took the
// list out, and a failure stops the download.
export const exportReceivableReview = defineCommand({
  name: 'finance.receivable.export',
  input: z.strictObject({ invoices: z.number().int().min(0), legalEntityId: zId.optional() }),
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input) => {
    ctx.audit({ invoices: input.invoices, ...(input.legalEntityId ? { legal_entity_id: input.legalEntityId } : {}) });
    return { ok: true as const };
  },
});
