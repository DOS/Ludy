// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'kysely';
import { type QueryContext, DomainError } from '@ludy/kernel-runtime';
import { type AdInvoicePostingRequest, type JournalVoucherRequest, type AdInvoicePostingSource } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { lastDayOf } from './marketplace-settlement-months.ts';
import { resolveLegalEntity } from './legal-entity.ts';

export async function adInvoicePostingVoucherRequest(ctx: QueryContext, req: AdInvoicePostingRequest): Promise<JournalVoucherRequest> {
  const { adInvoiceId, rate } = req.adInvoicePosting;

  // Read ads.invoice.posting_source via ctx.query (ZERO SQL on ludy_ads!).
  const lookup = await ctx.query<AdInvoicePostingSource>('ads.invoice.posting_source', { adInvoiceId });
  if (lookup.status !== 'ok') {
    throw new DomainError('ADS_INVOICE_NOT_FOUND', 404, 'Ads module is not installed.');
  }
  const source = lookup.value;
  if (!source) {
    throw new DomainError('ADS_INVOICE_NOT_FOUND', 404, 'Ad invoice not found');
  }

  // Converts vnd = money(amount).times(rate ?? 1).toDecimalPlaces(0, ROUND_HALF_UP); non-VND without rate -> AD_INVOICE_RATE_REQUIRED (422).
  if (source.currency !== 'VND' && rate === undefined) {
    throw new DomainError('AD_INVOICE_RATE_REQUIRED', 422, 'A foreign currency ad invoice requires an exchange rate.');
  }
  
  const vndAmount = money(source.amount)
    .times(rate ?? 1)
    .toDecimalPlaces(0, 4)
    .toString();

  // Builds balanced 2 lines (invoice: Dr expenseAccount / Cr 331; credit_memo: reverse; default expenseAccount: ad_account.expenseAccountCode else 6421 TT133 / 6418 TT200 & TT99).
  // I need to look up the legal entity regime to determine default account.
  const resolvedLeId = await resolveLegalEntity(ctx, source.legalEntityId);
  const regimeRow = await ctx.trx
    .selectFrom('ludy_finance.legal_entity_books')
    .select('regime')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', resolvedLeId)
    .executeTakeFirst();
  const regime = regimeRow?.regime ?? 'TT133';
  
  const defaultExpenseAccount = regime === 'TT133' ? '6421' : '6418';
  const expenseAccount = source.expenseAccountCode ?? defaultExpenseAccount;

  let supplierPartyId = (source as any).supplierPartyId ?? null;

  if (!supplierPartyId) {
    let searchNames: string[] = [];
    if (source.provider === 'meta_ads' || source.provider === 'metawrite_ads') searchNames = ['meta', 'meta platforms', 'facebook', 'facebook ireland', 'facebook ireland ltd', 'facebook ireland limited', 'meta platforms ireland limited'];
    else if (source.provider === 'google_ads' || source.provider === 'googlewrite_ads') searchNames = ['google', 'google asia pacific', 'google asia pacific pte. ltd.', 'google llc'];
    else if (source.provider === 'tiktok_ads' || source.provider === 'tiktokwrite_ads') searchNames = ['tiktok', 'tiktok pte. ltd.', 'tiktok pte ltd'];
    else if (source.provider === 'linkedin_ads') searchNames = ['linkedin', 'linkedin ireland', 'linkedin singapore'];
    else if (source.provider === 'x_ads' || source.provider === 'xwrite_ads') searchNames = ['twitter', 'x corp', 'x corp.'];
    
    if (searchNames.length > 0) {
      const parties = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where(sql<boolean>`lower(trim(name)) in (${sql.join(searchNames.map((n) => n.toLowerCase()))})`)
        .limit(2)
        .execute();
      if (parties.length === 1 && parties[0]) {
        supplierPartyId = parties[0].id;
      } else if (parties.length > 1) {
        throw new DomainError('PARTY_REQUIRED', 422, 'Có nhiều hơn một đối tượng khớp với nhà cung cấp nền tảng. Vui lòng kiểm tra lại danh bạ.');
      }
    }
  }

  if (!supplierPartyId) {
    throw new DomainError('PARTY_REQUIRED', 422, 'Hạch toán vào tài khoản 331 cần chọn đối tượng (nhà cung cấp). Hãy tạo một đối tượng nhà cung cấp (ví dụ: Meta, Google, TikTok) với tên chính xác trước khi hạch toán hóa đơn này.');
  }

  let lines;
  if (source.invoiceType === 'credit_memo') {
    lines = [
      { account: '331', debit: vndAmount, credit: '0', partyId: supplierPartyId, memo: `Credit memo ${source.externalInvoiceId}` },
      { account: expenseAccount, debit: '0', credit: vndAmount, memo: `Credit memo ${source.externalInvoiceId}` },
    ];
  } else {
    lines = [
      { account: expenseAccount, debit: vndAmount, credit: '0', memo: `Invoice ${source.externalInvoiceId}` },
      { account: '331', debit: '0', credit: vndAmount, partyId: supplierPartyId, memo: `Invoice ${source.externalInvoiceId}` },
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
    date: source.issueDate ?? lastDayOf(source.month),
    legalEntityId: resolvedLeId,
    description: `Posted Ad Invoice ${source.externalInvoiceId} (${source.month})`,
    lines,

  };
}

import { defineQuery } from '@ludy/kernel-runtime';
import { zFinanceAdInvoicePostingStatusRequest, type FinanceAdInvoicePostingStatusResult } from '@ludy/kernel-contract';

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
