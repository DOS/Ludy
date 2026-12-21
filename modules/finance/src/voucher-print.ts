// SPDX-License-Identifier: AGPL-3.0-only
import { defineQuery, DomainError } from '@ludy/kernel-runtime';
import { z } from 'zod';
import {
  zFinanceVoucherPrintPayloadInput,
  zVoucherBankFeeSettlement,
  zVoucherFxSettlement,
  type FinanceVoucherPrintPayloadResult,
  type FinanceVoucherPrintPayloadLine,
  voucherCode,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
import { dongInWords, money, toMoney } from '@ludy/l10n-vn';
import { buildVoucherJournalEntries } from './domain/cash-voucher.ts';
import { latestRevision } from './source-entry.ts';

export interface JournalLineForPrint {
  account_code: string;
  debit: string;
  credit: string;
  memo?: string | null;
}

interface SideBucket {
  accountCode: string;
  remaining: ReturnType<typeof money>;
  memo: string | null;
}

function isVatAccount(code: string): boolean {
  return code.startsWith('133') || code.startsWith('333');
}

function preferredSettlementPrefixes(vatCode: string): readonly string[] {
  if (vatCode.startsWith('133')) return ['331', '111', '112', '131'];
  return ['131', '111', '112', '331'];
}

function isFxDiffAccount(code: string): boolean {
  return code.startsWith('515') || code.startsWith('635');
}

function preferredFxControlPrefixes(fxCode: string): readonly string[] {
  if (fxCode.startsWith('515')) return ['331', '131'];
  return ['131', '331'];
}

function isCashOrBankAccount(code: string): boolean {
  return code.startsWith('111') || code.startsWith('112');
}

function pickPairedMemo(debit: SideBucket, credit: SideBucket, debitCount: number, creditCount: number): string | null {
  if (!debit.memo) return credit.memo;
  if (!credit.memo) return debit.memo;
  if (debit.memo === credit.memo) return debit.memo;
  const debitIsVat = isVatAccount(debit.accountCode);
  const creditIsVat = isVatAccount(credit.accountCode);
  if (debitIsVat && !creditIsVat) return debit.memo;
  if (creditIsVat && !debitIsVat) return credit.memo;
  const debitIsFx = isFxDiffAccount(debit.accountCode);
  const creditIsFx = isFxDiffAccount(credit.accountCode);
  if (debitIsFx && !creditIsFx) return debit.memo;
  if (creditIsFx && !debitIsFx) return credit.memo;
  const debitIsCash = isCashOrBankAccount(debit.accountCode);
  const creditIsCash = isCashOrBankAccount(credit.accountCode);
  if (debitIsCash && !creditIsCash) return credit.memo;
  if (creditIsCash && !debitIsCash) return debit.memo;
  if (debitCount === 1 && creditCount > 1) return credit.memo;
  return debit.memo;
}

function pairBuckets(
  d: SideBucket,
  c: SideBucket,
  debitCount: number,
  creditCount: number,
  currency: string,
  target: FinanceVoucherPrintPayloadLine[],
): void {
  const paired = d.remaining.lessThan(c.remaining) ? d.remaining : c.remaining;
  if (!paired.greaterThan(0)) return;
  target.push({
    debitAccount: d.accountCode,
    creditAccount: c.accountCode,
    amount: toMoney(paired),
    currency,
    memo: pickPairedMemo(d, c, debitCount, creditCount),
  });
  d.remaining = d.remaining.minus(paired);
  c.remaining = c.remaining.minus(paired);
}

export function buildVoucherPrintLinesFromJournal(
  jlines: readonly JournalLineForPrint[],
  currency = 'VND',
): FinanceVoucherPrintPayloadLine[] {
  const debits: SideBucket[] = [];
  const credits: SideBucket[] = [];

  for (const jl of jlines) {
    const d = money(jl.debit);
    const c = money(jl.credit);
    const memo = jl.memo ?? null;
    if (d.greaterThan(0)) {
      debits.push({ accountCode: jl.account_code, remaining: d, memo });
    }
    if (c.greaterThan(0)) {
      credits.push({ accountCode: jl.account_code, remaining: c, memo });
    }
  }

  // Pair VAT lines (133* / 333*) with their settlement/receivable/payable control accounts first
  // so M-to-N journals with discounts or TT99 521 deductions never pair VAT against deduction accounts.
  const vatLines: FinanceVoucherPrintPayloadLine[] = [];
  for (const d of debits) {
    if (!isVatAccount(d.accountCode) || d.remaining.lessThanOrEqualTo(0)) continue;
    for (const prefix of preferredSettlementPrefixes(d.accountCode)) {
      for (const c of credits) {
        if (d.remaining.lessThanOrEqualTo(0)) break;
        if (c.remaining.lessThanOrEqualTo(0) || !c.accountCode.startsWith(prefix)) continue;
        pairBuckets(d, c, debits.length, credits.length, currency, vatLines);
      }
    }
  }
  for (const c of credits) {
    if (!isVatAccount(c.accountCode) || c.remaining.lessThanOrEqualTo(0)) continue;
    for (const prefix of preferredSettlementPrefixes(c.accountCode)) {
      for (const d of debits) {
        if (c.remaining.lessThanOrEqualTo(0)) break;
        if (d.remaining.lessThanOrEqualTo(0) || !d.accountCode.startsWith(prefix)) continue;
        pairBuckets(d, c, debits.length, credits.length, currency, vatLines);
      }
    }
  }

  // Pair FX gain/loss lines (515* / 635*) with receivable/payable control accounts (131* / 331*) before
  // generic greedy pairing so multi-line FX vouchers never pair 515/635 against unrelated VND revenue/expense lines.
  const fxLines: FinanceVoucherPrintPayloadLine[] = [];
  for (const d of debits) {
    if (!isFxDiffAccount(d.accountCode) || d.remaining.lessThanOrEqualTo(0)) continue;
    for (const prefix of preferredFxControlPrefixes(d.accountCode)) {
      for (const c of credits) {
        if (d.remaining.lessThanOrEqualTo(0)) break;
        if (c.remaining.lessThanOrEqualTo(0) || !c.accountCode.startsWith(prefix)) continue;
        pairBuckets(d, c, debits.length, credits.length, currency, fxLines);
      }
    }
  }
  for (const c of credits) {
    if (!isFxDiffAccount(c.accountCode) || c.remaining.lessThanOrEqualTo(0)) continue;
    for (const prefix of preferredFxControlPrefixes(c.accountCode)) {
      for (const d of debits) {
        if (c.remaining.lessThanOrEqualTo(0)) break;
        if (d.remaining.lessThanOrEqualTo(0) || !d.accountCode.startsWith(prefix)) continue;
        pairBuckets(d, c, debits.length, credits.length, currency, fxLines);
      }
    }
  }

  const mainLines: FinanceVoucherPrintPayloadLine[] = [];
  let di = 0;
  let ci = 0;

  while (di < debits.length && ci < credits.length) {
    const d = debits[di]!;
    const c = credits[ci]!;
    if (d.remaining.lessThanOrEqualTo(0)) {
      di++;
      continue;
    }
    if (c.remaining.lessThanOrEqualTo(0)) {
      ci++;
      continue;
    }
    pairBuckets(d, c, debits.length, credits.length, currency, mainLines);
    if (d.remaining.lessThanOrEqualTo(0)) di++;
    if (c.remaining.lessThanOrEqualTo(0)) ci++;
  }

  const result = [...mainLines, ...vatLines, ...fxLines];

  while (di < debits.length) {
    const d = debits[di++]!;
    if (d.remaining.greaterThan(0)) {
      result.push({
        debitAccount: d.accountCode,
        creditAccount: null,
        amount: toMoney(d.remaining),
        currency,
        memo: d.memo,
      });
    }
  }

  while (ci < credits.length) {
    const c = credits[ci++]!;
    if (c.remaining.greaterThan(0)) {
      result.push({
        debitAccount: null,
        creditAccount: c.accountCode,
        amount: toMoney(c.remaining),
        currency,
        memo: c.memo,
      });
    }
  }

  return result;
}

export const printPayload = defineQuery({
  name: 'finance.voucher.print_payload',
  input: zFinanceVoucherPrintPayloadInput,
  access: ALL,
  handler: async (ctx, input): Promise<FinanceVoucherPrintPayloadResult> => {
    const cv = await ctx.trx
      .selectFrom('ludy_finance.cash_voucher as v')
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.party_id'))
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'v.org_id'))
      .innerJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'v.org_id').onRef('e.id', '=', 'v.legal_entity_id'))
      .leftJoin('ludy_finance.journal_entry as j', (join) =>
        join
          .onRef('j.org_id', '=', 'v.org_id')
          .onRef('j.source_id', '=', 'v.id')
          .on('j.source_type', '=', 'finance.cash_voucher')
          .on('j.reverses_entry_id', 'is', null)
          .on(latestRevision('j'))
      )
      .leftJoin('ludy_finance.journal_entry as rev', (join) =>
        join
          .onRef('rev.org_id', '=', 'j.org_id')
          .onRef('rev.reverses_entry_id', '=', 'j.id')
      )
      .select(['v.voucher_type', 'v.number', 'v.voucher_date', 'v.cash_account', 'v.party_id'])
      .select(['p.name as party_name', 'p.tax_code as party_tax_code', 'p.address as party_address'])
      .select(['v.person_name', 'v.description', 'v.amount'])
      .select(['e.name as company_name', 'e.is_default as is_default_entity', 't.address as tenant_address', 't.base_currency as book_currency', 'e.tax_code as company_tax_code', 'j.id as entry_id'])
      .select(['rev.id as reversed_by_id'])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.id', '=', input.id)
      .executeTakeFirst();

    if (cv) {
      const bookCurrency = (cv.book_currency ?? 'VND').trim().toUpperCase();
      const lines: FinanceVoucherPrintPayloadLine[] = [];
      if (cv.entry_id) {
        const jlines = await ctx.trx
          .selectFrom('ludy_finance.journal_line')
          .select(['account_code', 'debit', 'credit', 'memo'])
          .where('org_id', '=', ctx.orgId)
          .where('entry_id', '=', cv.entry_id)
          .orderBy('line_no')
          .execute();
        
        lines.push(...buildVoucherPrintLinesFromJournal(jlines, bookCurrency));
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
        currency: bookCurrency,
        amountInWords: bookCurrency === 'VND' ? (dongInWords(cv.amount) ?? null) : null,
        lines,
        signatures,
        draftWatermark: !cv.entry_id || !!cv.reversed_by_id,
        watermarkKind: cv.reversed_by_id ? 'reversed' : (!cv.entry_id ? 'draft' : undefined),
      };
    }

    const pd = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'd.org_id'))
      .innerJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'd.org_id').onRef('e.id', '=', 'd.legal_entity_id'))
      .leftJoin('ludy_finance.journal_entry as j', (join) =>
        join
          .onRef('j.org_id', '=', 'd.org_id')
          .onRef('j.source_id', '=', 'd.id')
          .on('j.source_type', '=', 'finance.purchase_document')
          .on('j.reverses_entry_id', 'is', null)
          .on(latestRevision('j'))
      )
      .leftJoin('ludy_finance.journal_entry as rev', (join) =>
        join
          .onRef('rev.org_id', '=', 'j.org_id')
          .onRef('rev.reverses_entry_id', '=', 'j.id')
      )
      .leftJoin('ludy_finance.purchase_document_void as v', (join) =>
        join
          .onRef('v.org_id', '=', 'd.org_id')
          .onRef('v.document_id', '=', 'd.id')
      )
      .select(['d.direction', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date'])
      .select(['d.total', 'd.vat_amount', 'p.name as party_name', 'p.tax_code as party_tax_code', 'p.address as party_address'])
      .select(['e.name as company_name', 'e.is_default as is_default_entity', 't.address as tenant_address', 't.base_currency as book_currency', 'e.tax_code as company_tax_code', 'j.id as entry_id'])
      .select(['rev.id as reversed_by_id', 'v.document_id as voided_id'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.id', '=', input.id)
      .executeTakeFirst();

    if (pd) {
      const bookCurrency = (pd.book_currency ?? 'VND').trim().toUpperCase();
      const lines: FinanceVoucherPrintPayloadLine[] = [];
      if (pd.entry_id) {
        const jlines = await ctx.trx
          .selectFrom('ludy_finance.journal_line')
          .select(['account_code', 'debit', 'credit', 'memo'])
          .where('org_id', '=', ctx.orgId)
          .where('entry_id', '=', pd.entry_id)
          .orderBy('line_no')
          .execute();
        lines.push(...buildVoucherPrintLinesFromJournal(jlines, bookCurrency));
      } else {
        const plines = await ctx.trx
          .selectFrom('ludy_finance.purchase_line')
          .select(['debit_account', 'credit_account', 'amount', 'description', 'unit', 'quantity', 'unit_price'])
          .where('org_id', '=', ctx.orgId)
          .where('document_id', '=', input.id)
          .orderBy('line_no')
          .execute();
        for (const pl of plines) {
          const lineAmt = money(pl.amount);
          const isNegative = lineAmt.lessThan(0);
          const rawDebit = pd.direction === 'purchase' ? pl.debit_account : (pl.debit_account ?? '131');
          const rawCredit = pd.direction === 'purchase' ? (pl.credit_account ?? '331') : pl.credit_account;
          lines.push({
            debitAccount: isNegative ? rawCredit : rawDebit,
            creditAccount: isNegative ? rawDebit : rawCredit,
            amount: toMoney(lineAmt.abs()),
            currency: bookCurrency,
            memo: pl.description ?? null,
            itemName: pl.description,
            unit: pl.unit,
            quantity: pl.quantity ?? undefined,
            unitPrice: pl.unit_price ?? undefined,
          });
        }
        if (pd.vat_amount && !money(pd.vat_amount).isZero()) {
          const vatAmt = money(pd.vat_amount);
          const isNegativeVat = vatAmt.lessThan(0);
          const counterAccount =
            pd.direction === 'purchase' ? (plines[0]?.credit_account ?? '331') : (plines[0]?.debit_account ?? '131');
          const rawDebit = pd.direction === 'purchase' ? '1331' : counterAccount;
          const rawCredit = pd.direction === 'purchase' ? counterAccount : '33311';
          lines.push({
            debitAccount: isNegativeVat ? rawCredit : rawDebit,
            creditAccount: isNegativeVat ? rawDebit : rawCredit,
            amount: toMoney(vatAmt.abs()),
            currency: bookCurrency,
            memo: 'Thuế GTGT',
          });
        }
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
        reason: null,
        totalAmount: pd.total,
        currency: bookCurrency,
        amountInWords: bookCurrency === 'VND' ? (dongInWords(pd.total) ?? null) : null,
        lines,
        signatures,
        draftWatermark: !pd.entry_id || !!pd.reversed_by_id || !!pd.voided_id,
        watermarkKind: pd.voided_id ? 'voided' : (pd.reversed_by_id ? 'reversed' : (!pd.entry_id ? 'draft' : undefined)),
      };
    }

    const prop = await ctx.trx
      .selectFrom('ludy_kernel.proposal as p')
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'p.org_id'))
      .innerJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.legal_entity_id'))
      .select(['p.kind', 'p.payload', 'e.name as company_name',
        'e.is_default as is_default_entity',
        't.address as tenant_address', 't.base_currency as book_currency', 'e.tax_code as company_tax_code', 'p.status'])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.id', '=', input.id)
      .executeTakeFirst();

    if (prop && prop.kind === 'finance.cash_voucher' && prop.status === 'pending') {
      const bookCurrency = (prop.book_currency ?? 'VND').trim().toUpperCase();
      const payloadSchema = z.object({
        type: z.enum(['cash_receipt', 'cash_payment', 'bank_credit', 'bank_debit']),
        date: z.string(),
        cashAccount: z.string(),
        party: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
        personName: z.string().nullable().optional(),
        description: z.string().nullable(),
        total: z.string(),
        feeSettlement: zVoucherBankFeeSettlement.optional(),
        lines: z.array(z.object({
          account: z.string(),
          amount: z.string(),
          memo: z.string().nullable().optional(),
          fxSettlement: zVoucherFxSettlement.optional(),
        }))
      });
      const parsed = payloadSchema.safeParse(prop.payload);
      if (!parsed.success) throw new DomainError('VOUCHER_NOT_FOUND', 404, 'Không tìm thấy chứng từ');
      const payload = parsed.data;
      const journalDrafts = buildVoucherJournalEntries({
        type: payload.type,
        cashAccount: payload.cashAccount,
        description: payload.description ?? '',
        ...(payload.feeSettlement ? { feeSettlement: payload.feeSettlement } : {}),
        lines: payload.lines.map((line) => ({
          account: line.account,
          amount: line.amount,
          ...(line.memo ? { memo: line.memo } : {}),
          ...(line.fxSettlement ? { fxSettlement: line.fxSettlement } : {}),
        })),
      });
      const lines = buildVoucherPrintLinesFromJournal(
        journalDrafts.map((j) => ({
          account_code: j.accountCode,
          debit: j.debit,
          credit: j.credit,
          memo: j.memo || null,
        })),
        bookCurrency,
      );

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
        currency: bookCurrency,
        amountInWords: bookCurrency === 'VND' ? (dongInWords(payload.total) ?? null) : null,
        lines,
        signatures,
        draftWatermark: true,
        watermarkKind: 'draft',
      };
    }

    throw new DomainError('VOUCHER_NOT_FOUND', 404, 'Không tìm thấy chứng từ');
  }
});
