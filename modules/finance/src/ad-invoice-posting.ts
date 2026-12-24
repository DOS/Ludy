// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'kysely';
import { type QueryContext, DomainError, defineQuery } from '@ludy/kernel-runtime';
import {
  type AccountingRegime,
  type AdInvoicePostingRequest,
  type JournalVoucherRequest,
  type AdInvoicePostingSource,
  zFinanceAdInvoicePostingStatusRequest,
  type FinanceAdInvoicePostingStatusResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { orgBookCurrency, roundBookAmount } from './book-currency.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { lastDayOf } from './marketplace-settlement-months.ts';
import { resolveLegalEntity } from './legal-entity.ts';

export function resolveAdInvoiceAccounts(regime: AccountingRegime): {
  defaultExpenseAccount: string;
  payableAccount: string;
} {
  if (isInternationalRegime(regime)) {
    return {
      defaultExpenseAccount: accountFor(regime, 'selling_expense'),
      payableAccount: accountFor(regime, 'accounts_payable'),
    };
  }
  return {
    defaultExpenseAccount: regime === 'tt133' ? '6421' : '6418',
    payableAccount: accountFor(regime, 'accounts_payable'),
  };
}

export async function adInvoicePostingVoucherRequest(ctx: QueryContext, req: AdInvoicePostingRequest): Promise<JournalVoucherRequest> {
  const { adInvoiceId, rate, supplierPartyId: requestedSupplierPartyId } = req.adInvoicePosting;

  // Read ads.invoice.posting_source via ctx.query (ZERO SQL on ludy_ads!).
  const lookup = await ctx.query<AdInvoicePostingSource>('ads.invoice.posting_source', { adInvoiceId });
  if (lookup.status !== 'ok') {
    throw new DomainError('ADS_INVOICE_NOT_FOUND', 404, 'Ads module is not installed.');
  }
  const source = lookup.value;
  if (!source) {
    throw new DomainError('ADS_INVOICE_NOT_FOUND', 404, 'Ad invoice not found');
  }

  const bookCurrency = await orgBookCurrency(ctx);
  const sourceCurrency = source.currency.trim().toUpperCase();
  // Converts amount * rate rounded half-up to the org's book currency minor units for foreign currencies (1 for book currency);
  // non-book currency without rate -> AD_INVOICE_RATE_REQUIRED (422).
  if (sourceCurrency !== bookCurrency && rate === undefined) {
    throw new DomainError('AD_INVOICE_RATE_REQUIRED', 422, 'A foreign currency ad invoice requires an exchange rate.');
  }

  const multiplier = sourceCurrency === bookCurrency ? 1 : money(rate!);
  const vndAmount = roundBookAmount(money(source.amount).times(multiplier), bookCurrency);

  // Builds balanced 2 lines (invoice: Dr expenseAccount / Cr payableAccount; credit_memo: reverse).
  // Default accounts follow the active regime: VN TT133 (6421 / 331), VN TT99 (6418 / 331), Global (6100 / 2000).
  const entryDate = source.issueDate ?? lastDayOf(source.month);
  const resolvedLeId = await resolveLegalEntity(ctx, source.legalEntityId);
  const books = await booksOn(ctx, resolvedLeId, entryDate);
  const regime = regimeOf(books.regime.toLowerCase());
  const { defaultExpenseAccount, payableAccount } = resolveAdInvoiceAccounts(regime);
  const expenseAccount = source.expenseAccountCode ?? defaultExpenseAccount;

  const sourceSupplierPartyId =
    'supplierPartyId' in source && typeof source.supplierPartyId === 'string' && source.supplierPartyId.length > 0
      ? source.supplierPartyId
      : null;
  const supplierPartyId = requestedSupplierPartyId ?? sourceSupplierPartyId;

  if (!supplierPartyId) {
    throw new DomainError(
      'PARTY_REQUIRED',
      422,
      isInternationalRegime(regime)
        ? `Posting to accounts payable (${payableAccount}) requires selecting and confirming a supplier party before creating the voucher.`
        : `Hạch toán vào tài khoản ${payableAccount} cần chọn và xác nhận đối tượng nhà cung cấp trước khi tạo phiếu.`,
    );
  }

  const party = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', supplierPartyId)
    .executeTakeFirst();

  if (!party) {
    throw new DomainError(
      'PARTY_NOT_FOUND',
      404,
      isInternationalRegime(regime)
        ? 'Selected supplier party was not found.'
        : 'Không tìm thấy đối tượng nhà cung cấp đã chọn.',
    );
  }

  let lines;
  if (source.invoiceType === 'credit_memo') {
    lines = [
      { account: payableAccount, debit: vndAmount, credit: '0', partyId: supplierPartyId, memo: `Credit memo ${source.externalInvoiceId}` },
      { account: expenseAccount, debit: '0', credit: vndAmount, memo: `Credit memo ${source.externalInvoiceId}` },
    ];
  } else {
    lines = [
      { account: expenseAccount, debit: vndAmount, credit: '0', memo: `Invoice ${source.externalInvoiceId}` },
      { account: payableAccount, debit: '0', credit: vndAmount, partyId: supplierPartyId, memo: `Invoice ${source.externalInvoiceId}` },
    ];
  }

  // Wait, I need to check for existing pending/approved proposals or already posted.
  // "Refuses duplicate active proposal (pending/approved/executed) -> AD_INVOICE_ALREADY_PROPOSED (409)."
  // The proposal payload has adInvoicePosting, so I can query ludy_kernel.proposal.
  const existingProposal = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', 'finance.journal_voucher.record')
    .where('status', 'in', ['pending', 'approved'])
    .where('payload', '@>', { adInvoicePosting: { adInvoiceId } })
    .limit(1)
    .executeTakeFirst();

  if (existingProposal) {
    throw new DomainError('AD_INVOICE_ALREADY_PROPOSED', 409, 'An active proposal for this ad invoice already exists.');
  }

  // Wait, what if it's already posted? It will throw unique violation in the `record` command, but maybe also check here?
  const alreadyPosted = await ctx.trx
    .selectFrom('ludy_finance.ad_invoice_posting')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('ad_invoice_id', '=', adInvoiceId)
    .limit(1)
    .executeTakeFirst();
    
  if (alreadyPosted) {
    throw new DomainError('AD_INVOICE_ALREADY_POSTED', 409, 'This ad invoice is already posted.');
  }

  return {
    date: entryDate,
    legalEntityId: resolvedLeId,
    description: `Posted Ad Invoice ${source.externalInvoiceId} (${source.month})`,
    lines,
  };
}

export const adInvoicePostingStatus = defineQuery({
  name: 'finance.ad_invoice.posting_status',
  input: zFinanceAdInvoicePostingStatusRequest,
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input): Promise<FinanceAdInvoicePostingStatusResult> => {
    if (input.adInvoiceIds.length === 0) return {};

    const postedRows = await ctx.trx
      .selectFrom('ludy_finance.ad_invoice_posting as p')
      .leftJoin('ludy_finance.journal_voucher as v', (join) =>
        join.onRef('v.org_id', '=', 'p.org_id').onRef('v.id', '=', 'p.journal_voucher_id')
      )
      .select(['p.ad_invoice_id', 'p.journal_voucher_id', 'v.number as voucher_number'])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.ad_invoice_id', 'in', input.adInvoiceIds)
      .execute();

    const result: FinanceAdInvoicePostingStatusResult = {};
    const unpostedIds = new Set(input.adInvoiceIds);

    for (const row of postedRows) {
      result[row.ad_invoice_id] = { 
        status: 'posted', 
        journalVoucherId: row.journal_voucher_id,
        voucherCode: row.voucher_number ? `NVK${String(row.voucher_number).padStart(5, '0')}` : null,
      };
      unpostedIds.delete(row.ad_invoice_id);
    }

    if (unpostedIds.size > 0) {
      // Find proposing
      const proposingRows = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', sql<string>`payload->'adInvoicePosting'->>'adInvoiceId'`.as('ad_invoice_id')])
        .where('org_id', '=', ctx.orgId)
        .where('command', '=', 'finance.journal_voucher.record')
        .where('status', 'in', ['pending', 'approved'])
        .where(sql`payload->'adInvoicePosting'->>'adInvoiceId'`, 'in', Array.from(unpostedIds))
        .execute();

      for (const row of proposingRows) {
        if (row.ad_invoice_id && unpostedIds.has(row.ad_invoice_id)) {
          result[row.ad_invoice_id] = { status: 'proposing', proposalId: row.id };
          unpostedIds.delete(row.ad_invoice_id);
        }
      }
    }

    for (const id of unpostedIds) {
      result[id] = { status: 'unposted' };
    }

    return result;
  },
});
