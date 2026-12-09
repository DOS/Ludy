// SPDX-License-Identifier: AGPL-3.0-only
// Platform-issued monthly billing invoices per ad account (Ads slice D, #6735, plan docs/plan/ads.md section 7.2).
// `ads.sync.record_invoices` (system, worker only) records invoices fetched by the sync job through the one write path.
// `ads.invoices.list` (all roles, scoped by org RLS and le_scope) returns stored platform invoices for the books strip.
import { Decimal } from 'decimal.js';
import {
  ADS_MAX_INVOICES_PER_RUN,
  zAdsInvoicesListInput,
  zAdsSyncInvoicesRecord,
  type AdInvoiceType,
  type AdInvoiceView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';

const ALL = ['owner', 'admin', 'member', 'viewer'] as const;
const CHUNK = 200;

function assertSystem(ctx: CommandContext): void {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
}

const dayText = (value: Date | string | null): string | null =>
  value === null ? null : typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);

export const adsSyncRecordInvoices = defineCommand({
  name: 'ads.sync.record_invoices',
  input: zAdsSyncInvoicesRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx, input): Promise<{ recorded: number }> => {
    assertSystem(ctx);
    const account = await ctx.trx
      .selectFrom('ludy_ads.ad_account as a')
      .innerJoin('ludy_kernel.channel_connection as c', (j) => j.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.channel_connection_id'))
      .select(['a.id', 'a.legal_entity_id', 'c.status'])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.id', '=', input.adAccountId)
      .forUpdate('a')
      .executeTakeFirst();
    if (!account) throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');
    if (account.status !== 'active') throw new DomainError('ADS_CONNECTION_INACTIVE', 422, 'Kết nối tài khoản quảng cáo không còn hoạt động; hãy kết nối lại');

    const seen = new Set<string>();
    for (const inv of input.invoices) {
      if (seen.has(inv.externalInvoiceId)) {
        throw new DomainError('ADS_INVOICES_INVALID', 422, 'Danh sách hóa đơn nền tảng chứa mã hóa đơn trùng lặp');
      }
      seen.add(inv.externalInvoiceId);
    }

    const now = ctx.now;
    for (let i = 0; i < input.invoices.length; i += CHUNK) {
      const slice = input.invoices.slice(i, i + CHUNK);
      await ctx.trx
        .insertInto('ludy_ads.ad_invoice')
        .values(
          slice.map((inv) => ({
            org_id: ctx.orgId,
            ad_account_id: account.id,
            legal_entity_id: account.legal_entity_id,
            external_invoice_id: inv.externalInvoiceId,
            month: inv.month,
            issue_date: inv.issueDate,
            due_date: inv.dueDate,
            amount: new Decimal(inv.amount).toFixed(),
            currency: inv.currency,
            invoice_type: inv.invoiceType,
            pdf_url: inv.pdfUrl,
            fetched_at: now,
          })),
        )
        .onConflict((oc) =>
          oc.columns(['org_id', 'ad_account_id', 'external_invoice_id']).doUpdateSet((eb) => ({
            month: eb.ref('excluded.month'),
            issue_date: eb.ref('excluded.issue_date'),
            due_date: eb.ref('excluded.due_date'),
            amount: eb.ref('excluded.amount'),
            currency: eb.ref('excluded.currency'),
            invoice_type: eb.ref('excluded.invoice_type'),
            pdf_url: eb.ref('excluded.pdf_url'),
            fetched_at: eb.ref('excluded.fetched_at'),
          })),
        )
        .execute();
    }
    return { recorded: input.invoices.length };
  },
});

export const adsInvoicesList = defineQuery({
  name: 'ads.invoices.list',
  input: zAdsInvoicesListInput,
  access: ALL,
  handler: async (ctx, input): Promise<AdInvoiceView[]> => {
    if (input.fromMonth && input.toMonth && input.fromMonth > input.toMonth) {
      throw new DomainError('ADS_RANGE_INVALID', 422, 'Khoảng tháng không hợp lệ');
    }
    const account = await ctx.trx
      .selectFrom('ludy_ads.ad_account')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.adAccountId)
      .executeTakeFirst();
    if (!account) throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');

    let query = ctx.trx
      .selectFrom('ludy_ads.ad_invoice')
      .select([
        'id',
        'ad_account_id',
        'external_invoice_id',
        'month',
        'issue_date',
        'due_date',
        'amount',
        'currency',
        'invoice_type',
        'pdf_url',
        'file_id',
        'fetched_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('ad_account_id', '=', account.id);
    if (input.fromMonth) query = query.where('month', '>=', input.fromMonth);
    if (input.toMonth) query = query.where('month', '<=', input.toMonth);

    const rows = await query
      .orderBy('month', 'desc')
      .orderBy('issue_date', 'desc')
      .orderBy('external_invoice_id', 'asc')
      .limit(ADS_MAX_INVOICES_PER_RUN)
      .execute();

    return rows.map((row) => ({
      id: row.id,
      adAccountId: row.ad_account_id,
      externalInvoiceId: row.external_invoice_id,
      month: row.month,
      issueDate: dayText(row.issue_date),
      dueDate: dayText(row.due_date),
      amount: new Decimal(row.amount).toFixed(),
      currency: row.currency,
      invoiceType: row.invoice_type as AdInvoiceType,
      pdfUrl: row.pdf_url,
      fileId: row.file_id,
      fetchedAt: new Date(row.fetched_at).toISOString(),
    }));
  },
});

export const invoiceCommands = [adsSyncRecordInvoices];
export const invoiceQueries = [adsInvoicesList];
