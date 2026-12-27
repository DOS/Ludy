// SPDX-License-Identifier: AGPL-3.0-only
// Net-of-Fee Bank Settlement runtime command, query & autonomous Ly helper (issue #10432, Wave 6B-1):
// - finance.bank.match_with_fee (R1, internal, staff): validates net-of-fee settlement deterministically under
//   advisory locks and queues a human-approved `finance.voucher.record` proposal carrying `bankLineId` +
//   `feeSettlement`. Preserves four-eyes, fresh MFA, chief-accountant approval, `stampBooks`, `voucherChecks`,
//   and `ledger_effect_recorded` without bypassing approval policy. On approval, `finance.voucher.record` posts
//   the balanced 3-line cash_voucher + journal_entry, links `cash_voucher.bank_line_id`, zeroes TK 131/331,
//   and auto-closes any linked `document_request_item` rows.
// - finance.bank.fee_settlement_candidates (query): deterministic candidate finder surfacing unmatched bank lines
//   within default fee tolerance (0 < delta <= max(50,000 VND, 2% of invoiceOpenAmount)) in bounded batched reads.
// - proposeBankFeeSettlementsWithLy: optional PII-free, budget-metered Ly helper (closed-enum gatewayHint, zero raw
//   bank descriptions) that flags high-confidence net-of-fee matches and suggests learned fee accounts (6425 / 6422);
//   core works 100% deterministically with AI off.
import { sql } from 'kysely';
import {
  BANK_FEE_SETTLEMENT_CANDIDATES_MAX,
  SUPPLIER_PAYMENT_COMMAND,
  VOUCHER_COMMAND,
  isInflow,
  zBankFeeSettlementCandidatesInput,
  zBankMatchWithFeeInput,
  type BankFeeSettlementCandidate,
  type BankFeeSettlementCandidates,
  type BankMatchWithFeeResult,
  type CashVoucherRequest,
  type VoucherBankFeeSettlement,
  type VoucherType,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertUsableAccounts, chartAccounts } from './accounts.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { BANK_LINE_PENDING_COMMANDS, bankLineStates, findBankLine, lockBankLines } from './bank-match.ts';
import { openBankLine } from './bank-open-line.ts';
import { minorUnits, orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import {
  DEFAULT_BANK_FEE_ACCOUNT,
  DEFAULT_BANK_FEE_ACCOUNT_TT133,
  INTL_BANK_FEE_ACCOUNTS,
  LEARNABLE_BANK_FEE_ACCOUNTS,
  buildBankFeeSettlementPlan,
  defaultBankFeeToleranceMin,
  detectBankFeeGatewayHint,
  isAllowedBankFeeAccount,
  scoreFeeSettlementCandidate,
  type BankFeeGatewayHint,
  type BankFeeSettlementPlan,
  type BankFeeSettlementProblem,
} from './domain/bank-fee-settlement.ts';
import { layOpenInvoices, type MultiMatchInvoiceRow } from './domain/bank-multi-match.ts';
import { VOUCHER_SOURCE, voucherTotal } from './domain/cash-voucher.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { matchesInvoiceTransferTag } from './domain/vietqr-collection.ts';
import { fiscalYearEndMonthForPeriod } from './fiscal-year.ts';
import { lockFxDocument, settledFxAmountsByDocument } from './fx-settlement.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { namedPaymentsByDocument, namedReceiptsByDocument } from './named-receipts.ts';
import { dateLabel, periodLockedThrough } from './period-lock.ts';
import { latestRevision } from './source-entry.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const INVOICE_PAGE_SIZE = 500;
const INVOICE_PAGES_MAX = 4;
const CANDIDATE_OPEN_PARTIES_MAX = 200;
const CANDIDATE_INVOICES_MAX = 1000;

function throwSettlementProblem(
  problem: BankFeeSettlementProblem,
  extra: {
    lockedThrough?: string | null | undefined;
    entryDate?: string | undefined;
    toleranceMax?: string | undefined;
    feeAmount?: string | undefined;
    bookCurrency?: string | undefined;
  } = {},
): never {
  const book = (extra.bookCurrency ?? 'VND').trim().toUpperCase();
  const unit = book === 'VND' ? 'đ' : book;
  switch (problem) {
    case 'PERIOD_LOCKED':
      throw new DomainError(
        'PERIOD_LOCKED',
        409,
        extra.lockedThrough && extra.entryDate
          ? `Sổ đã khóa đến hết ngày ${dateLabel(extra.lockedThrough)}, nên không ghi được bút toán ngày ${dateLabel(extra.entryDate)}`
          : 'Kỳ kế toán đã khóa sổ; không thể ghi nhận bút toán tất toán phí ngân hàng',
        { lockedThrough: extra.lockedThrough ?? null, entryDate: extra.entryDate ?? null },
      );
    case 'NON_VND_CURRENCY':
      throw new DomainError(
        'BANK_FEE_SETTLEMENT_CURRENCY',
        422,
        book === 'VND'
          ? 'Tất toán trừ phí ngân hàng chỉ áp dụng cho hóa đơn VND; hóa đơn ngoại tệ cần hạch toán qua luồng chênh lệch tỷ giá (515/635)'
          : `Tất toán trừ phí ngân hàng chỉ áp dụng cho hóa đơn ${book}; hóa đơn ngoại tệ cần hạch toán qua luồng chênh lệch tỷ giá (515/635)`,
        { problem },
      );
    case 'DIRECTION_MISMATCH':
      throw new DomainError(
        'BANK_FEE_SETTLEMENT_DIRECTION',
        422,
        'Chiều tiền của dòng sao kê không khớp loại hóa đơn (thu 131 cần tiền vào, chi 331 cần tiền ra)',
        { problem },
      );
    case 'NEGATIVE_OR_ZERO_FEE':
      throw new DomainError(
        'BANK_FEE_SETTLEMENT_INVALID_FEE',
        422,
        'Chênh lệch phí ngân hàng phải lớn hơn 0 (thu 131: tiền về nhỏ hơn số còn phải thu; chi 331: tiền chi lớn hơn số còn phải trả)',
        { problem, feeAmount: extra.feeAmount },
      );
    case 'FEE_OUT_OF_TOLERANCE': {
      const floorText = book === 'VND' ? '50.000 đ' : `${defaultBankFeeToleranceMin(book)} ${book}`;
      throw new DomainError(
        'BANK_FEE_SETTLEMENT_OUT_OF_TOLERANCE',
        422,
        `Chênh lệch phí ngân hàng (${extra.feeAmount ?? ''} ${unit}) vượt quá ngưỡng mặc định (${extra.toleranceMax ?? ''} ${unit} = max(${floorText}, 2% giá trị còn mở))`,
        { problem, feeAmount: extra.feeAmount, toleranceMax: extra.toleranceMax },
      );
    }
    case 'CASH_ACCOUNT_TYPE':
      throw new DomainError('BANK_FEE_SETTLEMENT_ACCOUNT', 422, 'Tài khoản ngân hàng phải thuộc nhóm 112', { problem });
    case 'CONTROL_ACCOUNT_INVALID':
      throw new DomainError('BANK_FEE_SETTLEMENT_ACCOUNT', 422, 'Tài khoản công nợ phải thuộc 131 (thu) hoặc 331 (chi)', { problem });
    case 'FEE_ACCOUNT_INVALID':
      throw new DomainError(
        'BANK_FEE_SETTLEMENT_ACCOUNT',
        422,
        'Tài khoản phí ngân hàng phải thuộc nhóm chi phí phí ngân hàng hợp lệ (6425, 6422, 6427, 6428, 635 hoặc tài khoản con)',
        { problem },
      );
    case 'INVALID_AMOUNT':
    default:
      throw new DomainError('BANK_FEE_SETTLEMENT_INVALID_AMOUNT', 422, 'Số tiền sao kê hoặc công nợ còn mở không hợp lệ', { problem });
  }
}

async function refusePendingFeeProposalForDocument(
  ctx: QueryContext,
  documentId: string,
  excludeProposalId?: string | null,
): Promise<void> {
  const lowerId = documentId.toLowerCase();
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', VOUCHER_COMMAND)
    .where('status', '=', 'pending')
    .where(
      sql<boolean>`(
        pg_catalog.lower(payload #>> '{feeSettlement,documentId}') = ${lowerId}
        OR (
          pg_catalog.jsonb_typeof(payload -> 'invoiceAllocations') = 'array'
          AND EXISTS (
            SELECT 1
              FROM pg_catalog.jsonb_array_elements(payload -> 'invoiceAllocations') AS elem
             WHERE pg_catalog.lower(elem ->> 'documentId') = ${lowerId}
          )
        )
      )`,
    );
  if (excludeProposalId) {
    query = query.where('id', '!=', excludeProposalId);
  }
  const existing = await query.executeTakeFirst();
  if (existing) {
    throw new DomainError(
      'INVOICE_FEE_SETTLEMENT_PENDING',
      409,
      'Hóa đơn này đã có đề xuất tất toán đang chờ duyệt',
      { proposalId: existing.id },
    );
  }
}

/**
 * Returns the voucher id of an active (unreversed as of `asOfDate`) net-of-fee bank settlement
 * targeting `documentId`, or null when safe to reverse/void the invoice (mirrors activeFxSettlementVoucherId).
 */
export async function activeFeeSettlementVoucherId(
  ctx: QueryContext,
  documentId: string,
  asOfDate?: string,
): Promise<string | null> {
  const docText = documentId.toLowerCase();
  const { rows } = await sql<{ id: string }>`
    SELECT cv.id
      FROM ludy_finance.cash_voucher cv
      JOIN ludy_kernel.proposal q
        ON q.org_id = cv.org_id
       AND q.id = cv.proposal_id
       AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') = 'object'
     WHERE cv.org_id = ${ctx.orgId}::uuid
       AND cv.proposal_id IS NOT NULL
       AND pg_catalog.lower(q.payload #>> '{feeSettlement,documentId}') = ${docText}
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_finance.journal_entry e
          WHERE e.org_id = cv.org_id
            AND e.source_type = ${VOUCHER_SOURCE}
            AND e.source_id = cv.id
            AND e.reverses_entry_id IS NULL
            AND ${latestRevision('e')}
            AND EXISTS (
              SELECT 1
                FROM ludy_finance.journal_entry r
               WHERE r.org_id = e.org_id
                 AND r.reverses_entry_id = e.id
                 ${asOfDate !== undefined ? sql`AND r.entry_date <= ${asOfDate}::date` : sql``}
            )
       )
     LIMIT 1`.execute(ctx.trx);
  return rows[0]?.id ?? null;
}

async function refuseSupplierPaymentConflict(ctx: QueryContext, documentId: string): Promise<void> {
  const lowerId = documentId.toLowerCase();
  const activePayment = await ctx.trx
    .selectFrom('ludy_finance.supplier_payment')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('purchase_document_id', '=', lowerId)
    .where('status', 'in', ['approved', 'paid'])
    .executeTakeFirst();
  if (activePayment) {
    throw new DomainError('SUPPLIER_PAYMENT_EXISTS', 409, 'Hóa đơn mua vào này đã có khoản chi nhà cung cấp được duyệt');
  }
  const pendingPaymentProposal = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', SUPPLIER_PAYMENT_COMMAND)
    .where('status', '=', 'pending')
    .where(sql<string>`pg_catalog.lower(payload->>'purchaseDocumentId')`, '=', lowerId)
    .executeTakeFirst();
  if (pendingPaymentProposal) {
    throw new DomainError('SUPPLIER_PAYMENT_PENDING', 409, 'Hóa đơn mua vào này đang có đề xuất chi chờ duyệt', {
      proposalId: pendingPaymentProposal.id,
    });
  }
  const claimed = await ctx.trx
    .selectFrom('ludy_finance.expense_claim_line as ecl')
    .innerJoin('ludy_finance.expense_claim as ec', (join) => join.onRef('ec.org_id', '=', 'ecl.org_id').onRef('ec.id', '=', 'ecl.claim_id'))
    .select('ec.id')
    .where('ecl.org_id', '=', ctx.orgId)
    .where('ecl.purchase_document_id', '=', lowerId)
    .where('ec.status', 'not in', ['cancelled', 'rejected'])
    .executeTakeFirst();
  if (claimed) {
    throw new DomainError('SUPPLIER_PAYMENT_EXISTS', 409, 'Hóa đơn mua vào này đã được gắn với đề nghị quyết toán / hoàn chi nhân viên');
  }
}

/**
 * Deterministic lookup of the most-used active bank fee account (e.g. 6425 / 6422) strictly from
 * prior approved, unreversed net-of-fee bank settlement vouchers in the same org and legal entity.
 * Excludes FX-loss lines and ordinary bank expenses. Zero PII, works 100% with AI off.
 */
export async function learnedBankFeeAccount(
  ctx: QueryContext,
  legalEntityId: string,
  date: string,
): Promise<string | null> {
  const regime = regimeOf(await booksOn(ctx, legalEntityId, date));
  const candidates = isInternationalRegime(regime) ? INTL_BANK_FEE_ACCOUNTS : LEARNABLE_BANK_FEE_ACCOUNTS;
  const activeChart = await chartAccounts(ctx, [...candidates], { legalEntityId, date });
  const usableCodes = candidates.filter((code) => activeChart.get(code)?.active === true);
  if (usableCodes.length === 0) return null;

  const { rows } = await sql<{ account_code: string }>`
    SELECT l.account_code
      FROM ludy_finance.cash_voucher v
      JOIN ludy_kernel.proposal q
        ON q.org_id = v.org_id
       AND q.id = v.proposal_id
       AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') = 'object'
      JOIN ludy_finance.journal_entry e
        ON e.org_id = v.org_id
       AND e.source_type = ${VOUCHER_SOURCE}
       AND e.source_id = v.id
       AND e.reverses_entry_id IS NULL
       AND ${latestRevision('e')}
      JOIN ludy_finance.journal_line l
        ON l.org_id = e.org_id
       AND l.entry_id = e.id
       AND l.debit > 0
       AND l.account_code = ANY(${usableCodes}::text[])
     WHERE v.org_id = ${ctx.orgId}::uuid
       AND v.legal_entity_id = ${legalEntityId}::uuid
       AND v.voucher_type IN ('bank_credit', 'bank_debit')
       AND v.bank_line_id IS NOT NULL
       AND v.fx_settlements IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
       )
     GROUP BY l.account_code
     ORDER BY pg_catalog.count(*) DESC, pg_catalog.max(v.voucher_date) DESC, l.account_code ASC
     LIMIT 1`.execute(ctx.trx);

  return rows[0]?.account_code ?? null;
}

/**
 * Resolves the fee account to suggest or use: explicit input -> learned prior fee account -> 6425 (if active in chart) -> 6422.
 */
async function resolveFeeAccount(
  ctx: QueryContext,
  legalEntityId: string,
  date: string,
  explicitFeeAccount?: string,
): Promise<{ account: string; source: 'explicit' | 'learned' | 'default' }> {
  if (explicitFeeAccount) {
    return { account: explicitFeeAccount, source: 'explicit' };
  }
  const learned = await learnedBankFeeAccount(ctx, legalEntityId, date);
  if (learned) {
    return { account: learned, source: 'learned' };
  }
  const regime = regimeOf(await booksOn(ctx, legalEntityId, date));
  if (isInternationalRegime(regime)) {
    return { account: accountFor(regime, 'operating_expense'), source: 'default' };
  }
  const chart = await chartAccounts(ctx, [DEFAULT_BANK_FEE_ACCOUNT, DEFAULT_BANK_FEE_ACCOUNT_TT133], { legalEntityId, date });
  if (chart.get(DEFAULT_BANK_FEE_ACCOUNT)?.active === true) {
    return { account: DEFAULT_BANK_FEE_ACCOUNT, source: 'default' };
  }
  return { account: DEFAULT_BANK_FEE_ACCOUNT_TT133, source: 'default' };
}

type SingleInvoiceOpenLookup =
  | { status: 'found'; open: string }
  | { status: 'truncated' };

async function computeSingleInvoiceOpenAmount(
  ctx: QueryContext,
  params: {
    legalEntityId: string;
    partyGroupId: string;
    direction: 'sale' | 'purchase';
    documentId: string;
    invoiceDate: string;
    asOfDate: string;
  },
): Promise<SingleInvoiceOpenLookup> {
  const isSale = params.direction === 'sale';
  const regime = regimeOf(await booksOn(ctx, params.legalEntityId, params.asOfDate));
  const controlPrefix = isInternationalRegime(regime)
    ? accountFor(regime, isSale ? 'accounts_receivable' : 'accounts_payable')
    : isSale
      ? '131'
      : '331';
  const deltaSql = isSale ? sql`l.debit - l.credit` : sql`l.credit - l.debit`;
  const partyGroupIdsSql = sql`SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${params.partyGroupId}::uuid OR pg.duplicate_of = ${params.partyGroupId}::uuid)`;

  const { rows: balRows } = await sql<{ current_bal: string; asof_bal: string }>`
    SELECT coalesce(pg_catalog.sum(${deltaSql}), 0)::text AS current_bal,
           coalesce(pg_catalog.sum(${deltaSql}) FILTER (WHERE e.entry_date <= ${params.asOfDate}::date), 0)::text AS asof_bal
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${params.legalEntityId}::uuid
       AND ${prefixConditionSql(sql.ref('l.account_code'), controlPrefix)}
       AND l.party_id IN (${partyGroupIdsSql})`.execute(ctx.trx);

  const currentBal = money(balRows[0]?.current_bal ?? '0');
  const asOfBal = money(balRows[0]?.asof_bal ?? '0');
  const effectiveCap = Decimal.min(Decimal.max(currentBal, 0), Decimal.max(asOfBal, 0));
  if (effectiveCap.lessThanOrEqualTo(0)) return { status: 'found', open: '0' };

  let remainingBalance = effectiveCap.toFixed();
  let cursor: { date: string; id: string } | null = null;
  let exhausted = false;
  const targetKey = params.documentId.toLowerCase();

  for (let page = 0; page < INVOICE_PAGES_MAX && !exhausted && new Decimal(remainingBalance).greaterThan(0); page++) {
    let query = ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
      .select(['d.id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.total'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', params.legalEntityId)
      .where(sql<boolean>`d.party_id IN (${partyGroupIdsSql})`)
      .where('d.direction', '=', params.direction)
      .where('d.total', '>', '0')
      .where('d.invoice_date', '>=', params.invoiceDate)
      .where('d.invoice_date', '<=', params.asOfDate)
      .where('v.document_id', 'is', null)
      .where(
        sql<boolean>`exists (select 1 from ludy_finance.journal_entry je where je.org_id = d.org_id and je.source_type = 'finance.purchase_document' and je.source_id = d.id and je.reverses_entry_id is null and je.entry_date <= ${params.asOfDate}::date)`,
      );
    if (cursor) {
      query = query.where(sql<boolean>`(d.invoice_date, d.id) < (${cursor.date}::date, ${cursor.id}::uuid)`);
    }
    const fetched = await query
      .orderBy('d.invoice_date', 'desc')
      .orderBy('d.id', 'desc')
      .limit(INVOICE_PAGE_SIZE + 1)
      .execute();
    const hasMore = fetched.length > INVOICE_PAGE_SIZE;
    const pageRows = hasMore ? fetched.slice(0, INVOICE_PAGE_SIZE) : fetched;
    if (!hasMore) exhausted = true;
    if (pageRows.length === 0) break;

    const last = pageRows[pageRows.length - 1]!;
    cursor = { date: last.invoice_date, id: last.id };

    const docIds = pageRows.map((r) => r.id);
    const fxSettled = await settledFxAmountsByDocument(ctx, docIds, params.asOfDate);
    const named = isSale
      ? await namedReceiptsByDocument(ctx, docIds, params.asOfDate)
      : await namedPaymentsByDocument(ctx, docIds, params.asOfDate);

    const rows: MultiMatchInvoiceRow[] = pageRows.map((r) => {
      const key = r.id.toLowerCase();
      const settled = new Decimal(0)
        .plus(fxSettled.get(r.id)?.settledBookVnd ?? fxSettled.get(key)?.settledBookVnd ?? 0)
        .plus(named.get(key) ?? 0);
      return {
        id: r.id,
        series: r.invoice_series,
        number: r.invoice_number,
        date: r.invoice_date,
        total: new Decimal(r.total).toFixed(),
        settled: settled.toFixed(),
      };
    });
    const laid = layOpenInvoices(remainingBalance, rows);
    remainingBalance = laid.remainingBalance;
    const hit = laid.invoices.find((inv) => inv.id.toLowerCase() === targetKey);
    if (hit) {
      // Cap by all-time named settlements (without asOfDate) so a backdated feeSettlement cannot
      // double-settle an invoice already settled by a later-dated voucher (mirror invoice-allocations.ts).
      const targetRow = rows.find((r) => r.id.toLowerCase() === targetKey);
      const namedAllTime = isSale
        ? await namedReceiptsByDocument(ctx, [params.documentId])
        : await namedPaymentsByDocument(ctx, [params.documentId]);
      const remainingAllTime = targetRow
        ? Decimal.max(money(targetRow.total).minus(namedAllTime.get(targetKey) ?? money(0)), 0)
        : money(hit.open);
      return { status: 'found', open: Decimal.min(money(hit.open), currentBal, remainingAllTime).toFixed() };
    }
    if (pageRows.some((r) => r.id.toLowerCase() === targetKey)) {
      return { status: 'found', open: '0' };
    }
  }

  if (!exhausted && new Decimal(remainingBalance).greaterThan(0)) {
    return { status: 'truncated' };
  }
  return { status: 'found', open: '0' };
}

function unwrapInvoiceOpenAmount(lookup: SingleInvoiceOpenLookup): string {
  if (lookup.status === 'truncated') {
    throw new DomainError(
      'TOO_MANY_ITEMS',
      422,
      `Đối tượng có hơn ${INVOICE_PAGE_SIZE * INVOICE_PAGES_MAX} hóa đơn mới hơn hóa đơn cần tất toán; hãy đối chiếu thủ công`,
      { limit: INVOICE_PAGE_SIZE * INVOICE_PAGES_MAX },
    );
  }
  if (money(lookup.open).lessThanOrEqualTo(0)) {
    throw new DomainError('INVOICE_ALREADY_SETTLED', 409, 'Hóa đơn này đã được tất toán hết công nợ tại ngày sao kê');
  }
  return lookup.open;
}

/**
 * Validates `feeSettlement` carried on a `finance.voucher.record` proposal during both prepare and approval
 * (under advisory locks in cash-voucher.ts). Ensures bankLineId is present, single control line, no FX/counter-line
 * or invoiceAllocations conflict, no supplier_payment conflict on purchases, open invoice matches exact open amount,
 * fee is within default tolerance, and no duplicate pending proposal targets the same invoice.
 */
export async function validateVoucherFeeSettlement(
  ctx: QueryContext,
  params: {
    type: VoucherType;
    date: string;
    cashAccount: string;
    legalEntityId: string;
    partyGroupId: string | null;
    bankLineId: string | undefined;
    counterBankLineId: string | undefined;
    lines: ReadonlyArray<{ account: string; amount: string; fxSettlement?: unknown }>;
    hasInvoiceAllocations: boolean;
    feeSettlement: VoucherBankFeeSettlement;
    excludeProposalId?: string | null;
  },
): Promise<void> {
  if (params.type !== 'bank_credit' && params.type !== 'bank_debit') {
    throwSettlementProblem('CASH_ACCOUNT_TYPE');
  }
  if (!params.bankLineId || params.counterBankLineId) {
    throw new DomainError(
      'BANK_FEE_SETTLEMENT_INVALID',
      422,
      'Tất toán kèm phí ngân hàng bắt buộc gắn với một dòng sao kê đơn lẻ',
    );
  }
  if (params.hasInvoiceAllocations) {
    throw new DomainError(
      'BANK_FEE_SETTLEMENT_INVALID',
      422,
      'Chứng từ tất toán kèm phí ngân hàng không được kết hợp với phân bổ nhiều hóa đơn (invoiceAllocations)',
    );
  }
  if (params.lines.length !== 1 || params.lines[0]!.fxSettlement !== undefined) {
    throw new DomainError(
      'BANK_FEE_SETTLEMENT_INVALID',
      422,
      'Chứng từ tất toán kèm phí ngân hàng phải có đúng một dòng công nợ VND (131/331)',
    );
  }
  if (!params.partyGroupId) {
    throw new DomainError('PARTY_NOT_FOUND', 422, 'Tất toán kèm phí ngân hàng cần chọn đối tượng công nợ');
  }

  const inflow = isInflow(params.type);
  const direction: 'sale' | 'purchase' = inflow ? 'sale' : 'purchase';
  const regime = regimeOf(await booksOn(ctx, params.legalEntityId, params.date));
  const intl = isInternationalRegime(regime);
  const expectedControlRoot = intl
    ? accountFor(regime, inflow ? 'accounts_receivable' : 'accounts_payable')
    : inflow
      ? '131'
      : '331';
  if (intl ? params.lines[0]!.account !== expectedControlRoot : params.lines[0]!.account.slice(0, 3) !== expectedControlRoot) {
    throwSettlementProblem('CONTROL_ACCOUNT_INVALID');
  }

  // Re-read the bank statement line directly under lock so fee validation never relies solely on
  // the stored voucher line amount (defense-in-depth alongside checkBankLineVoucher and DB trigger).
  const bankLine = await findBankLine(ctx, params.bankLineId);
  if (!bankLine || bankLine.legalEntityId !== params.legalEntityId) {
    throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
  }
  const signedVoucherAmount = inflow ? voucherTotal(params.lines) : `-${voucherTotal(params.lines)}`;
  if (!money(bankLine.amount).equals(money(signedVoucherAmount))) {
    throw new DomainError(
      'BANK_FEE_SETTLEMENT_STALE',
      409,
      'Số tiền chứng từ không khớp dòng sao kê ngân hàng hiện tại; hãy lập lại đề xuất tất toán phí',
    );
  }

  const fee = params.feeSettlement;
  // Serialize concurrent fee-settlement proposals targeting the same invoice across different bank lines.
  await lockFxDocument(ctx, fee.documentId.toLowerCase());
  await refusePendingFeeProposalForDocument(ctx, fee.documentId, params.excludeProposalId);

  const partyGroupIdsSql = sql`SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${params.partyGroupId}::uuid OR pg.duplicate_of = ${params.partyGroupId}::uuid)`;

  const doc = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
    .select(['d.id', 'd.direction', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.currency'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.id', '=', fee.documentId.toLowerCase())
    .where('d.legal_entity_id', '=', params.legalEntityId)
    .where(sql<boolean>`d.party_id IN (${partyGroupIdsSql})`)
    .where('d.direction', '=', direction)
    .where('v.document_id', 'is', null)
    .where(
      sql<boolean>`exists (select 1 from ludy_finance.journal_entry je where je.org_id = d.org_id and je.source_type = 'finance.purchase_document' and je.source_id = d.id and je.reverses_entry_id is null and je.entry_date <= ${params.date}::date)`,
    )
    .executeTakeFirst();

  if (!doc) {
    throw new DomainError('INVOICE_NOT_FOUND', 404, 'Không tìm thấy hóa đơn đã ghi sổ thuộc đối tượng và pháp nhân này tại ngày sao kê');
  }

  if (direction === 'purchase') {
    await refuseSupplierPaymentConflict(ctx, doc.id);
  }

  const openNow = unwrapInvoiceOpenAmount(
    await computeSingleInvoiceOpenAmount(ctx, {
      legalEntityId: params.legalEntityId,
      partyGroupId: params.partyGroupId,
      direction,
      documentId: doc.id,
      invoiceDate: doc.invoice_date,
      asOfDate: params.date,
    }),
  );
  if (!money(openNow).equals(money(fee.invoiceOpenAmount))) {
    throw new DomainError(
      'BANK_FEE_SETTLEMENT_STALE',
      409,
      'Số dư công nợ còn mở của hóa đơn đã thay đổi từ khi lập đề xuất; hãy lập lại đề xuất tất toán phí',
      { expected: openNow, requested: fee.invoiceOpenAmount },
    );
  }

  const bookCurrency = await orgBookCurrency(ctx);
  const lockedThrough = await periodLockedThrough(ctx, params.legalEntityId);
  const built = buildBankFeeSettlementPlan({
    direction,
    currency: doc.currency,
    bookCurrency,
    bankLineDate: params.date,
    lockedThrough,
    bankLineAmount: bankLine.amount,
    invoiceOpenAmount: openNow,
    cashAccount: params.cashAccount,
    controlAccount: params.lines[0]!.account,
    feeAccount: fee.feeAccount,
    invoiceSeries: doc.invoice_series,
    invoiceNumber: doc.invoice_number,
    regime,
  });
  if (!built.ok) {
    throwSettlementProblem(built.problems[0]!, {
      lockedThrough,
      entryDate: params.date,
      toleranceMax: built.toleranceMax,
      feeAmount: built.feeAmount,
      bookCurrency,
    });
  }
  if (!money(built.plan.feeAmount).equals(money(fee.feeAmount))) {
    throw new DomainError(
      'BANK_FEE_SETTLEMENT_STALE',
      409,
      'Số tiền phí ngân hàng không khớp với chênh lệch thực tế giữa sao kê và hóa đơn',
    );
  }
}

interface ValidatedSettlement {
  legalEntityId: string;
  line: { id: string; bankAccount: string; date: string; amount: string; description: string };
  doc: { id: string; direction: 'sale' | 'purchase'; series: string; number: string; date: string; currency: string };
  party: { id: string; name: string; taxCode: string | null };
  feeAccountSource: 'explicit' | 'learned' | 'default';
  plan: BankFeeSettlementPlan;
}

async function validateSettlement(
  ctx: CommandContext,
  input: {
    bankLineId: string;
    documentId: string;
    feeAccount?: string | undefined;
    controlAccount?: string | undefined;
    description?: string | undefined;
    legalEntityId?: string | undefined;
  },
): Promise<ValidatedSettlement> {
  // Deterministic lock order matching cash-voucher.ts & supplier-payment.ts: bank_line -> document.
  await lockBankLines(ctx, [input.bankLineId]);

  const line = await findBankLine(ctx, input.bankLineId);
  if (!line || (input.legalEntityId !== undefined && line.legalEntityId !== input.legalEntityId)) {
    throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
  }
  const legalEntityId = await resolveLegalEntity(ctx, line.legalEntityId);

  const state = (await bankLineStates(ctx, [line.id])).get(line.id);
  if (state?.status === 'matched') {
    throw new DomainError('BANK_LINE_MATCHED', 409, `Dòng sao kê này đã có chứng từ ${state.code}`, {
      voucherId: state.voucherId,
      code: state.code,
    });
  }
  if (state?.status === 'proposed') {
    throw new DomainError('BANK_LINE_PROPOSED', 409, 'Dòng sao kê này đang có chứng từ chờ duyệt', {
      proposalId: state.proposalId,
    });
  }

  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  if (lockedThrough && line.date <= lockedThrough) {
    throwSettlementProblem('PERIOD_LOCKED', { lockedThrough, entryDate: line.date });
  }

  const doc = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
    .select(['d.id', 'd.party_id', 'd.direction', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.currency', 'd.legal_entity_id'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.id', '=', input.documentId.toLowerCase())
    .where('d.legal_entity_id', '=', legalEntityId)
    .where('v.document_id', 'is', null)
    .where(
      sql<boolean>`exists (select 1 from ludy_finance.journal_entry je where je.org_id = d.org_id and je.source_type = 'finance.purchase_document' and je.source_id = d.id and je.reverses_entry_id is null and je.entry_date <= ${line.date}::date)`,
    )
    .executeTakeFirst();

  if (!doc || (doc.direction !== 'sale' && doc.direction !== 'purchase')) {
    throw new DomainError(
      'INVOICE_NOT_FOUND',
      404,
      'Không tìm thấy hóa đơn đã ghi sổ thuộc pháp nhân này tại ngày sao kê',
    );
  }

  const party = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'tax_code', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', doc.party_id)
    .executeTakeFirst();
  if (!party) {
    throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy đối tượng của hóa đơn');
  }

  const partyGroupId = party.duplicate_of ?? party.id;
  // Serialize concurrent proposals targeting the same invoice across different bank lines.
  await lockFxDocument(ctx, doc.id.toLowerCase());
  await refusePendingFeeProposalForDocument(ctx, doc.id);

  if (doc.direction === 'purchase') {
    await refuseSupplierPaymentConflict(ctx, doc.id);
  }

  const invoiceOpenAmount = unwrapInvoiceOpenAmount(
    await computeSingleInvoiceOpenAmount(ctx, {
      legalEntityId,
      partyGroupId,
      direction: doc.direction,
      documentId: doc.id,
      invoiceDate: doc.invoice_date,
      asOfDate: line.date,
    }),
  );

  const bookCurrency = await orgBookCurrency(ctx);
  const regime = regimeOf(await booksOn(ctx, legalEntityId, line.date));
  const { account: feeAccount, source: feeAccountSource } = await resolveFeeAccount(ctx, legalEntityId, line.date, input.feeAccount);

  const built = buildBankFeeSettlementPlan({
    direction: doc.direction,
    currency: doc.currency,
    bookCurrency,
    bankLineDate: line.date,
    lockedThrough,
    bankLineAmount: line.amount,
    invoiceOpenAmount,
    cashAccount: line.bankAccount,
    controlAccount: input.controlAccount,
    feeAccount,
    invoiceSeries: doc.invoice_series,
    invoiceNumber: doc.invoice_number,
    description: input.description,
    regime,
  });
  if (!built.ok) {
    throwSettlementProblem(built.problems[0]!, {
      lockedThrough,
      entryDate: line.date,
      toleranceMax: built.toleranceMax,
      feeAmount: built.feeAmount,
      bookCurrency,
    });
  }

  await assertUsableAccounts(
    ctx,
    [built.plan.cashAccount, built.plan.controlAccount, built.plan.feeAccount],
    { legalEntityId, date: line.date },
  );

  return {
    legalEntityId,
    line: {
      id: line.id,
      bankAccount: line.bankAccount,
      date: line.date,
      amount: line.amount,
      description: line.description,
    },
    doc: {
      id: doc.id,
      direction: doc.direction,
      series: doc.invoice_series,
      number: doc.invoice_number,
      date: doc.invoice_date,
      currency: doc.currency,
    },
    party: { id: party.id, name: party.name, taxCode: party.tax_code },
    feeAccountSource,
    plan: built.plan,
  };
}

/**
 * R1 command: validates a net-of-fee bank settlement under advisory locks and queues a human-approved
 * `finance.voucher.record` proposal in `ludy_kernel.proposal` carrying `bankLineId` + `feeSettlement`.
 * While pending, `bankLineStates` immediately reports `status: 'proposed'` (blocking duplicate proposals);
 * when a human approves the proposal in Inbox (R3, four-eyes, fresh MFA), `finance.voucher.record` posts
 * the balanced 3-line cash_voucher + journal_entry, links `cash_voucher.bank_line_id`, zeroes TK 131/331,
 * and auto-closes any linked `document_request_item` rows.
 */
export const bankMatchWithFee = defineCommand({
  name: 'finance.bank.match_with_fee',
  input: zBankMatchWithFeeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  handler: async (ctx, input): Promise<BankMatchWithFeeResult> => {
    const validated = await validateSettlement(ctx, input);
    const { legalEntityId, line, doc, party, feeAccountSource, plan } = validated;

    const controlLine = plan.journalLines.find((j) => j.partyLine);
    const voucherRequest: CashVoucherRequest = {
      type: plan.voucherType,
      date: line.date,
      cashAccount: plan.cashAccount,
      partyId: party.id,
      ...(input.personName?.trim() ? { personName: input.personName.trim() } : {}),
      description: plan.description,
      lines: [
        {
          account: plan.controlAccount,
          amount: plan.bankAmount,
          memo: controlLine?.memo ?? plan.description,
        },
      ],
      bankLineId: line.id,
      feeSettlement: {
        documentId: doc.id,
        feeAccount: plan.feeAccount,
        feeAmount: plan.feeAmount,
        invoiceOpenAmount: plan.invoiceOpenAmount,
      },
      legalEntityId,
    };

    const { proposalId } = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: VOUCHER_COMMAND,
      input: voucherRequest,
    });

    ctx.audit({
      proposal_id: proposalId,
      direction: plan.direction,
      bank_line_id: line.id,
      document_id: doc.id,
      fee_account: plan.feeAccount,
      fee_account_source: feeAccountSource,
      bank_amount: plan.bankAmount,
      invoice_open_amount: plan.invoiceOpenAmount,
      fee_amount: plan.feeAmount,
      legal_entity_id: legalEntityId,
    });

    return {
      proposalId,
      direction: plan.direction,
      bankLineId: line.id,
      documentId: doc.id,
      partyId: party.id,
      cashAccount: plan.cashAccount,
      controlAccount: plan.controlAccount,
      feeAccount: plan.feeAccount,
      feeAccountSource,
      bankAmount: plan.bankAmount,
      invoiceOpenAmount: plan.invoiceOpenAmount,
      feeAmount: plan.feeAmount,
      remainingOpenAmount: plan.remainingOpenAmount,
    };
  },
});

const CONFIDENCE_RANK: Record<BankFeeSettlementCandidate['confidence'], number> = {
  high: 0,
  medium: 1,
  low: 2,
};

/**
 * Deterministic candidate finder surfacing unmatched open bank lines whose amount matches an open VND
 * invoice within the default fee tolerance: 0 < delta <= max(50,000 VND, 2% of invoiceOpenAmount).
 * Bounded reads, zero N+1 queries, works 100% with AI off.
 */
export const bankFeeSettlementCandidates = defineQuery({
  name: 'finance.bank.fee_settlement_candidates',
  input: zBankFeeSettlementCandidatesInput,
  access: STAFF,
  handler: async (ctx, input): Promise<BankFeeSettlementCandidates> => {
    const bookCurrency = await orgBookCurrency(ctx);
    const scale = minorUnits(bookCurrency);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const limit = input.limit ?? BANK_FEE_SETTLEMENT_CANDIDATES_MAX;

    let periodBounds: { from: string; to: string } | null = null;
    if (input.period) {
      periodBounds = ledgerPeriod(input.period, await fiscalYearEndMonthForPeriod(ctx, input.period, legalEntityId));
    }

    let lineQuery = ctx.trx
      .selectFrom('ludy_finance.bank_line as bl')
      .select(['bl.id', 'bl.bank_account', 'bl.value_date', 'bl.description', 'bl.bank_ref', 'bl.amount'])
      .where('bl.org_id', '=', ctx.orgId)
      .where('bl.legal_entity_id', '=', legalEntityId)
      .where(openBankLine('bl', BANK_LINE_PENDING_COMMANDS));

    if (input.bankAccount) {
      lineQuery = lineQuery.where('bl.bank_account', '=', input.bankAccount);
    }
    if (periodBounds) {
      lineQuery = lineQuery.where('bl.value_date', '>=', periodBounds.from).where('bl.value_date', '<=', periodBounds.to);
    }

    const fetchedLines = await lineQuery
      .orderBy('bl.value_date', 'desc')
      .orderBy('bl.id', 'desc')
      .limit(limit + 1)
      .execute();

    const truncatedLines = fetchedLines.length > limit;
    const rawLines = truncatedLines ? fetchedLines.slice(0, limit) : fetchedLines;
    const validLines = rawLines.filter((l) => {
      const d = new Decimal(l.amount);
      return !d.isZero() && d.decimalPlaces() <= scale;
    });

    if (validLines.length === 0) {
      return { legalEntityId, candidates: [], truncated: truncatedLines };
    }

    // Batched candidate preview computes party open balances as of maxDate (the newest open bank line)
    // to keep the query strictly O(1) round-trips; match_with_fee and finance.voucher.record always
    // re-validate exact per-line-date open amounts under advisory locks before proposing or posting.
    const maxDate = validLines.reduce((max, l) => (l.value_date > max ? l.value_date : max), validLines[0]!.value_date);
    const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
    const books = await booksOn(ctx, legalEntityId, maxDate);
    const regime = regimeOf(books);
    const arPrefix = isInternationalRegime(regime) ? accountFor(regime, 'accounts_receivable') : '131';
    const apPrefix = isInternationalRegime(regime) ? accountFor(regime, 'accounts_payable') : '331';
    const resolvedFee = await resolveFeeAccount(ctx, legalEntityId, maxDate);
    const feeAccountSource: 'learned' | 'default' = resolvedFee.source === 'learned' ? 'learned' : 'default';

    // Single batched read of parties with open AR or AP balances in this legal entity (deterministic ORDER BY).
    const { rows: balanceRows } = await sql<{
      party_group_id: string;
      open131: string;
      open331: string;
    }>`
      SELECT coalesce(p.duplicate_of, p.id)::text AS party_group_id,
             coalesce(pg_catalog.sum(CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), arPrefix)} THEN l.debit - l.credit ELSE 0 END), 0)::text AS open131,
             coalesce(pg_catalog.sum(CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), apPrefix)} THEN l.credit - l.debit ELSE 0 END), 0)::text AS open331
        FROM ludy_finance.journal_line l
        JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
        JOIN ludy_kernel.party p ON p.org_id = l.org_id AND p.id = l.party_id
       WHERE l.org_id = ${ctx.orgId}::uuid
         AND l.legal_entity_id = ${legalEntityId}::uuid
         AND (${prefixConditionSql(sql.ref('l.account_code'), arPrefix)} OR ${prefixConditionSql(sql.ref('l.account_code'), apPrefix)})
         AND e.entry_date <= ${maxDate}::date
       GROUP BY coalesce(p.duplicate_of, p.id)
      HAVING coalesce(pg_catalog.sum(CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), arPrefix)} THEN l.debit - l.credit ELSE 0 END), 0) > 0
          OR coalesce(pg_catalog.sum(CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), apPrefix)} THEN l.credit - l.debit ELSE 0 END), 0) > 0
       ORDER BY coalesce(p.duplicate_of, p.id) ASC
       LIMIT ${CANDIDATE_OPEN_PARTIES_MAX + 1}`.execute(ctx.trx);

    const truncatedParties = balanceRows.length > CANDIDATE_OPEN_PARTIES_MAX;
    const activeBalances = truncatedParties ? balanceRows.slice(0, CANDIDATE_OPEN_PARTIES_MAX) : balanceRows;
    if (activeBalances.length === 0) {
      return { legalEntityId, candidates: [], truncated: truncatedLines || truncatedParties };
    }

    const partyGroupIds = activeBalances.map((b) => b.party_group_id);
    const open131ByGroup = new Map(activeBalances.map((b) => [b.party_group_id, b.open131]));
    const open331ByGroup = new Map(activeBalances.map((b) => [b.party_group_id, b.open331]));

    // Single batched read of posted, non-voided invoices (all currencies laid against balance, then filtered to VND
    // after layOpenInvoices so mixed FX + VND parties do not misattribute balances).
    const { rows: docRows } = await sql<{
      id: string;
      party_id: string;
      party_group_id: string;
      party_name: string;
      party_tax_code: string | null;
      direction: 'sale' | 'purchase';
      currency: string;
      invoice_series: string;
      invoice_number: string;
      invoice_date: string;
      total: string;
    }>`
      SELECT d.id::text AS id,
             d.party_id::text AS party_id,
             coalesce(pa.duplicate_of, pa.id)::text AS party_group_id,
             pa.name AS party_name,
             pa.tax_code AS party_tax_code,
             d.direction,
             d.currency,
             d.invoice_series,
             d.invoice_number,
             pg_catalog.to_char(d.invoice_date, 'YYYY-MM-DD') AS invoice_date,
             d.total::text AS total
        FROM ludy_finance.purchase_document d
        JOIN ludy_kernel.party pa ON pa.org_id = d.org_id AND pa.id = d.party_id
        LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = d.org_id AND v.document_id = d.id
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.legal_entity_id = ${legalEntityId}::uuid
         AND coalesce(pa.duplicate_of, pa.id) = ANY(${partyGroupIds}::uuid[])
         AND d.direction IN ('sale', 'purchase')
         AND d.total > 0
         AND d.invoice_date <= ${maxDate}::date
         AND v.document_id IS NULL
         AND EXISTS (
           SELECT 1 FROM ludy_finance.journal_entry je
            WHERE je.org_id = d.org_id
              AND je.source_type = 'finance.purchase_document'
              AND je.source_id = d.id
              AND je.reverses_entry_id IS NULL
              AND je.entry_date <= ${maxDate}::date
         )
       ORDER BY d.invoice_date DESC, d.id DESC
       LIMIT ${CANDIDATE_INVOICES_MAX + 1}`.execute(ctx.trx);

    const truncatedDocs = docRows.length > CANDIDATE_INVOICES_MAX;
    const docs = truncatedDocs ? docRows.slice(0, CANDIDATE_INVOICES_MAX) : docRows;

    const saleDocIds = docs.filter((d) => d.direction === 'sale').map((d) => d.id);
    const purchaseDocIds = docs.filter((d) => d.direction === 'purchase').map((d) => d.id);
    const [fxSettled, namedSales, namedPurchases] = await Promise.all([
      settledFxAmountsByDocument(ctx, docs.map((d) => d.id), maxDate),
      saleDocIds.length > 0 ? namedReceiptsByDocument(ctx, saleDocIds, maxDate) : Promise.resolve(new Map<string, string>()),
      purchaseDocIds.length > 0 ? namedPaymentsByDocument(ctx, purchaseDocIds, maxDate) : Promise.resolve(new Map<string, string>()),
    ]);

    interface OpenDoc {
      id: string;
      partyId: string;
      partyName: string;
      partyTaxCode: string | null;
      direction: 'sale' | 'purchase';
      series: string;
      number: string;
      date: string;
      openAmount: string;
      openDec: DecimalValue;
    }

    const grouped = new Map<string, typeof docs>();
    for (const d of docs) {
      const key = `${d.party_group_id}:${d.direction}`;
      const list = grouped.get(key);
      if (list) list.push(d);
      else grouped.set(key, [d]);
    }

    const openSales: OpenDoc[] = [];
    const openPurchases: OpenDoc[] = [];
    for (const [key, list] of grouped) {
      const [groupId, dir] = key.split(':') as [string, 'sale' | 'purchase'];
      const bal = dir === 'sale' ? (open131ByGroup.get(groupId) ?? '0') : (open331ByGroup.get(groupId) ?? '0');
      if (money(bal).lessThanOrEqualTo(0)) continue;
      const metaById = new Map(list.map((d) => [d.id.toLowerCase(), d]));
      const laid = layOpenInvoices(
        bal,
        list.map((d) => {
          const dk = d.id.toLowerCase();
          const named = dir === 'sale' ? namedSales.get(dk) : namedPurchases.get(dk);
          const settled = new Decimal(0)
            .plus(fxSettled.get(d.id)?.settledBookVnd ?? fxSettled.get(dk)?.settledBookVnd ?? 0)
            .plus(named ?? 0);
          return {
            id: d.id,
            series: d.invoice_series,
            number: d.invoice_number,
            date: d.invoice_date,
            total: new Decimal(d.total).toFixed(),
            settled: settled.toFixed(),
          };
        }),
      );
      for (const inv of laid.invoices) {
        const meta = metaById.get(inv.id.toLowerCase());
        if (!meta || meta.currency.trim().toUpperCase() !== bookCurrency) continue;
        const item: OpenDoc = {
          id: meta.id,
          partyId: meta.party_id,
          partyName: meta.party_name,
          partyTaxCode: meta.party_tax_code,
          direction: dir,
          series: meta.invoice_series,
          number: meta.invoice_number,
          date: meta.invoice_date,
          openAmount: inv.open,
          openDec: money(inv.open),
        };
        if (dir === 'sale') openSales.push(item);
        else openPurchases.push(item);
      }
    }

    openSales.sort((a, b) => a.openDec.comparedTo(b.openDec));
    openPurchases.sort((a, b) => a.openDec.comparedTo(b.openDec));

    const lowerBound = (pool: readonly OpenDoc[], minVal: DecimalValue): number => {
      let lo = 0;
      let hi = pool.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (pool[mid]!.openDec.lessThan(minVal)) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };

    const rawMatches: Array<{
      line: (typeof validLines)[number];
      isSale: boolean;
      doc: OpenDoc;
      plan: BankFeeSettlementPlan;
      lineMatchCount: number;
    }> = [];
    const docMatchCounts = new Map<string, number>();

    for (const line of validLines) {
      const signed = new Decimal(line.amount);
      const lineAbs = signed.abs();
      const isSale = signed.isPositive();
      const pool = isSale ? openSales : openPurchases;
      const lineMatches: Array<{ doc: OpenDoc; plan: BankFeeSettlementPlan }> = [];

      const minFloor = defaultBankFeeToleranceMin(bookCurrency);
      // Exact Decimal amount-range pre-filter with outer rounding margin before calling buildBankFeeSettlementPlan.
      const minOpen = isSale
        ? lineAbs
        : Decimal.min(lineAbs.minus(minFloor), lineAbs.div('1.02')).floor();
      const maxOpen = isSale
        ? Decimal.max(lineAbs.plus(minFloor), lineAbs.div('0.98')).ceil()
        : lineAbs;

      for (let i = lowerBound(pool, minOpen); i < pool.length; i++) {
        const doc = pool[i]!;
        if (doc.openDec.greaterThan(maxOpen)) break;
        if (isSale ? doc.openDec.lessThanOrEqualTo(lineAbs) : doc.openDec.greaterThanOrEqualTo(lineAbs)) continue;
        if (doc.date > line.value_date) continue;
        const built = buildBankFeeSettlementPlan({
          direction: doc.direction,
          currency: bookCurrency,
          bookCurrency,
          bankLineDate: line.value_date,
          lockedThrough,
          bankLineAmount: canonical(signed),
          invoiceOpenAmount: doc.openAmount,
          cashAccount: line.bank_account,
          feeAccount: resolvedFee.account,
          invoiceSeries: doc.series,
          invoiceNumber: doc.number,
          regime,
        });
        if (built.ok) {
          lineMatches.push({ doc, plan: built.plan });
        }
      }

      for (const { doc, plan } of lineMatches) {
        const dk = doc.id.toLowerCase();
        docMatchCounts.set(dk, (docMatchCounts.get(dk) ?? 0) + 1);
        rawMatches.push({ line, isSale, doc, plan, lineMatchCount: lineMatches.length });
      }
    }

    const candidates: BankFeeSettlementCandidate[] = rawMatches.map(({ line, isSale, doc, plan, lineMatchCount }) => {
      const searchText = [line.description, line.bank_ref ?? ''].filter(Boolean).join(' ');
      const hasLdyTagMatch = isSale && matchesInvoiceTransferTag(searchText, { series: doc.series, number: doc.number });
      const scored = scoreFeeSettlementCandidate({
        bankDescription: searchText,
        invoiceNumber: doc.number,
        invoiceSeries: doc.series,
        partyTaxCode: doc.partyTaxCode,
        partyName: doc.partyName,
        feeRatePct: plan.feeRatePct,
        candidateCountForLine: lineMatchCount,
        candidateCountForDocument: docMatchCounts.get(doc.id.toLowerCase()) ?? 1,
        hasLdyTagMatch,
      });

      return {
        bankLineId: line.id,
        bankAccount: line.bank_account,
        date: line.value_date,
        bankDescription: line.description,
        bankAmount: plan.bankAmount,
        direction: plan.direction,
        documentId: doc.id,
        invoiceSeries: doc.series,
        invoiceNumber: doc.number,
        invoiceDate: doc.date,
        partyId: doc.partyId,
        partyName: doc.partyName,
        invoiceOpenAmount: plan.invoiceOpenAmount,
        feeAmount: plan.feeAmount,
        feeRatePct: plan.feeRatePct,
        toleranceMax: plan.toleranceMax,
        suggestedFeeAccount: plan.feeAccount,
        feeAccountSource,
        controlAccount: plan.controlAccount,
        confidence: scored.confidence,
        confidenceReasons: scored.reasons,
        journalPreview: plan.journalLines,
      };
    });

    candidates.sort((a, b) => {
      const rankDiff = CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence];
      if (rankDiff !== 0) return rankDiff;
      if (a.date !== b.date) return b.date.localeCompare(a.date);
      return a.bankLineId.localeCompare(b.bankLineId);
    });

    const capped = candidates.length > BANK_FEE_SETTLEMENT_CANDIDATES_MAX;
    return {
      legalEntityId,
      candidates: capped ? candidates.slice(0, BANK_FEE_SETTLEMENT_CANDIDATES_MAX) : candidates,
      truncated: truncatedLines || truncatedParties || truncatedDocs || capped,
    };
  },
});

/**
 * Strictly PII-free structured facts sent to an optional budget-metered Ly AI reader to confirm
 * high-confidence net-of-fee bank settlement proposals. Zero raw or free-text `bank_line.description`
 * (classified `pii` in manifest.ts), party names, tax codes, account numbers, emails, or phones.
 */
export interface LyBankFeeAiFacts {
  direction: BankFeeSettlementCandidate['direction'];
  gatewayHint: BankFeeGatewayHint;
  feeRatePct: string;
  suggestedFeeAccount: string;
  feeAccountSource: 'learned' | 'default';
  confidenceReasons: readonly string[];
}

export interface LyBankFeeAiReader {
  confirmFeeSettlement(facts: LyBankFeeAiFacts): Promise<{ approveProposal: boolean; feeAccount?: string }>;
}

export interface LyFeeProposalSweepResult {
  ai: 'off' | 'used' | 'budget' | 'failed';
  flagged: BankFeeSettlementCandidate[];
  queuedProposalIds: string[];
  skipped: Array<{ bankLineId: string; documentId: string; reason: string }>;
}

/**
 * Autonomous Ly coworker helper (DESIGN.md 1.1 / #1210):
 * - Evaluates deterministic net-of-fee candidates, deduplicating by both bankLineId and documentId
 *   so at most one proposal is ever queued per bank line and per invoice.
 * - Flags high-confidence matches using PII-free, budget-metered AI when available, or 100%
 *   deterministically when AI is off or budget is exhausted.
 * - Queues human-approved proposals in the approval queue via `queueProposal` (never posts directly).
 */
export async function proposeBankFeeSettlementsWithLy(options: {
  candidates: readonly BankFeeSettlementCandidate[];
  aiReader?: LyBankFeeAiReader | null | undefined;
  queueProposal?: ((candidate: BankFeeSettlementCandidate) => Promise<{ proposalId: string }>) | undefined;
}): Promise<LyFeeProposalSweepResult> {
  const highConfidence = options.candidates.filter((c) => c.confidence === 'high');
  let aiState: LyFeeProposalSweepResult['ai'] = options.aiReader ? 'used' : 'off';
  const flagged: BankFeeSettlementCandidate[] = [];
  const seenLines = new Set<string>();
  const seenDocs = new Set<string>();

  for (const candidate of highConfidence) {
    const lineKey = candidate.bankLineId.toLowerCase();
    const docKey = candidate.documentId.toLowerCase();
    if (seenLines.has(lineKey) || seenDocs.has(docKey)) continue;

    if (!options.aiReader || aiState === 'budget' || aiState === 'failed') {
      seenLines.add(lineKey);
      seenDocs.add(docKey);
      flagged.push(candidate);
      continue;
    }
    const facts: LyBankFeeAiFacts = {
      direction: candidate.direction,
      gatewayHint: detectBankFeeGatewayHint(candidate.bankDescription),
      feeRatePct: candidate.feeRatePct,
      suggestedFeeAccount: candidate.suggestedFeeAccount,
      feeAccountSource: candidate.feeAccountSource,
      confidenceReasons: candidate.confidenceReasons,
    };
    try {
      const verdict = await options.aiReader.confirmFeeSettlement(facts);
      if (verdict.approveProposal) {
        const pickedFeeAccount =
          verdict.feeAccount && isAllowedBankFeeAccount(verdict.feeAccount)
            ? verdict.feeAccount
            : candidate.suggestedFeeAccount;
        seenLines.add(lineKey);
        seenDocs.add(docKey);
        flagged.push({ ...candidate, suggestedFeeAccount: pickedFeeAccount });
      }
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'AiBudgetExhaustedError') {
        aiState = 'budget';
      } else {
        aiState = 'failed';
      }
      // Deterministic fallback: still flag the high-confidence candidate for human approval.
      seenLines.add(lineKey);
      seenDocs.add(docKey);
      flagged.push(candidate);
    }
  }

  const queuedProposalIds: string[] = [];
  const skipped: Array<{ bankLineId: string; documentId: string; reason: string }> = [];
  if (options.queueProposal) {
    for (const candidate of flagged) {
      try {
        const { proposalId } = await options.queueProposal(candidate);
        queuedProposalIds.push(proposalId);
      } catch (error: unknown) {
        const reason =
          error instanceof DomainError
            ? error.code
            : error instanceof Error
              ? error.name
              : 'UNKNOWN_ERROR';
        skipped.push({ bankLineId: candidate.bankLineId, documentId: candidate.documentId, reason });
      }
    }
  }

  return { ai: aiState, flagged, queuedProposalIds, skipped };
}

export const bankFeeSettlementCommands = [bankMatchWithFee];
export const bankFeeSettlementQueries = [bankFeeSettlementCandidates];
