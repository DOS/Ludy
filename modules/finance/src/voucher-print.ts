// SPDX-License-Identifier: AGPL-3.0-only
import { defineQuery, DomainError } from '@ludy/kernel-runtime';
import {
  zFinanceVoucherPrintPayloadInput,
  type FinanceVoucherPrintPayloadResult,
  type FinanceVoucherPrintPayloadLine,
  voucherCode,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
import { dongInWords, money } from '@ludy/l10n-vn';

export const printPayload = defineQuery({
  name: 'finance.voucher.print_payload',
  input: zFinanceVoucherPrintPayloadInput,
  access: ALL,
  handler: async (ctx, input): Promise<FinanceVoucherPrintPayloadResult> => {
    const cv = await ctx.trx
      .selectFrom('ludy_finance.cash_voucher as v')
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.party_id'))
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'v.org_id'))
      .leftJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'v.org_id').onRef('e.id', '=', 'v.legal_entity_id'))
      .leftJoin('ludy_finance.journal_entry as j', (join) =>
        join
          .onRef('j.org_id', '=', 'v.org_id')
          .onRef('j.source_id', '=', 'v.id')
          .on('j.source_type', '=', 'finance.cash_voucher')
          .on('j.reverses_entry_id', 'is', null)
      )
      .select([
        'v.voucher_type',
        'v.number',
        'v.voucher_date',
        'v.cash_account',
        'v.party_id',
        'p.name as party_name',
        'p.tax_code as party_tax_code',
        'p.address as party_address',
        'v.person_name',
        'v.description',
        'v.amount',
        'v.currency',
        'e.name as company_name',
        'e.is_default as is_default_entity',
        't.address as tenant_address',
        'e.tax_code as company_tax_code',
        'j.id as entry_id',
      ])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.id', '=', input.id)
      .executeTakeFirst();

    if (cv) {
      const lines: FinanceVoucherPrintPayloadLine[] = [];
      if (cv.entry_id) {
        const jlines = await ctx.trx
          .selectFrom('ludy_finance.journal_line')
          .select(['account_code', 'debit', 'credit', 'memo'])
          .where('org_id', '=', ctx.orgId)
          .where('entry_id', '=', cv.entry_id)
          .orderBy('line_no')
          .execute();
        
        for (const jl of jlines) {
          if (jl.account_code === cv.cash_account) continue;
          if (money(jl.debit).greaterThan(0) || money(jl.credit).greaterThan(0)) {
            const isPayment = cv.voucher_type === 'cash_payment' || cv.voucher_type === 'bank_debit';
            lines.push({
              debitAccount: isPayment ? jl.account_code : cv.cash_account,
              creditAccount: !isPayment ? jl.account_code : cv.cash_account,
              amount: money(jl.debit).greaterThan(0) ? jl.debit : jl.credit,
              currency: cv.currency,
              memo: jl.memo ?? cv.description,
            });
          }
        }
      }

      let template: '01-TT' | '02-TT' | 'UNC' | '01-VT' | '02-VT';
      let signatures: string[] = [];
      if (cv.voucher_type === 'cash_receipt') {
        template = '01-TT';
        signatures = ['Người nộp tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc'];
      } else if (cv.voucher_type === 'cash_payment') {
        template = '02-TT';
        signatures = ['Người nhận tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc'];
      } else {
        template = 'UNC';
        signatures = ['Kế toán trưởng', 'Chủ tài khoản', 'Giao dịch viên', 'Kiểm soát viên', 'Giám đốc'];
      }

      return {
        template,
        companyName: cv.company_name ?? '',
        companyTaxCode: cv.company_tax_code ?? null,
        companyAddress: cv.is_default_entity ? (cv.tenant_address ?? null) : null,
        voucherCode: voucherCode(cv.voucher_type, cv.number),
        voucherDate: typeof cv.voucher_date === 'object' && cv.voucher_date !== null && 'toISOString' in cv.voucher_date ? (cv.voucher_date as Date).toISOString().slice(0, 10) : String(cv.voucher_date),
        partyName: (cv.party_name ? `${cv.party_name}${cv.person_name ? ` (Ng: ${cv.person_name})` : ''}` : cv.person_name) ?? null,
        partyAddress: cv.party_address ?? null,
        reason: cv.description,
        totalAmount: cv.amount,
        currency: cv.currency,
        amountInWords: cv.currency === 'VND' ? (dongInWords(cv.amount) ?? null) : null,
        lines,
        signatures,
        draftWatermark: false,
      };
    }

    const pd = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'd.org_id'))
      .leftJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'd.org_id').onRef('e.id', '=', 'd.legal_entity_id'))
      .leftJoin('ludy_finance.journal_entry as j', (join) =>
        join
          .onRef('j.org_id', '=', 'd.org_id')
          .onRef('j.source_id', '=', 'd.id')
          .on('j.source_type', '=', 'finance.purchase_document')
          .on('j.reverses_entry_id', 'is', null)
      )
      .select([
        'd.direction',
        
        
        'd.invoice_series',
        'd.invoice_number',
        'd.invoice_date',
        'd.description',
        'd.currency',
        'd.total',
        'p.name as party_name',
        'p.tax_code as party_tax_code',
        'p.address as party_address',
        'e.name as company_name',
        'e.is_default as is_default_entity',
        't.address as tenant_address',
        'e.tax_code as company_tax_code',
        'j.id as entry_id',
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.id', '=', input.id)
      .executeTakeFirst();

    if (pd) {
      const lines: FinanceVoucherPrintPayloadLine[] = [];
      const plines = await ctx.trx
        .selectFrom('ludy_finance.purchase_line')
        .select(['debit_account', 'amount', 'description', 'unit', 'quantity', 'unit_price'])
        .where('org_id', '=', ctx.orgId)
        .where('document_id', '=', input.id)
        .orderBy('line_no')
        .execute();

      let opposingAccount: string | null = null;
      if (pd.entry_id) {
        // Try to find the counter account (usually a single payable/receivable or cash)
        const jlines = await ctx.trx
          .selectFrom('ludy_finance.journal_line')
          .select(['account_code', 'debit', 'credit'])
          .where('org_id', '=', ctx.orgId)
          .where('entry_id', '=', pd.entry_id)
          .execute();
        
        for (const jl of jlines) {
          if (pd.direction === 'purchase' && money(jl.credit).greaterThan(0)) opposingAccount = jl.account_code;
          if (pd.direction === 'sale' && money(jl.debit).greaterThan(0)) opposingAccount = jl.account_code;
        }
      }

      for (const pl of plines) {
        lines.push({
          debitAccount: pd.direction === 'purchase' ? pl.debit_account : opposingAccount,
          creditAccount: pd.direction === 'purchase' ? opposingAccount : pl.debit_account,
          amount: pl.amount,
          currency: pd.currency,
          memo: pl.description,
          itemName: pl.description,
          unit: pl.unit,
          quantity: pl.quantity ?? undefined,
          unitPrice: pl.unit_price ?? undefined,
        });
      }

      let template: '01-TT' | '02-TT' | 'UNC' | '01-VT' | '02-VT';
      let signatures: string[] = [];
      if (pd.direction === 'purchase') {
        template = '01-VT';
        signatures = ['Người giao hàng', 'Người lập phiếu', 'Thủ kho', 'Kế toán trưởng', 'Giám đốc'];
      } else {
        template = '02-VT';
        signatures = ['Người nhận hàng', 'Người lập phiếu', 'Thủ kho', 'Kế toán trưởng', 'Giám đốc'];
      }

      return {
        template,
        companyName: pd.company_name ?? '',
        companyTaxCode: pd.company_tax_code ?? null,
        companyAddress: pd.is_default_entity ? (pd.tenant_address ?? null) : null,
        voucherCode: pd.invoice_series ? `${pd.invoice_series}${pd.invoice_number}` : pd.invoice_number,
        voucherDate: typeof pd.invoice_date === 'object' && pd.invoice_date !== null && 'toISOString' in pd.invoice_date ? (pd.invoice_date as Date).toISOString().slice(0, 10) : String(pd.invoice_date),
        partyName: pd.party_name ?? null,
        partyAddress: pd.party_address ?? null,
        reason: pd.description ?? null,
        totalAmount: pd.total,
        currency: pd.currency,
        amountInWords: pd.currency === 'VND' ? (dongInWords(pd.total) ?? null) : null,
        lines,
        signatures,
        draftWatermark: false,
      };
    }

    const prop = await ctx.trx
      .selectFrom('ludy_kernel.proposal as p')
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'p.org_id'))
      .leftJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.legal_entity_id'))
      .select(['p.kind', 'p.payload', 'e.name as company_name',
        'e.is_default as is_default_entity',
        't.address as tenant_address', 'e.tax_code as company_tax_code', 'p.status'])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.id', '=', input.id)
      .executeTakeFirst();

    if (prop && prop.kind === 'finance.cash_voucher' && prop.status === 'pending') {
      const payload = prop.payload as any;
      const lines: FinanceVoucherPrintPayloadLine[] = [];
      if (payload.lines && Array.isArray(payload.lines)) {
        for (const line of payload.lines) {
          const isPayment = payload.type === 'cash_payment' || payload.type === 'bank_debit';
          lines.push({
            debitAccount: isPayment ? line.account : payload.cashAccount,
            creditAccount: !isPayment ? line.account : payload.cashAccount,
            amount: line.amount,
            currency: 'VND',
            memo: line.memo ?? payload.description,
          });
        }
      }

      let template: '01-TT' | '02-TT' | 'UNC' | '01-VT' | '02-VT';
      let signatures: string[] = [];
      if (payload.type === 'cash_receipt') {
        template = '01-TT';
        signatures = ['Người nộp tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc'];
      } else if (payload.type === 'cash_payment') {
        template = '02-TT';
        signatures = ['Người nhận tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc'];
      } else {
        template = 'UNC';
        signatures = ['Kế toán trưởng', 'Chủ tài khoản', 'Giao dịch viên', 'Kiểm soát viên', 'Giám đốc'];
      }

      return {
        template,
        companyName: prop.company_name ?? '',
        companyTaxCode: prop.company_tax_code ?? null,
        companyAddress: prop.is_default_entity ? (prop.tenant_address ?? null) : null,
        voucherCode: '',
        voucherDate: payload.date,
        partyName: payload.party ? `${payload.party.name}${payload.personName ? ` (Ng: ${payload.personName})` : ''}` : payload.personName ?? null,
        partyAddress: null,
        reason: payload.description,
        totalAmount: payload.total,
        currency: 'VND',
        amountInWords: dongInWords(payload.total) ?? null,
        lines,
        signatures,
        draftWatermark: true,
      };
    }

    throw new DomainError('VOUCHER_NOT_FOUND', 404, 'Không tìm thấy chứng từ');
  }
});
