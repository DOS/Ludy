import { type HandlerContext } from '@ludy/kernel';
import { type AdInvoicePostingRequest, type JournalVoucherRequest } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';

export async function adInvoicePostingVoucherRequest(ctx: HandlerContext, req: AdInvoicePostingRequest): Promise<JournalVoucherRequest> {
  const { adInvoiceId, rate } = req.adInvoicePosting;

  // Read ads.invoice.posting_source via ctx.query (ZERO SQL on ludy_ads!).
  const source = await ctx.query('ads.invoice.posting_source', { adInvoiceId });
  if (!source) {
    throw ctx.error(404, 'ENTITY_NOT_FOUND', 'Ad invoice not found');
  }

  // Converts vnd = money(amount).times(rate ?? 1).toDecimalPlaces(0, ROUND_HALF_UP); non-VND without rate -> AD_INVOICE_RATE_REQUIRED (422).
  if (source.currency !== 'VND' && rate === undefined) {
    throw ctx.error(422, 'AD_INVOICE_RATE_REQUIRED', 'A foreign currency ad invoice requires an exchange rate.');
  }
  
  const vndAmount = money(source.amount)
    .times(rate ?? 1)
    .toDecimalPlaces(0, money.ROUND_HALF_UP)
    .toNumber();

  // Builds balanced 2 lines (invoice: Dr expenseAccount / Cr 331; credit_memo: reverse; default expenseAccount: ad_account.expenseAccountCode else 6421 TT133 / 6418 TT200 & TT99).
  // I need to look up the legal entity regime to determine default account.
  const regimeRow = await ctx.trx
    .selectFrom('ludy_finance.legal_entity_books')
    .select('accounting_regime')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', source.legalEntityId)
    .executeTakeFirst();
  const regime = regimeRow?.accounting_regime ?? 'TT133';
  
  const defaultExpenseAccount = regime === 'TT133' ? '6421' : '6418';
  const expenseAccount = source.adAccount.expenseAccountCode ?? defaultExpenseAccount;

  let lines;
  if (source.invoiceType === 'credit_memo') {
    lines = [
      { account: '331', debitAmount: vndAmount, creditAmount: 0, partyId: source.adAccount.partyId, description: `Credit memo ${source.externalInvoiceId}` },
      { account: expenseAccount, debitAmount: 0, creditAmount: vndAmount, description: `Credit memo ${source.externalInvoiceId}` },
    ];
  } else {
    lines = [
      { account: expenseAccount, debitAmount: vndAmount, creditAmount: 0, description: `Invoice ${source.externalInvoiceId}` },
      { account: '331', debitAmount: 0, creditAmount: vndAmount, partyId: source.adAccount.partyId, description: `Invoice ${source.externalInvoiceId}` },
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
    .where('status', 'in', ['pending', 'approved', 'executed'])
    .where('payload', '@>', { adInvoicePosting: { adInvoiceId } })
    .limit(1)
    .executeTakeFirst();

  if (existingProposal) {
    throw ctx.error(409, 'AD_INVOICE_ALREADY_PROPOSED', 'An active proposal for this ad invoice already exists.');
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
    throw ctx.error(409, 'AD_INVOICE_ALREADY_POSTED', 'This ad invoice is already posted.');
  }

  return {
    date: source.issueDate ?? source.month + '-01', // Wait, issueDate can be null. Plan doesn't specify date logic. Let's use issueDate or a default.
    legalEntityId: source.legalEntityId,
    description: `Posted Ad Invoice ${source.externalInvoiceId} (${source.month})`,
    lines,
    attachments: source.fileId ? [source.fileId] : undefined,
  };
}

import { defineQuery } from '@ludy/kernel-runtime';
import { zFinanceAdInvoicePostingStatusRequest, type FinanceAdInvoicePostingStatusResult } from '@ludy/kernel-contract';

export const adInvoicePostingStatus = defineQuery({
  name: 'finance.ad_invoice.posting_status',
  input: zFinanceAdInvoicePostingStatusRequest,
  access: 'staff',
  risk: 'R0',
  handler: async (ctx, input): Promise<FinanceAdInvoicePostingStatusResult> => {
    if (input.adInvoiceIds.length === 0) return {};

    const postedRows = await ctx.trx
      .selectFrom('ludy_finance.ad_invoice_posting')
      .select(['ad_invoice_id', 'journal_voucher_id'])
      .where('org_id', '=', ctx.orgId)
      .where('ad_invoice_id', 'in', input.adInvoiceIds)
      .execute();

    const result: FinanceAdInvoicePostingStatusResult = {};
    const unpostedIds = new Set(input.adInvoiceIds);

    for (const row of postedRows) {
      result[row.ad_invoice_id] = { status: 'posted', journalVoucherId: row.journal_voucher_id };
      unpostedIds.delete(row.ad_invoice_id);
    }

    if (unpostedIds.size > 0) {
      // Find proposing
      const proposingRows = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', 'payload'])
        .where('org_id', '=', ctx.orgId)
        .where('command', '=', 'finance.journal_voucher.record')
        .where('status', 'in', ['pending', 'approved', 'executed'])
        .execute(); // fetch active proposals and filter in memory, or use JSONB operations if we can't filter correctly

      // It's better to filter in db, but payload filtering might need jsonb array ops if it's deeply nested. 
      // The payload structure is { adInvoicePosting: { adInvoiceId } }.
      // Can we use jsonb_path_query or similar? Or just fetch them all? 
      // There are usually few active proposals.
      for (const row of proposingRows) {
        if (row.payload && typeof row.payload === 'object' && 'adInvoicePosting' in row.payload) {
          const payload = row.payload as any;
          if (payload.adInvoicePosting && payload.adInvoicePosting.adInvoiceId) {
            const adInvoiceId = payload.adInvoicePosting.adInvoiceId;
            if (unpostedIds.has(adInvoiceId)) {
              result[adInvoiceId] = { status: 'proposing', proposalId: row.id };
              unpostedIds.delete(adInvoiceId);
            }
          }
        }
      }
    }

    for (const id of unpostedIds) {
      result[id] = { status: 'unposted' };
    }

    return result;
  },
});
