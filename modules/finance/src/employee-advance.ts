// SPDX-License-Identifier: AGPL-3.0-only
// Standalone TK 141 Employee Advances & Multi-line Expense Claims commands and queries (#10102, Wave 5C-B1; Refs #10099).
// - Zero ludy_hr dependency: uses ludy_kernel.party only.
// - All ledger writes run strictly via Runtime.execute() + R3 proposal approval (access: 'proposal') under lockBooks.
// - Enforces the 5M VND non-cash VAT gate (Decree 181/2025/ND-CP Art. 26) and computes deterministic PII-free ly_flags.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  ADVANCE_REFUND_COMMAND,
  ADVANCE_REFUND_KIND,
  ADVANCE_REQUEST_COMMAND,
  ADVANCE_REQUEST_KIND,
  EMPLOYEE_ADVANCE_LIST_MAX,
  EXPENSE_CLAIM_COMMAND,
  EXPENSE_CLAIM_KIND,
  SUPPLIER_PAYMENT_COMMAND,
  VOUCHER_COMMAND,
  VOUCHER_KIND,
  VOUCHER_MAX_LINES,
  zAdvanceRefundApproveInput,
  zAdvanceRefundPrepareInput,
  zAdvanceRefundProposalPayload,
  zAdvanceRequestApproveInput,
  zAdvanceRequestCancelInput,
  zAdvanceRequestCreateInput,
  zAdvanceRequestGetInput,
  zAdvanceRequestListInput,
  zAdvanceRequestPrepareInput,
  zAdvanceRequestProposalPayload,
  zCashVoucherProposal,
  zEmployeeAdvanceLyFlag,
  zExpenseClaimApproveInput,
  zExpenseClaimCancelInput,
  zExpenseClaimCreateInput,
  zExpenseClaimGetInput,
  zExpenseClaimListInput,
  zExpenseClaimPrepareInput,
  zExpenseClaimProposalPayload,
  type AccountingRegime,
  type AdvanceRefundApproveResult,
  type AdvanceRefundProposalPayload,
  type AdvanceRequestApproveResult,
  type AdvanceRequestListResult,
  type AdvanceRequestProposalPayload,
  type EmployeeAdvanceLyFlag,
  type EmployeeAdvanceStatusContract,
  type EmployeeAdvanceView,
  type ExpenseClaimApproveResult,
  type ExpenseClaimDeltaModeContract,
  type ExpenseClaimDetailView,
  type ExpenseClaimKindContract,
  type ExpenseClaimLinePaymentMethodContract,
  type ExpenseClaimLineView,
  type ExpenseClaimListResult,
  type ExpenseClaimProposalPayload,
  type ExpenseClaimStatusContract,
  type ExpenseClaimView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { journalIsBalanced, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertUsableAccounts } from './accounts.ts';
import { assertBookAmount, orgBookCurrency, orgLocale } from './book-currency.ts';
import { booksOn, lockBooks, regimeOf } from './books.ts';
import { refuseChangedBooks, stampBooks } from './books-stamp.ts';
import { recordVoucherPayload } from './cash-voucher.ts';
import { isInternationalRegime } from './domain/account-map.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { reversedSource } from './source-entry.ts';
import {
  advanceAccountsFor,
  buildSettlementJournalLines,
  computeClaimLinesDigest,
  evaluateAdvanceOverdue,
  evaluateExpenseClaimLines,
  isCashOrBankAccount,
  resolveClaimDelta,
  voucherTypeForPayout,
} from './domain/employee-advance.ts';
import { canonical } from './domain/money.ts';
import { lockFxPartyBalance } from './fx-settlement.ts';
import { postNewEntry } from './ledger.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, dateLabel, periodLockedThrough } from './period-lock.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EXPENSE_CLAIM_SOURCE = 'finance.expense_claim';

async function resolveRegimeOn(ctx: QueryContext, legalEntityId: string, date: string): Promise<AccountingRegime> {
  return regimeOf(await booksOn(ctx, legalEntityId, date));
}

function cashBankAccountErrorMessage(regime: AccountingRegime, context: 'advance' | 'refund' | 'claim'): string {
  const accounts = advanceAccountsFor(regime);
  if (isInternationalRegime(regime)) {
    return `Payout or receipt account must be a cash (${accounts.cash}) or bank (${accounts.bank}) account`;
  }
  if (context === 'refund') {
    return 'Tài khoản thu hoàn ứng phải là tài khoản tiền mặt (111*) hoặc ngân hàng (112*)';
  }
  if (context === 'claim') {
    return 'Cần chọn tài khoản tiền mặt (111*) hoặc ngân hàng (112*) để thu/chi chênh lệch hoặc hoàn chi';
  }
  return 'Tài khoản chi tạm ứng phải là tài khoản tiền mặt (111*) hoặc ngân hàng (112*)';
}

function collectClaimAccounts(
  kind: ExpenseClaimKindContract,
  lines: ReadonlyArray<{
    expenseAccount: string;
    amountNet: string;
    vatAmount: string;
    vatDeductible: boolean;
    purchaseDocumentId: string | null;
  }>,
  payoutAccount: string | null,
  regime?: AccountingRegime,
): string[] {
  const regimeAccounts = advanceAccountsFor(regime);
  const accounts = new Set<string>(lines.map((l) => l.expenseAccount));
  const hasPrebookedDocs = lines.some((l) => l.purchaseDocumentId !== null);
  let expandedDirectVoucherLines = 0;
  for (const l of lines) {
    if (l.purchaseDocumentId !== null) continue;
    const vat = money(l.vatAmount);
    const net = money(l.amountNet);
    if (l.vatDeductible && vat.greaterThan(0) && net.greaterThan(0)) {
      expandedDirectVoucherLines += 2;
    } else {
      expandedDirectVoucherLines += 1;
    }
  }
  if (kind === 'advance_settlement') {
    accounts.add(regimeAccounts.advance);
  } else if (hasPrebookedDocs || expandedDirectVoucherLines > VOUCHER_MAX_LINES) {
    accounts.add(regimeAccounts.otherPayable);
  }
  if (hasPrebookedDocs) {
    accounts.add(regimeAccounts.supplierPayable);
  }
  if (lines.some((l) => !l.purchaseDocumentId && l.vatDeductible && money(l.vatAmount).greaterThan(0))) {
    accounts.add(regimeAccounts.inputVat);
  }
  if (payoutAccount) {
    accounts.add(payoutAccount);
  }
  return [...accounts];
}

const isoTimestamp = (v: Date | string): string => new Date(v).toISOString();

async function resolveCanonicalParty(ctx: QueryContext, partyId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.party as p')
    .leftJoin('ludy_kernel.party as k', (join) => join.onRef('k.org_id', '=', 'p.org_id').onRef('k.id', '=', 'p.duplicate_of'))
    .select([
      sql<string>`coalesce(p.duplicate_of, p.id)::text`.as('id'),
      sql<string>`coalesce(k.name, p.name)`.as('name'),
      sql<string | null>`coalesce(k.tax_code, p.tax_code)`.as('tax_code'),
    ])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.id', '=', partyId.toLowerCase())
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tượng đã chọn trong tổ chức');
  }
  return row;
}

async function assertPeriodOpen(ctx: QueryContext, legalEntityId: string, entryDate: string): Promise<void> {
  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  if (lockedThrough && entryDate <= lockedThrough) {
    throw new DomainError(
      'PERIOD_LOCKED',
      409,
      `Sổ đã khóa đến hết ngày ${dateLabel(lockedThrough)}, nên không ghi được chứng từ ngày ${dateLabel(entryDate)}`,
      { lockedThrough, entryDate },
    );
  }
}

function parseLyFlags(raw: unknown): EmployeeAdvanceLyFlag[] {
  if (!Array.isArray(raw)) return [];
  const parsed: EmployeeAdvanceLyFlag[] = [];
  for (const item of raw) {
    const res = zEmployeeAdvanceLyFlag.safeParse(item);
    if (res.success) parsed.push(res.data);
  }
  return parsed;
}

function toAdvanceView(
  row: {
    id: string;
    legal_entity_id: string;
    party_id: string;
    party_name: string;
    advance_date: string;
    due_date: string | null;
    amount: string;
    settled_amount: string;
    currency: string;
    payout_account: string;
    purpose: string;
    status: string;
    proposal_id: string | null;
    payout_voucher_id: string | null;
    payout_journal_entry_id: string | null;
    created_by: string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  asOfDate: string,
): EmployeeAdvanceView {
  const amount = canonical(money(row.amount));
  const settledAmount = canonical(money(row.settled_amount));
  const remaining = money(amount).minus(money(settledAmount));
  const status = row.status as EmployeeAdvanceStatusContract;
  const overdue = evaluateAdvanceOverdue({
    status,
    advanceDate: row.advance_date,
    dueDate: row.due_date,
    asOfDate,
  });
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    partyId: row.party_id,
    partyName: row.party_name.slice(0, 300),
    advanceDate: row.advance_date,
    dueDate: row.due_date,
    amount,
    settledAmount,
    remainingAmount: canonical(remaining.lessThan(0) ? money(0) : remaining),
    currency: (row.currency || 'VND').trim().toUpperCase(),
    payoutAccount: row.payout_account,
    purpose: row.purpose,
    status,
    proposalId: row.proposal_id,
    payoutVoucherId: row.payout_voucher_id,
    payoutJournalEntryId: row.payout_journal_entry_id,
    isOverdue: overdue.isOverdue,
    lyFlags: overdue.lyFlags,
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  };
}

function toClaimLineView(row: {
  id: string;
  claim_id: string;
  line_no: number;
  expense_date: string;
  description: string;
  expense_account: string;
  amount_net: string;
  vat_amount: string;
  vat_deductible: boolean;
  total: string;
  payment_method: string;
  vendor_name: string | null;
  vendor_tax_code: string | null;
  invoice_series: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  purchase_document_id: string | null;
  receipt_file_id: string | null;
  vat_non_cash_risk: boolean;
  missing_vat_invoice: boolean;
  cost_object_kind: string | null;
  cost_object_code: string | null;
  cost_object_id: string | null;
}): ExpenseClaimLineView {
  const costObject =
    row.cost_object_kind && row.cost_object_code
      ? {
          kind: row.cost_object_kind as 'project' | 'contract' | 'department',
          code: row.cost_object_code,
          id: row.cost_object_id,
        }
      : null;
  return {
    id: row.id,
    claimId: row.claim_id,
    lineNo: row.line_no,
    expenseDate: row.expense_date,
    description: row.description,
    expenseAccount: row.expense_account,
    amountNet: canonical(money(row.amount_net)),
    vatAmount: canonical(money(row.vat_amount)),
    vatDeductible: row.vat_deductible,
    total: canonical(money(row.total)),
    paymentMethod: row.payment_method as ExpenseClaimLinePaymentMethodContract,
    vendorName: row.vendor_name,
    vendorTaxCode: row.vendor_tax_code,
    invoiceSeries: row.invoice_series,
    invoiceNumber: row.invoice_number,
    invoiceDate: row.invoice_date,
    purchaseDocumentId: row.purchase_document_id,
    receiptFileId: row.receipt_file_id,
    vatNonCashRisk: row.vat_non_cash_risk,
    missingVatInvoice: row.missing_vat_invoice,
    ...(costObject ? { costObject } : {}),
  };
}

function toClaimView(row: {
  id: string;
  legal_entity_id: string;
  party_id: string;
  party_name: string;
  kind: string;
  advance_id: string | null;
  claim_date: string;
  title: string;
  total_net: string;
  total_vat: string;
  total_amount: string;
  delta_amount: string;
  delta_mode: string;
  payout_account: string | null;
  has_vat_non_cash_risk: boolean;
  has_missing_invoice: boolean;
  ly_flags: unknown;
  status: string;
  proposal_id: string | null;
  settlement_journal_entry_id: string | null;
  delta_voucher_id: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): ExpenseClaimView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    partyId: row.party_id,
    partyName: row.party_name.slice(0, 300),
    kind: row.kind as ExpenseClaimKindContract,
    advanceId: row.advance_id,
    claimDate: row.claim_date,
    title: row.title,
    totalNet: canonical(money(row.total_net)),
    totalVat: canonical(money(row.total_vat)),
    totalAmount: canonical(money(row.total_amount)),
    deltaAmount: canonical(money(row.delta_amount)),
    deltaMode: row.delta_mode as ExpenseClaimDeltaModeContract,
    payoutAccount: row.payout_account,
    hasVatNonCashRisk: row.has_vat_non_cash_risk,
    hasMissingInvoice: row.has_missing_invoice,
    lyFlags: parseLyFlags(row.ly_flags),
    status: row.status as ExpenseClaimStatusContract,
    proposalId: row.proposal_id,
    settlementJournalEntryId: row.settlement_journal_entry_id,
    deltaVoucherId: row.delta_voucher_id,
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  };
}

async function loadAdvanceById(ctx: QueryContext, advanceId: string) {
  return ctx.trx
    .selectFrom('ludy_finance.employee_advance as a')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'a.org_id').onRef('p.id', '=', 'a.party_id'))
    .select([
      'a.id',
      'a.legal_entity_id',
      'a.party_id',
      'p.name as party_name',
      'p.tax_code as party_tax_code',
      'a.advance_date',
      'a.due_date',
      'a.amount',
      'a.settled_amount',
      'a.currency',
      'a.payout_account',
      'a.purpose',
      'a.status',
      'a.proposal_id',
      'a.payout_voucher_id',
      'a.payout_journal_entry_id',
      'a.created_by',
      'a.created_at',
      'a.updated_at',
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.id', '=', advanceId.toLowerCase())
    .executeTakeFirst();
}

async function loadClaimDetailById(ctx: QueryContext, claimId: string): Promise<ExpenseClaimDetailView | null> {
  const header = await ctx.trx
    .selectFrom('ludy_finance.expense_claim as c')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'c.org_id').onRef('p.id', '=', 'c.party_id'))
    .select([
      'c.id',
      'c.legal_entity_id',
      'c.party_id',
      'p.name as party_name',
      'c.kind',
      'c.advance_id',
      'c.claim_date',
      'c.title',
      'c.total_net',
      'c.total_vat',
      'c.total_amount',
      'c.delta_amount',
      'c.delta_mode',
      'c.payout_account',
      'c.has_vat_non_cash_risk',
      'c.has_missing_invoice',
      'c.ly_flags',
      'c.status',
      'c.proposal_id',
      'c.settlement_journal_entry_id',
      'c.delta_voucher_id',
      'c.created_by',
      'c.created_at',
      'c.updated_at',
    ])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.id', '=', claimId.toLowerCase())
    .executeTakeFirst();
  if (!header) return null;

  const lineRows = await ctx.trx
    .selectFrom('ludy_finance.expense_claim_line')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('claim_id', '=', header.id)
    .orderBy('line_no', 'asc')
    .execute();

  return {
    ...toClaimView(header),
    lines: lineRows.map(toClaimLineView),
  };
}

// ---------------------------------------------------------------------------
// 1. Employee Advance Request Commands & Queries
// ---------------------------------------------------------------------------

export const advanceRequestCreate = defineCommand({
  name: 'finance.advance_request.create',
  input: zAdvanceRequestCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input): Promise<EmployeeAdvanceView> => {
    const bookCurrency = await orgBookCurrency(ctx);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const regime = await resolveRegimeOn(ctx, legalEntityId, input.advanceDate);
    const accounts = advanceAccountsFor(regime);
    if (!isCashOrBankAccount(input.payoutAccount, regime)) {
      throw new DomainError('ADVANCE_INVALID', 422, cashBankAccountErrorMessage(regime, 'advance'));
    }
    const dueDate = input.dueDate ?? null;
    if (dueDate !== null && dueDate < input.advanceDate) {
      throw new DomainError('ADVANCE_INVALID', 422, 'Hạn quyết toán không được sớm hơn ngày tạm ứng');
    }
    const amount = canonical(money(input.amount));
    if (!money(amount).greaterThan(0)) {
      throw new DomainError('ADVANCE_INVALID', 422, 'Số tiền tạm ứng phải lớn hơn 0');
    }
    assertBookAmount(amount, bookCurrency);

    const party = await resolveCanonicalParty(ctx, input.partyId);
    await assertUsableAccounts(ctx, [input.payoutAccount, accounts.advance], { legalEntityId, date: input.advanceDate });

    const inserted = await ctx.trx
      .insertInto('ludy_finance.employee_advance')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        party_id: party.id,
        advance_date: input.advanceDate,
        due_date: dueDate,
        amount,
        settled_amount: '0',
        currency: bookCurrency,
        payout_account: input.payoutAccount,
        purpose: input.purpose.trim(),
        status: 'draft',
        proposal_id: null,
        payout_voucher_id: null,
        payout_journal_entry_id: null,
        created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const today = await databaseToday(ctx.trx);
    ctx.audit({
      advanceId: inserted.id,
      legalEntityId,
      partyId: party.id,
      amount,
      payoutAccount: input.payoutAccount,
    });

    return toAdvanceView({ ...inserted, party_name: party.name }, today);
  },
});

export const advanceRequestPrepare = defineCommand({
  name: 'finance.advance_request.prepare',
  input: zAdvanceRequestPrepareInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input) => {
    const advanceId = input.advanceId.toLowerCase();
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${ADVANCE_REQUEST_COMMAND}:${advanceId}`}, 0))`.execute(ctx.trx);

    const row = await loadAdvanceById(ctx, advanceId);
    if (!row) {
      throw new DomainError('ADVANCE_NOT_FOUND', 404, 'Không tìm thấy đề nghị tạm ứng');
    }
    if (row.status !== 'draft' && row.status !== 'pending_approval') {
      throw new DomainError('ADVANCE_NOT_PREPARABLE', 409, 'Đề nghị tạm ứng không ở trạng thái nháp để trình duyệt');
    }

    const existingPending = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', ADVANCE_REQUEST_COMMAND)
      .where('status', '=', 'pending')
      .where(sql<string>`pg_catalog.lower(payload->>'advanceId')`, '=', advanceId)
      .executeTakeFirst();
    if (existingPending) {
      throw new DomainError('ADVANCE_PROPOSAL_PENDING', 409, 'Đề nghị tạm ứng này đã có yêu cầu duyệt đang chờ', {
        proposalId: existingPending.id,
      });
    }

    const legalEntityId = await resolveLegalEntity(ctx, row.legal_entity_id);
    const regime = await resolveRegimeOn(ctx, legalEntityId, row.advance_date);
    const accounts = advanceAccountsFor(regime);
    if (!isCashOrBankAccount(row.payout_account, regime)) {
      throw new DomainError('ADVANCE_INVALID', 422, cashBankAccountErrorMessage(regime, 'advance'));
    }
    await assertPeriodOpen(ctx, legalEntityId, row.advance_date);
    await assertUsableAccounts(ctx, [row.payout_account, accounts.advance], { legalEntityId, date: row.advance_date });

    const bookCurrency = await orgBookCurrency(ctx);
    const currency = (row.currency || bookCurrency).trim().toUpperCase();
    const amount = canonical(money(row.amount));
    const built: AdvanceRequestProposalPayload = zAdvanceRequestProposalPayload.parse({
      advanceId: row.id,
      legalEntityId,
      partyId: row.party_id,
      partyName: row.party_name.slice(0, 300),
      date: row.advance_date,
      dueDate: row.due_date,
      amount,
      total: amount,
      currency,
      payoutAccount: row.payout_account,
      purpose: row.purpose,
    });

    const stamped = await stampBooks(ctx, built);
    return {
      kind: ADVANCE_REQUEST_KIND,
      command: ADVANCE_REQUEST_COMMAND,
      title: `Duyệt chi tạm ứng ${amount} ${currency}`.slice(0, 300),
      payload: stamped,
      legalEntityId,
    };
  },
});

export const advanceRequestApprove = defineCommand({
  name: 'finance.advance_request.approve',
  input: zAdvanceRequestApproveInput,
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADVANCE_REQUEST_KIND,
  target: (input) => ({ type: 'finance.employee_advance', id: input.payload.advanceId }),
  handler: async (ctx, { payload }): Promise<AdvanceRequestApproveResult> => {
    if (!ctx.proposalId || ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    }
    const advanceId = payload.advanceId.toLowerCase();
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${ADVANCE_REQUEST_COMMAND}:${advanceId}`}, 0))`.execute(ctx.trx);

    const locked = await ctx.trx
      .selectFrom('ludy_finance.employee_advance')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', advanceId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) {
      throw new DomainError('ADVANCE_NOT_FOUND', 404, 'Không tìm thấy đề nghị tạm ứng');
    }
    if (locked.status !== 'draft' && locked.status !== 'pending_approval') {
      throw new DomainError('ADVANCE_ALREADY_PROCESSED', 409, 'Đề nghị tạm ứng đã được giải ngân hoặc hủy');
    }

    const legalEntityId = await resolveLegalEntity(ctx, locked.legal_entity_id);
    await lockBooks(ctx, legalEntityId);
    const regime = await resolveRegimeOn(ctx, legalEntityId, locked.advance_date);
    const accounts = advanceAccountsFor(regime);
    await refuseChangedBooks(ctx, payload, legalEntityId, [payload.payoutAccount, accounts.advance]);

    // "Approve what you saw": refuse if the stored advance drifted after prepare.
    const storedAmount = canonical(money(locked.amount));
    const storedCurrency = (locked.currency || 'VND').trim().toUpperCase();
    if (
      locked.legal_entity_id !== payload.legalEntityId.toLowerCase() ||
      locked.party_id !== payload.partyId.toLowerCase() ||
      locked.advance_date !== payload.date ||
      !money(storedAmount).equals(money(payload.amount)) ||
      storedCurrency !== payload.currency.trim().toUpperCase() ||
      locked.payout_account !== payload.payoutAccount
    ) {
      throw new DomainError('ADVANCE_CHANGED', 409, 'Thông tin đề nghị tạm ứng đã thay đổi từ lúc trình duyệt; hãy lập đề xuất mới');
    }

    if (!isCashOrBankAccount(locked.payout_account, regime)) {
      throw new DomainError('ADVANCE_INVALID', 422, cashBankAccountErrorMessage(regime, 'advance'));
    }
    await assertPeriodOpen(ctx, legalEntityId, locked.advance_date);
    await assertUsableAccounts(ctx, [locked.payout_account, accounts.advance], { legalEntityId, date: locked.advance_date });

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.party_id)
      .forShare()
      .executeTakeFirst();
    if (!party) {
      throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy đối tượng tạm ứng');
    }

    const intl = isInternationalRegime(regime);
    const voucherPayload = zCashVoucherProposal.parse({
      type: voucherTypeForPayout(locked.payout_account, 'out', regime),
      date: locked.advance_date,
      cashAccount: locked.payout_account,
      party: { id: party.id, name: party.name, taxCode: party.tax_code },
      personName: party.name.slice(0, 120),
      description: `${intl ? 'Employee advance' : 'Chi tạm ứng nhân viên'}: ${locked.purpose}`.slice(0, 300),
      lines: [{ account: accounts.advance, amount: storedAmount, memo: intl ? 'Employee advance' : 'Tạm ứng nhân viên (TK 141)' }],
      total: storedAmount,
      legalEntityId,
      ...(payload.regime ? { regime: payload.regime } : {}),
      ...(payload.chartVersion ? { chartVersion: payload.chartVersion } : {}),
    });

    const posted = await recordVoucherPayload(ctx, voucherPayload);

    const updated = await ctx.trx
      .updateTable('ludy_finance.employee_advance')
      .set({
        status: 'disbursed',
        proposal_id: ctx.proposalId,
        payout_voucher_id: posted.voucherId,
        payout_journal_entry_id: posted.journalEntryId,
        updated_at: sql`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const today = await databaseToday(ctx.trx);
    ctx.audit({
      advanceId: updated.id,
      legalEntityId,
      partyId: updated.party_id,
      amount: storedAmount,
      payoutAccount: updated.payout_account,
      voucherId: posted.voucherId,
      journalEntryId: posted.journalEntryId,
    });
    await ctx.emit('finance.advance_request.approved', {
      advanceId: updated.id,
      voucherId: posted.voucherId,
      journalEntryId: posted.journalEntryId,
    });

    return {
      advance: toAdvanceView({ ...updated, party_name: party.name }, today),
      voucherId: posted.voucherId,
      journalEntryId: posted.journalEntryId,
      voucherCode: posted.code,
    };
  },
});

export const advanceRequestRefundPrepare = defineCommand({
  name: 'finance.advance_request.refund_prepare',
  input: zAdvanceRefundPrepareInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input) => {
    const advanceId = input.advanceId.toLowerCase();
    // Share the per-advance advisory lock with expenseClaimPrepare so a cash refund and an expense settlement
    // cannot be prepared concurrently on the same open advance.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${EXPENSE_CLAIM_COMMAND}:advance:${advanceId}`}, 0))`.execute(ctx.trx);

    const row = await loadAdvanceById(ctx, advanceId);
    if (!row) {
      throw new DomainError('ADVANCE_NOT_FOUND', 404, 'Không tìm thấy đề nghị tạm ứng');
    }
    if (row.status !== 'disbursed' && row.status !== 'partially_settled') {
      throw new DomainError('ADVANCE_NOT_OPEN', 409, 'Khoản tạm ứng không còn số dư mở để hoàn ứng');
    }

    const pendingForAdvance = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('command', 'in', [EXPENSE_CLAIM_COMMAND, ADVANCE_REFUND_COMMAND])
      .where('status', '=', 'pending')
      .where(sql<string>`pg_catalog.lower(payload->>'advanceId')`, '=', advanceId)
      .executeTakeFirst();
    if (pendingForAdvance) {
      throw new DomainError('ADVANCE_SETTLEMENT_PENDING', 409, 'Khoản tạm ứng này đang có đề nghị quyết toán hoặc hoàn ứng khác chờ duyệt', {
        proposalId: pendingForAdvance.id,
      });
    }

    const legalEntityId = await resolveLegalEntity(ctx, row.legal_entity_id);
    const regime = await resolveRegimeOn(ctx, legalEntityId, input.refundDate);
    const accounts = advanceAccountsFor(regime);
    if (!isCashOrBankAccount(input.receiptAccount, regime)) {
      throw new DomainError('ADVANCE_REFUND_INVALID', 422, cashBankAccountErrorMessage(regime, 'refund'));
    }
    if (input.refundDate < row.advance_date) {
      throw new DomainError('ADVANCE_REFUND_INVALID', 422, 'Ngày thu hoàn ứng không được sớm hơn ngày tạm ứng');
    }

    const bookCurrency = await orgBookCurrency(ctx);
    const currency = (row.currency || bookCurrency).trim().toUpperCase();
    const refundAmount = money(input.amount);
    if (!refundAmount.greaterThan(0)) {
      throw new DomainError('ADVANCE_REFUND_INVALID', 422, 'Số tiền hoàn ứng phải lớn hơn 0');
    }
    const amount = canonical(refundAmount);
    assertBookAmount(amount, bookCurrency);

    const remaining = money(row.amount).minus(money(row.settled_amount));
    if (remaining.lessThanOrEqualTo(0)) {
      throw new DomainError('ADVANCE_NOT_OPEN', 409, 'Khoản tạm ứng đã quyết toán hết số dư');
    }
    if (refundAmount.greaterThan(remaining)) {
      throw new DomainError('ADVANCE_REFUND_EXCEEDS_REMAINING', 409, 'Số tiền hoàn ứng vượt quá số dư tạm ứng còn lại', {
        remainingAmount: canonical(remaining),
      });
    }

    await assertPeriodOpen(ctx, legalEntityId, input.refundDate);
    await assertUsableAccounts(ctx, [input.receiptAccount, accounts.advance], { legalEntityId, date: input.refundDate });

    const defaultRefundPrefix = isInternationalRegime(regime) ? 'Employee advance refund' : 'Thu hoàn ứng tạm ứng';
    const note = (input.note?.trim() || `${defaultRefundPrefix}: ${row.purpose}`).slice(0, 300);
    const built: AdvanceRefundProposalPayload = zAdvanceRefundProposalPayload.parse({
      advanceId: row.id,
      legalEntityId,
      partyId: row.party_id,
      partyName: row.party_name.slice(0, 300),
      date: input.refundDate,
      amount,
      total: amount,
      currency,
      receiptAccount: input.receiptAccount,
      note,
    });

    const stamped = await stampBooks(ctx, built);
    return {
      kind: ADVANCE_REFUND_KIND,
      command: ADVANCE_REFUND_COMMAND,
      title: `Thu hoàn ứng tạm ứng ${amount} ${currency}`.slice(0, 300),
      payload: stamped,
      legalEntityId,
    };
  },
});

export const advanceRequestRefundApprove = defineCommand({
  name: 'finance.advance_request.refund_approve',
  input: zAdvanceRefundApproveInput,
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADVANCE_REFUND_KIND,
  target: (input) => ({ type: 'finance.employee_advance', id: input.payload.advanceId }),
  handler: async (ctx, { payload }): Promise<AdvanceRefundApproveResult> => {
    if (!ctx.proposalId || ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    }
    const advanceId = payload.advanceId.toLowerCase();
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${EXPENSE_CLAIM_COMMAND}:advance:${advanceId}`}, 0))`.execute(ctx.trx);

    const locked = await ctx.trx
      .selectFrom('ludy_finance.employee_advance')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', advanceId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) {
      throw new DomainError('ADVANCE_NOT_FOUND', 404, 'Không tìm thấy đề nghị tạm ứng');
    }
    if (locked.status !== 'disbursed' && locked.status !== 'partially_settled') {
      throw new DomainError('ADVANCE_NOT_OPEN', 409, 'Khoản tạm ứng không còn số dư mở để hoàn ứng');
    }

    const legalEntityId = await resolveLegalEntity(ctx, locked.legal_entity_id);
    await lockBooks(ctx, legalEntityId);
    const regime = await resolveRegimeOn(ctx, legalEntityId, payload.date);
    const accounts = advanceAccountsFor(regime);
    await refuseChangedBooks(ctx, payload, legalEntityId, [payload.receiptAccount, accounts.advance]);

    const bookCurrency = await orgBookCurrency(ctx);
    const storedCurrency = (locked.currency || bookCurrency).trim().toUpperCase();
    if (
      locked.legal_entity_id !== payload.legalEntityId.toLowerCase() ||
      locked.party_id !== payload.partyId.toLowerCase() ||
      storedCurrency !== payload.currency.trim().toUpperCase()
    ) {
      throw new DomainError('ADVANCE_CHANGED', 409, 'Thông tin khoản tạm ứng đã thay đổi từ lúc trình duyệt; hãy lập đề xuất mới');
    }

    if (!isCashOrBankAccount(payload.receiptAccount, regime)) {
      throw new DomainError('ADVANCE_REFUND_INVALID', 422, cashBankAccountErrorMessage(regime, 'refund'));
    }
    if (payload.date < locked.advance_date) {
      throw new DomainError('ADVANCE_REFUND_INVALID', 422, 'Ngày thu hoàn ứng không được sớm hơn ngày tạm ứng');
    }

    const refundAmount = money(payload.amount);
    if (!refundAmount.greaterThan(0)) {
      throw new DomainError('ADVANCE_REFUND_INVALID', 422, 'Số tiền hoàn ứng phải lớn hơn 0');
    }
    const refundAmountStr = canonical(refundAmount);
    assertBookAmount(refundAmountStr, bookCurrency);

    const advanceTotal = money(locked.amount);
    const currentSettled = money(locked.settled_amount);
    const nextSettled = currentSettled.plus(refundAmount);
    if (nextSettled.greaterThan(advanceTotal)) {
      throw new DomainError('ADVANCE_REFUND_EXCEEDS_REMAINING', 409, 'Số tiền hoàn ứng vượt quá số dư tạm ứng còn lại', {
        remainingAmount: canonical(advanceTotal.minus(currentSettled)),
      });
    }

    await assertPeriodOpen(ctx, legalEntityId, payload.date);
    await assertUsableAccounts(ctx, [payload.receiptAccount, accounts.advance], { legalEntityId, date: payload.date });

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.party_id)
      .forShare()
      .executeTakeFirst();
    if (!party) {
      throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy đối tượng tạm ứng');
    }

    const intl = isInternationalRegime(regime);
    const voucherPayload = zCashVoucherProposal.parse({
      type: voucherTypeForPayout(payload.receiptAccount, 'in', regime),
      date: payload.date,
      cashAccount: payload.receiptAccount,
      party: { id: party.id, name: party.name, taxCode: party.tax_code },
      personName: party.name.slice(0, 120),
      description: payload.note.slice(0, 300),
      lines: [{ account: accounts.advance, amount: refundAmountStr, memo: intl ? 'Employee advance refund' : 'Hoàn ứng tạm ứng (TK 141)' }],
      total: refundAmountStr,
      legalEntityId,
      ...(payload.regime ? { regime: payload.regime } : {}),
      ...(payload.chartVersion ? { chartVersion: payload.chartVersion } : {}),
    });

    const posted = await recordVoucherPayload(ctx, voucherPayload);
    const nextStatus: EmployeeAdvanceStatusContract = nextSettled.equals(advanceTotal) ? 'settled' : 'partially_settled';

    const updated = await ctx.trx
      .updateTable('ludy_finance.employee_advance')
      .set({
        settled_amount: canonical(nextSettled),
        status: nextStatus,
        updated_at: sql`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const today = await databaseToday(ctx.trx);
    ctx.audit({
      advanceId: updated.id,
      legalEntityId,
      partyId: updated.party_id,
      amount: refundAmountStr,
      receiptAccount: payload.receiptAccount,
      settledAmount: canonical(nextSettled),
      status: nextStatus,
      voucherId: posted.voucherId,
      journalEntryId: posted.journalEntryId,
    });
    await ctx.emit('finance.advance_request.refunded', {
      advanceId: updated.id,
      amount: refundAmountStr,
      status: nextStatus,
      voucherId: posted.voucherId,
      journalEntryId: posted.journalEntryId,
    });

    return {
      advance: toAdvanceView({ ...updated, party_name: party.name }, today),
      voucherId: posted.voucherId,
      journalEntryId: posted.journalEntryId,
      voucherCode: posted.code,
    };
  },
});

export const advanceRequestCancel = defineCommand({
  name: 'finance.advance_request.cancel',
  input: zAdvanceRequestCancelInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: REQUESTERS,
  target: (input) => ({ type: 'finance.employee_advance', id: input.advanceId }),
  handler: async (ctx, input): Promise<EmployeeAdvanceView> => {
    const advanceId = input.advanceId.toLowerCase();
    const locked = await ctx.trx
      .selectFrom('ludy_finance.employee_advance')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', advanceId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) {
      throw new DomainError('ADVANCE_NOT_FOUND', 404, 'Không tìm thấy đề nghị tạm ứng');
    }
    if (locked.status !== 'draft' && locked.status !== 'pending_approval') {
      throw new DomainError('ADVANCE_CANNOT_CANCEL', 409, 'Chỉ hủy được đề nghị tạm ứng chưa giải ngân');
    }

    const updated = await ctx.trx
      .updateTable('ludy_finance.employee_advance')
      .set({ status: 'cancelled', updated_at: sql`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('name')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', updated.party_id)
      .executeTakeFirst();
    const today = await databaseToday(ctx.trx);

    ctx.audit({ advanceId: updated.id, legalEntityId: updated.legal_entity_id, status: 'cancelled' });

    return toAdvanceView({ ...updated, party_name: party?.name ?? '' }, today);
  },
});

export const advanceRequestList = defineQuery({
  name: 'finance.advance_request.list',
  input: zAdvanceRequestListInput,
  access: ALL,
  handler: async (ctx, input): Promise<AdvanceRequestListResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const today = await databaseToday(ctx.trx);
    const limit = input.limit ?? 50;

    let query = ctx.trx
      .selectFrom('ludy_finance.employee_advance as a')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'a.org_id').onRef('p.id', '=', 'a.party_id'))
      .select([
        'a.id',
        'a.legal_entity_id',
        'a.party_id',
        'p.name as party_name',
        'a.advance_date',
        'a.due_date',
        'a.amount',
        'a.settled_amount',
        'a.currency',
        'a.payout_account',
        'a.purpose',
        'a.status',
        'a.proposal_id',
        'a.payout_voucher_id',
        'a.payout_journal_entry_id',
        'a.created_by',
        'a.created_at',
        'a.updated_at',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.legal_entity_id', '=', legalEntityId);

    if (input.partyId) {
      query = query.where('a.party_id', '=', input.partyId.toLowerCase());
    }
    if (input.status) {
      query = query.where('a.status', '=', input.status);
    }

    const rows = await query
      .orderBy('a.advance_date', 'desc')
      .orderBy('a.id', 'desc')
      .limit(Math.min(limit, EMPLOYEE_ADVANCE_LIST_MAX))
      .execute();

    return {
      legalEntityId,
      items: rows.map((r) => toAdvanceView(r, today)),
    };
  },
});

export const advanceRequestGet = defineQuery({
  name: 'finance.advance_request.get',
  input: zAdvanceRequestGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<EmployeeAdvanceView | null> => {
    const row = await loadAdvanceById(ctx, input.advanceId);
    if (!row) return null;
    const today = await databaseToday(ctx.trx);
    return toAdvanceView(row, today);
  },
});

// ---------------------------------------------------------------------------
// 2. Expense Claim / Advance Settlement & Direct Reimbursement
// ---------------------------------------------------------------------------

async function resolvePurchaseDocsForClaim(
  ctx: QueryContext,
  legalEntityId: string,
  docIds: readonly string[],
  options: { excludeClaimId?: string; lock?: boolean; claimDate?: string; regime?: AccountingRegime | undefined } = {},
): Promise<Map<string, { supplierPartyId: string; total: string; openPayable: string; sourceFileId: string | null }>> {
  const uniqueIds = [...new Set(docIds.map((id) => id.toLowerCase()))].sort();
  const map = new Map<string, { supplierPartyId: string; total: string; openPayable: string; sourceFileId: string | null }>();
  if (uniqueIds.length === 0) return map;

  if (options.lock) {
    // Acquire advisory locks in the exact same order as supplier-payment.ts
    // (lockFxPartyBalance in sorted supplierId order BEFORE SUPPLIER_PAYMENT_COMMAND:<docId> in sorted docId order)
    // to prevent AB-BA PostgreSQL 40P01 deadlocks (#10238).
    const preRows = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .select([sql<string>`coalesce(p.duplicate_of, p.id)::text`.as('supplier_party_id')])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', legalEntityId)
      .where('d.id', 'in', uniqueIds)
      .execute();
    const initialSupplierIds = [...new Set(preRows.map((r) => r.supplier_party_id))].sort();
    for (const supplierId of initialSupplierIds) {
      await lockFxPartyBalance(ctx, legalEntityId, 'purchase', supplierId);
    }
    for (const docId of uniqueIds) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${SUPPLIER_PAYMENT_COMMAND}:${docId}`}, 0))`.execute(
        ctx.trx,
      );
    }
  }

  const bookCurrency = await orgBookCurrency(ctx);
  const excludeSql = options.excludeClaimId ? sql`AND ec.id <> ${options.excludeClaimId.toLowerCase()}::uuid` : sql``;
  const activeVoucherGuardSql = options.claimDate
    ? sql`(
        NOT ${reversedSource('cv', VOUCHER_SOURCE)}
        OR EXISTS (
          SELECT 1
            FROM ludy_finance.journal_entry o
            JOIN ludy_finance.journal_entry r
              ON r.org_id = o.org_id
             AND r.reverses_entry_id = o.id
           WHERE o.org_id = cv.org_id
             AND o.source_type = ${VOUCHER_SOURCE}
             AND o.source_id = cv.id
             AND o.reverses_entry_id IS NULL
             AND r.entry_date > ${options.claimDate}::date
        )
      )`
    : sql`NOT ${reversedSource('cv', VOUCHER_SOURCE)}`;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
    .select([
      'd.id',
      'd.total',
      'd.source_file_id',
      sql<string>`coalesce(p.duplicate_of, p.id)::text`.as('supplier_party_id'),
    ])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', legalEntityId)
    .where('d.id', 'in', uniqueIds)
    .where('d.direction', '=', 'purchase')
    .where(sql<string>`pg_catalog.upper(pg_catalog.btrim(d.currency))`, '=', bookCurrency)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ludy_finance.purchase_document_void v
      WHERE v.org_id = d.org_id AND v.document_id = d.id
    )`)
    .where(sql<boolean>`EXISTS (
      SELECT 1 FROM ludy_finance.journal_entry e
      WHERE e.org_id = d.org_id AND e.legal_entity_id = d.legal_entity_id
        AND e.source_type = 'finance.purchase_document' AND e.source_id = d.id
    )`)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ludy_finance.supplier_payment sp
      WHERE sp.org_id = d.org_id AND sp.legal_entity_id = d.legal_entity_id
        AND sp.purchase_document_id = d.id AND sp.status IN ('approved', 'paid')
    )`)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ludy_kernel.proposal q
      WHERE q.org_id = d.org_id
        AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
        AND q.status = 'pending'
        AND pg_catalog.lower(q.payload ->> 'purchaseDocumentId') = d.id::text
    )`)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.proposal q
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(q.payload -> 'invoiceAllocations') AS elem
      WHERE q.org_id = d.org_id
        AND q.kind = ${VOUCHER_KIND}
        AND q.command = ${VOUCHER_COMMAND}
        AND (
          q.status = 'pending'
          OR (
            q.status = 'executed'
            AND EXISTS (
              SELECT 1
              FROM ludy_finance.cash_voucher cv
              WHERE cv.org_id = q.org_id
                AND cv.proposal_id = q.id
                AND ${activeVoucherGuardSql}
            )
          )
        )
        AND pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') = 'array'
        AND pg_catalog.lower(elem ->> 'documentId') = d.id::text
    )`)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.proposal q
      WHERE q.org_id = d.org_id
        AND q.kind = ${VOUCHER_KIND}
        AND q.command = ${VOUCHER_COMMAND}
        AND (
          q.status = 'pending'
          OR (
            q.status = 'executed'
            AND EXISTS (
              SELECT 1
              FROM ludy_finance.cash_voucher cv
              WHERE cv.org_id = q.org_id
                AND cv.proposal_id = q.id
                AND ${activeVoucherGuardSql}
            )
          )
        )
        AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') = 'object'
        AND pg_catalog.lower(q.payload #>> '{feeSettlement,documentId}') = d.id::text
    )`)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1
      FROM ludy_finance.expense_claim_line ecl
      JOIN ludy_finance.expense_claim ec ON ec.org_id = ecl.org_id AND ec.id = ecl.claim_id
      WHERE ecl.org_id = d.org_id
        AND ecl.purchase_document_id = d.id
        AND ec.status NOT IN ('cancelled', 'rejected')
        ${excludeSql}
    )`)
    .execute();

  if (rows.length !== uniqueIds.length) {
    throw new DomainError(
      'EXPENSE_CLAIM_INVALID_DOCUMENT',
      422,
      'Chứng từ mua vào liên kết không tồn tại, đã hủy, chưa ghi sổ hoặc đã được thanh toán/gắn với đề nghị quyết toán khác',
    );
  }

  const apPrefix = advanceAccountsFor(options.regime).supplierPayable;
  const supplierIds = [...new Set(rows.map((r) => r.supplier_party_id))].sort();
  const balRes = await sql<{ supplier_party_id: string; open_payable: string }>`
    SELECT
      coalesce(dp.duplicate_of, l.party_id)::text AS supplier_party_id,
      coalesce(sum(l.credit) - sum(l.debit), 0)::text AS open_payable
    FROM ludy_finance.journal_line l
    LEFT JOIN ludy_kernel.party dp ON dp.org_id = l.org_id AND dp.id = l.party_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND ${prefixConditionSql(sql.ref('l.account_code'), apPrefix)}
      AND coalesce(dp.duplicate_of, l.party_id) = ANY(${sql.val(supplierIds)}::uuid[])
    GROUP BY coalesce(dp.duplicate_of, l.party_id)`.execute(ctx.trx);

  const reservedSpRes = await sql<{ supplier_party_id: string; reserved_amount: string }>`
    SELECT
      coalesce(dp.duplicate_of, sp.party_id)::text AS supplier_party_id,
      coalesce(pg_catalog.sum(sp.amount), 0)::text AS reserved_amount
    FROM ludy_finance.supplier_payment sp
    LEFT JOIN ludy_kernel.party dp ON dp.org_id = sp.org_id AND dp.id = sp.party_id
    WHERE sp.org_id = ${ctx.orgId}::uuid
      AND sp.legal_entity_id = ${legalEntityId}::uuid
      AND sp.status = 'approved'
      AND coalesce(dp.duplicate_of, sp.party_id) = ANY(${sql.val(supplierIds)}::uuid[])
    GROUP BY coalesce(dp.duplicate_of, sp.party_id)`.execute(ctx.trx);

  const reservedBySupplier = new Map<string, string>();
  for (const r of reservedSpRes.rows) {
    reservedBySupplier.set(r.supplier_party_id, canonical(money(r.reserved_amount)));
  }

  const openBySupplier = new Map<string, string>();
  for (const r of balRes.rows) {
    const reserved = reservedBySupplier.get(r.supplier_party_id) ?? '0';
    openBySupplier.set(r.supplier_party_id, canonical(money(r.open_payable).minus(money(reserved))));
  }

  for (const r of rows) {
    map.set(r.id.toLowerCase(), {
      supplierPartyId: r.supplier_party_id,
      total: canonical(money(r.total)),
      openPayable: openBySupplier.get(r.supplier_party_id) ?? '0',
      sourceFileId: r.source_file_id ? r.source_file_id.toLowerCase() : null,
    });
  }
  return map;
}

function assertPurchaseDocLineBounds(
  lines: ReadonlyArray<{ lineNo: number; total: string; purchaseDocumentId: string | null }>,
  docMap: Map<string, { supplierPartyId: string; total: string; openPayable: string }>,
): void {
  const claimedBySupplier = new Map<string, ReturnType<typeof money>>();
  for (const l of lines) {
    if (!l.purchaseDocumentId) continue;
    const doc = docMap.get(l.purchaseDocumentId.toLowerCase());
    if (!doc) {
      throw new DomainError('EXPENSE_CLAIM_INVALID_DOCUMENT', 422, `Chứng từ mua vào ở dòng ${l.lineNo} không hợp lệ`);
    }
    const lineTotal = money(l.total);
    if (lineTotal.greaterThan(money(doc.total))) {
      throw new DomainError(
        'EXPENSE_CLAIM_INVALID_DOCUMENT',
        422,
        `Số tiền dòng ${l.lineNo} vượt quá tổng tiền của chứng từ mua vào liên kết`,
      );
    }
    const prev = claimedBySupplier.get(doc.supplierPartyId) ?? money(0);
    const next = prev.plus(lineTotal);
    if (next.greaterThan(money(doc.openPayable))) {
      throw new DomainError(
        'EXPENSE_CLAIM_INVALID_DOCUMENT',
        422,
        `Số tiền dòng ${l.lineNo} vượt quá số dư công nợ phải trả TK 331 còn mở của nhà cung cấp`,
      );
    }
    claimedBySupplier.set(doc.supplierPartyId, next);
  }
}

export const expenseClaimCreate = defineCommand({
  name: 'finance.expense_claim.create',
  input: zExpenseClaimCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input): Promise<ExpenseClaimDetailView> => {
    const { baseCurrency: bookCurrency, localizationPack } = await orgLocale(ctx);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const regime = await resolveRegimeOn(ctx, legalEntityId, input.claimDate);
    const party = await resolveCanonicalParty(ctx, input.partyId);

    const advanceId = input.advanceId ? input.advanceId.toLowerCase() : null;
    let openAdvanceRemaining: string | null = null;

    if (input.kind === 'advance_settlement') {
      if (!advanceId) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Quyết toán tạm ứng bắt buộc phải chọn khoản tạm ứng TK 141');
      }
      const advance = await ctx.trx
        .selectFrom('ludy_finance.employee_advance')
        .select(['id', 'legal_entity_id', 'party_id', 'advance_date', 'amount', 'settled_amount', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', advanceId)
        .executeTakeFirst();
      if (!advance || advance.legal_entity_id !== legalEntityId) {
        throw new DomainError('ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng trong pháp nhân này');
      }
      if (advance.party_id !== party.id) {
        throw new DomainError('EXPENSE_CLAIM_PARTY_MISMATCH', 422, 'Đối tượng quyết toán phải trùng với nhân viên đã nhận tạm ứng');
      }
      if (advance.status !== 'disbursed' && advance.status !== 'partially_settled') {
        throw new DomainError('ADVANCE_NOT_OPEN', 409, 'Khoản tạm ứng chưa giải ngân hoặc đã quyết toán hết');
      }
      if (input.claimDate < advance.advance_date) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Ngày quyết toán không được sớm hơn ngày tạm ứng');
      }
      openAdvanceRemaining = canonical(money(advance.amount).minus(money(advance.settled_amount)));
    } else if (advanceId !== null) {
      throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Hoàn chi trực tiếp không gắn với khoản tạm ứng');
    }

    // Validate linked purchase documents and receipt files within the org.
    const linkedDocIds = input.lines.flatMap((l) => (l.purchaseDocumentId ? [l.purchaseDocumentId.toLowerCase()] : []));
    if (linkedDocIds.length !== new Set(linkedDocIds).size) {
      throw new DomainError('EXPENSE_CLAIM_INVALID_DOCUMENT', 422, 'Không thể chọn trùng một chứng từ mua vào nhiều lần trong cùng một đề nghị');
    }
    const docMap = await resolvePurchaseDocsForClaim(ctx, legalEntityId, linkedDocIds, { lock: true, claimDate: input.claimDate, regime });

    const linkedFileIds = [...new Set(input.lines.flatMap((l) => (l.receiptFileId ? [l.receiptFileId.toLowerCase()] : [])))];
    if (linkedFileIds.length > 0) {
      const files = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'source', 'upload_entity_id', 'original_deleted_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', linkedFileIds)
        .execute();
      const fileById = new Map(files.map((f) => [f.id.toLowerCase(), f]));
      const allowedStandaloneReceiptSources = new Set(['expense_receipt', 'upload', 'email']);
      const allowedLinkedDocSources = new Set(['expense_receipt', 'upload', 'email', 'social']);
      const targetEntity = legalEntityId.toLowerCase();
      for (const l of input.lines) {
        if (!l.receiptFileId) continue;
        const fid = l.receiptFileId.toLowerCase();
        const file = fileById.get(fid);
        if (!file || file.original_deleted_at !== null) {
          throw new DomainError('FILE_NOT_FOUND', 422, 'Tệp hóa đơn/chứng từ đính kèm không tồn tại trong tổ chức');
        }
        const linkedDocSourceFileId = l.purchaseDocumentId
          ? docMap.get(l.purchaseDocumentId.toLowerCase())?.sourceFileId ?? null
          : null;
        if (fid === linkedDocSourceFileId) {
          // Entity ownership is already verified by resolvePurchaseDocsForClaim(legalEntityId), including
          // re-read (readAgainIn) bills whose underlying file keeps its original upload_entity_id.
          if (!allowedLinkedDocSources.has(file.source)) {
            throw new DomainError('FILE_NOT_FOUND', 422, 'Tệp hóa đơn/chứng từ đính kèm không tồn tại trong tổ chức');
          }
          continue;
        }
        if (
          !allowedStandaloneReceiptSources.has(file.source) ||
          (file.upload_entity_id !== null && file.upload_entity_id.toLowerCase() !== targetEntity)
        ) {
          throw new DomainError('FILE_NOT_FOUND', 422, 'Tệp hóa đơn/chứng từ đính kèm không tồn tại trong tổ chức');
        }
      }
    }

    const rawLines = input.lines.map((l, idx) => {
      assertBookAmount(l.amountNet, bookCurrency, { lineNo: idx + 1 });
      assertBookAmount(l.vatAmount, bookCurrency, { lineNo: idx + 1 });
      const lineTotal = money(l.amountNet).plus(money(l.vatAmount));
      if (!lineTotal.greaterThan(0)) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, `Dòng ${idx + 1} phải có tổng tiền lớn hơn 0`);
      }
      const docId = l.purchaseDocumentId ? l.purchaseDocumentId.toLowerCase() : null;
      if (docId) {
        const doc = docMap.get(docId);
        if (doc && lineTotal.greaterThan(money(doc.total))) {
          throw new DomainError('EXPENSE_CLAIM_INVALID_DOCUMENT', 422, `Số tiền dòng ${idx + 1} vượt quá tổng tiền của chứng từ mua vào liên kết`);
        }
      }
      return {
        lineNo: idx + 1,
        expenseDate: l.expenseDate,
        description: l.description.trim(),
        expenseAccount: l.expenseAccount,
        amountNet: canonical(money(l.amountNet)),
        vatAmount: canonical(money(l.vatAmount)),
        vatDeductible: l.vatDeductible,
        paymentMethod: l.paymentMethod,
        vendorName: l.vendorName?.trim() || null,
        vendorTaxCode: l.vendorTaxCode?.trim() || null,
        invoiceSeries: l.invoiceSeries?.trim() || null,
        invoiceNumber: l.invoiceNumber?.trim() || null,
        invoiceDate: l.invoiceDate ?? null,
        purchaseDocumentId: docId,
        receiptFileId: l.receiptFileId ? l.receiptFileId.toLowerCase() : null,
        ...(l.costObject
          ? {
              costObject: {
                kind: l.costObject.kind,
                code: l.costObject.code.trim().toUpperCase(),
                id: l.costObject.id ? l.costObject.id.toLowerCase() : null,
              },
            }
          : {}),
      };
    });

    const evaluated = evaluateExpenseClaimLines(rawLines, { localizationPack });
    assertPurchaseDocLineBounds(evaluated.lines, docMap);
    const deltaRes = resolveClaimDelta({
      kind: input.kind,
      claimTotal: evaluated.totalAmount,
      openAdvanceRemaining,
      requestedDeltaMode: input.deltaMode,
    });
    if (!deltaRes.ok) {
      throw new DomainError(deltaRes.code, 422, deltaRes.message);
    }

    const payoutAccount = input.payoutAccount ?? null;
    if (deltaRes.value.needsPayoutAccount) {
      if (!payoutAccount || !isCashOrBankAccount(payoutAccount, regime)) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, cashBankAccountErrorMessage(regime, 'claim'));
      }
    } else if (payoutAccount !== null && !isCashOrBankAccount(payoutAccount, regime)) {
      throw new DomainError('EXPENSE_CLAIM_INVALID', 422, cashBankAccountErrorMessage(regime, 'claim'));
    }

    // Validate every account against the legal entity's active chart on claimDate.
    const accountsToCheck = collectClaimAccounts(input.kind, evaluated.lines, payoutAccount, regime);
    await assertUsableAccounts(ctx, accountsToCheck, { legalEntityId, date: input.claimDate });

    const insertedHeader = await ctx.trx
      .insertInto('ludy_finance.expense_claim')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        party_id: party.id,
        kind: input.kind,
        advance_id: advanceId,
        claim_date: input.claimDate,
        title: input.title.trim(),
        total_net: evaluated.totalNet,
        total_vat: evaluated.totalVat,
        total_amount: evaluated.totalAmount,
        delta_amount: deltaRes.value.deltaAmount,
        delta_mode: deltaRes.value.deltaMode,
        payout_account: payoutAccount,
        has_vat_non_cash_risk: evaluated.hasVatNonCashRisk,
        has_missing_invoice: evaluated.hasMissingInvoice,
        ly_flags: sql<string>`${JSON.stringify(evaluated.lyFlags)}::jsonb`,
        status: 'draft',
        proposal_id: null,
        settlement_journal_entry_id: null,
        delta_voucher_id: null,
        created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const insertedLines = await ctx.trx
      .insertInto('ludy_finance.expense_claim_line')
      .values(
        evaluated.lines.map((l) => ({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          claim_id: insertedHeader.id,
          line_no: l.lineNo,
          expense_date: l.expenseDate,
          description: l.description,
          expense_account: l.expenseAccount,
          amount_net: l.amountNet,
          vat_amount: l.vatAmount,
          vat_deductible: l.vatDeductible,
          total: l.total,
          payment_method: l.paymentMethod,
          vendor_name: l.vendorName,
          vendor_tax_code: l.vendorTaxCode,
          invoice_series: l.invoiceSeries,
          invoice_number: l.invoiceNumber,
          invoice_date: l.invoiceDate,
          purchase_document_id: l.purchaseDocumentId,
          receipt_file_id: l.receiptFileId,
          vat_non_cash_risk: l.vatNonCashRisk,
          missing_vat_invoice: l.missingVatInvoice,
          cost_object_kind: l.costObject?.kind ?? null,
          cost_object_code: l.costObject ? l.costObject.code.trim().toUpperCase() : null,
          cost_object_id: l.costObject?.id ?? null,
        })),
      )
      .returningAll()
      .execute();

    ctx.audit({
      claimId: insertedHeader.id,
      legalEntityId,
      partyId: party.id,
      kind: input.kind,
      advanceId,
      totalAmount: evaluated.totalAmount,
      deltaAmount: deltaRes.value.deltaAmount,
      deltaMode: deltaRes.value.deltaMode,
      hasVatNonCashRisk: evaluated.hasVatNonCashRisk,
      hasMissingInvoice: evaluated.hasMissingInvoice,
      lineCount: insertedLines.length,
    });

    return {
      ...toClaimView({ ...insertedHeader, party_name: party.name }),
      lines: insertedLines.sort((a, b) => a.line_no - b.line_no).map(toClaimLineView),
    };
  },
});

export const expenseClaimPrepare = defineCommand({
  name: 'finance.expense_claim.prepare',
  input: zExpenseClaimPrepareInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input) => {
    const claimId = input.claimId.toLowerCase();
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${EXPENSE_CLAIM_COMMAND}:${claimId}`}, 0))`.execute(ctx.trx);

    const detail = await loadClaimDetailById(ctx, claimId);
    if (!detail) {
      throw new DomainError('EXPENSE_CLAIM_NOT_FOUND', 404, 'Không tìm thấy đề nghị quyết toán / hoàn chi');
    }
    if (detail.status !== 'draft' && detail.status !== 'pending_approval') {
      throw new DomainError('EXPENSE_CLAIM_NOT_PREPARABLE', 409, 'Đề nghị này không ở trạng thái nháp để trình duyệt');
    }
    if (detail.lines.length === 0) {
      throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Đề nghị phải có ít nhất 1 dòng chi phí');
    }

    const existingPending = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', EXPENSE_CLAIM_COMMAND)
      .where('status', '=', 'pending')
      .where(sql<string>`pg_catalog.lower(payload->>'claimId')`, '=', claimId)
      .executeTakeFirst();
    if (existingPending) {
      throw new DomainError('EXPENSE_CLAIM_PROPOSAL_PENDING', 409, 'Đề nghị này đã có yêu cầu duyệt đang chờ', {
        proposalId: existingPending.id,
      });
    }

    const legalEntityId = await resolveLegalEntity(ctx, detail.legalEntityId);
    let openAdvanceRemaining: string | null = null;
    if (detail.kind === 'advance_settlement') {
      if (!detail.advanceId) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Thiếu khoản tạm ứng cần quyết toán');
      }
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${EXPENSE_CLAIM_COMMAND}:advance:${detail.advanceId}`}, 0))`.execute(ctx.trx);
      const pendingForAdvance = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('command', 'in', [EXPENSE_CLAIM_COMMAND, ADVANCE_REFUND_COMMAND])
        .where('status', '=', 'pending')
        .where(sql<string>`pg_catalog.lower(payload->>'advanceId')`, '=', detail.advanceId.toLowerCase())
        .executeTakeFirst();
      if (pendingForAdvance) {
        throw new DomainError('ADVANCE_SETTLEMENT_PENDING', 409, 'Khoản tạm ứng này đang có đề nghị quyết toán khác chờ duyệt', {
          proposalId: pendingForAdvance.id,
        });
      }
      const advance = await ctx.trx
        .selectFrom('ludy_finance.employee_advance')
        .select(['advance_date', 'amount', 'settled_amount', 'status', 'legal_entity_id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', detail.advanceId)
        .executeTakeFirst();
      if (!advance || advance.legal_entity_id !== legalEntityId || (advance.status !== 'disbursed' && advance.status !== 'partially_settled')) {
        throw new DomainError('ADVANCE_NOT_OPEN', 409, 'Khoản tạm ứng không còn số dư mở để quyết toán');
      }
      if (detail.claimDate < advance.advance_date) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Ngày quyết toán không được sớm hơn ngày tạm ứng');
      }
      openAdvanceRemaining = canonical(money(advance.amount).minus(money(advance.settled_amount)));
    }

    const { baseCurrency: bookCurrency, localizationPack } = await orgLocale(ctx);
    const evaluated = evaluateExpenseClaimLines(detail.lines, { localizationPack });
    if (evaluated.blockingNonCashVatLineNos.length > 0 && !input.acknowledgeNonCashVatRisk) {
      throw new DomainError(
        'NON_CASH_VAT_GATE_BLOCKED',
        422,
        'Có dòng chi phí thanh toán tiền mặt từ 5 triệu VND trở lên (Nghị định 181/2025/NĐ-CP) chưa đủ điều kiện khấu trừ thuế GTGT (TK 1331). Hãy bỏ chọn khấu trừ VAT (tính vào chi phí) hoặc xác nhận rủi ro trước khi trình duyệt.',
        { lineNos: evaluated.blockingNonCashVatLineNos },
      );
    }

    const deltaRes = resolveClaimDelta({
      kind: detail.kind,
      claimTotal: evaluated.totalAmount,
      openAdvanceRemaining,
      requestedDeltaMode: detail.deltaMode,
    });
    if (!deltaRes.ok) {
      throw new DomainError(deltaRes.code, 422, deltaRes.message);
    }
    const regime = await resolveRegimeOn(ctx, legalEntityId, detail.claimDate);
    if (deltaRes.value.needsPayoutAccount && (!detail.payoutAccount || !isCashOrBankAccount(detail.payoutAccount, regime))) {
      throw new DomainError('EXPENSE_CLAIM_INVALID', 422, cashBankAccountErrorMessage(regime, 'claim'));
    }

    await assertPeriodOpen(ctx, legalEntityId, detail.claimDate);
    const prepareDocMap = await resolvePurchaseDocsForClaim(
      ctx,
      legalEntityId,
      detail.lines.flatMap((l) => (l.purchaseDocumentId ? [l.purchaseDocumentId] : [])),
      { excludeClaimId: detail.id, lock: true, claimDate: detail.claimDate, regime },
    );
    assertPurchaseDocLineBounds(evaluated.lines, prepareDocMap);

    const accountsToCheck = collectClaimAccounts(detail.kind, evaluated.lines, detail.payoutAccount, regime);
    await assertUsableAccounts(ctx, accountsToCheck, { legalEntityId, date: detail.claimDate });

    const linesDigest = computeClaimLinesDigest({
      claimId: detail.id,
      partyId: detail.partyId,
      kind: detail.kind,
      advanceId: detail.advanceId,
      claimDate: detail.claimDate,
      totalNet: evaluated.totalNet,
      totalVat: evaluated.totalVat,
      totalAmount: evaluated.totalAmount,
      deltaAmount: deltaRes.value.deltaAmount,
      deltaMode: deltaRes.value.deltaMode,
      payoutAccount: detail.payoutAccount,
      lines: evaluated.lines,
    });

    const built: ExpenseClaimProposalPayload = zExpenseClaimProposalPayload.parse({
      claimId: detail.id,
      legalEntityId,
      partyId: detail.partyId,
      partyName: detail.partyName,
      kind: detail.kind,
      advanceId: detail.advanceId,
      date: detail.claimDate,
      title: detail.title,
      totalNet: evaluated.totalNet,
      totalVat: evaluated.totalVat,
      totalAmount: evaluated.totalAmount,
      total: evaluated.totalAmount,
      deltaAmount: deltaRes.value.deltaAmount,
      deltaMode: deltaRes.value.deltaMode,
      payoutAccount: detail.payoutAccount,
      hasVatNonCashRisk: evaluated.hasVatNonCashRisk,
      hasMissingInvoice: evaluated.hasMissingInvoice,
      acknowledgeNonCashVatRisk: input.acknowledgeNonCashVatRisk,
      lyFlags: evaluated.lyFlags,
      lineCount: evaluated.lines.length,
      linesDigest,
    });

    const stamped = await stampBooks(ctx, built);
    const label = detail.kind === 'advance_settlement' ? 'quyết toán tạm ứng' : 'hoàn chi nhân viên';
    return {
      kind: EXPENSE_CLAIM_KIND,
      command: EXPENSE_CLAIM_COMMAND,
      title: `Duyệt ${label} ${evaluated.totalAmount} ${bookCurrency}`.slice(0, 300),
      payload: stamped,
      legalEntityId,
    };
  },
});

export const expenseClaimApprove = defineCommand({
  name: 'finance.expense_claim.approve',
  input: zExpenseClaimApproveInput,
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: EXPENSE_CLAIM_KIND,
  target: (input) => ({ type: 'finance.expense_claim', id: input.payload.claimId }),
  handler: async (ctx, { payload }): Promise<ExpenseClaimApproveResult> => {
    if (!ctx.proposalId || ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    }
    const claimId = payload.claimId.toLowerCase();
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${EXPENSE_CLAIM_COMMAND}:${claimId}`}, 0))`.execute(ctx.trx);

    const lockedClaim = await ctx.trx
      .selectFrom('ludy_finance.expense_claim')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!lockedClaim) {
      throw new DomainError('EXPENSE_CLAIM_NOT_FOUND', 404, 'Không tìm thấy đề nghị quyết toán / hoàn chi');
    }
    if (lockedClaim.status !== 'draft' && lockedClaim.status !== 'pending_approval') {
      throw new DomainError('EXPENSE_CLAIM_ALREADY_PROCESSED', 409, 'Đề nghị này đã được duyệt hoặc hủy');
    }

    const legalEntityId = await resolveLegalEntity(ctx, lockedClaim.legal_entity_id);
    await lockBooks(ctx, legalEntityId);

    const lineRows = await ctx.trx
      .selectFrom('ludy_finance.expense_claim_line')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('claim_id', '=', lockedClaim.id)
      .orderBy('line_no', 'asc')
      .execute();
    if (lineRows.length === 0) {
      throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Đề nghị không có dòng chi phí nào');
    }

    let lockedAdvance:
      | { id: string; advance_date: string; amount: string; settled_amount: string; status: string; party_id: string; legal_entity_id: string }
      | undefined;
    let openAdvanceRemaining: string | null = null;
    if (lockedClaim.kind === 'advance_settlement') {
      if (!lockedClaim.advance_id) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Thiếu khoản tạm ứng cần quyết toán');
      }
      lockedAdvance = await ctx.trx
        .selectFrom('ludy_finance.employee_advance')
        .select(['id', 'advance_date', 'amount', 'settled_amount', 'status', 'party_id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', lockedClaim.advance_id)
        .forUpdate()
        .executeTakeFirst();
      if (!lockedAdvance || lockedAdvance.legal_entity_id !== legalEntityId) {
        throw new DomainError('ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng cần quyết toán');
      }
      if (lockedAdvance.status !== 'disbursed' && lockedAdvance.status !== 'partially_settled') {
        throw new DomainError('ADVANCE_NOT_OPEN', 409, 'Khoản tạm ứng không còn số dư mở để quyết toán');
      }
      if (lockedClaim.claim_date < lockedAdvance.advance_date) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, 'Ngày quyết toán không được sớm hơn ngày tạm ứng');
      }
      openAdvanceRemaining = canonical(money(lockedAdvance.amount).minus(money(lockedAdvance.settled_amount)));
    }

    const { localizationPack } = await orgLocale(ctx);
    const mappedLines = lineRows.map(toClaimLineView);
    const evaluated = evaluateExpenseClaimLines(mappedLines, { localizationPack });
    if (evaluated.blockingNonCashVatLineNos.length > 0 && !payload.acknowledgeNonCashVatRisk) {
      throw new DomainError(
        'NON_CASH_VAT_GATE_BLOCKED',
        422,
        'Không thể tự động khấu trừ thuế GTGT (TK 1331) cho khoản chi tiền mặt từ 5 triệu VND trở lên chưa được xác nhận rủi ro',
        { lineNos: evaluated.blockingNonCashVatLineNos },
      );
    }

    const deltaRes = resolveClaimDelta({
      kind: lockedClaim.kind as ExpenseClaimKindContract,
      claimTotal: evaluated.totalAmount,
      openAdvanceRemaining,
      requestedDeltaMode: lockedClaim.delta_mode as ExpenseClaimDeltaModeContract,
    });
    if (!deltaRes.ok) {
      throw new DomainError(deltaRes.code, 422, deltaRes.message);
    }

    const currentDigest = computeClaimLinesDigest({
      claimId: lockedClaim.id,
      partyId: lockedClaim.party_id,
      kind: lockedClaim.kind as ExpenseClaimKindContract,
      advanceId: lockedClaim.advance_id,
      claimDate: lockedClaim.claim_date,
      totalNet: evaluated.totalNet,
      totalVat: evaluated.totalVat,
      totalAmount: evaluated.totalAmount,
      deltaAmount: deltaRes.value.deltaAmount,
      deltaMode: deltaRes.value.deltaMode,
      payoutAccount: lockedClaim.payout_account,
      lines: evaluated.lines,
    });

    if (
      lockedClaim.legal_entity_id !== payload.legalEntityId.toLowerCase() ||
      currentDigest !== payload.linesDigest
    ) {
      throw new DomainError(
        'EXPENSE_CLAIM_CHANGED',
        409,
        'Số liệu đề nghị quyết toán hoặc số dư tạm ứng đã thay đổi từ lúc trình duyệt; hãy lập lại đề xuất',
      );
    }

    const regime = await resolveRegimeOn(ctx, legalEntityId, lockedClaim.claim_date);
    const accounts = advanceAccountsFor(regime);
    const intl = isInternationalRegime(regime);
    const accountsToCheck = collectClaimAccounts(
      lockedClaim.kind as ExpenseClaimKindContract,
      evaluated.lines,
      lockedClaim.payout_account,
      regime,
    );

    await refuseChangedBooks(ctx, payload, legalEntityId, accountsToCheck);
    await assertPeriodOpen(ctx, legalEntityId, lockedClaim.claim_date);
    await assertUsableAccounts(ctx, accountsToCheck, { legalEntityId, date: lockedClaim.claim_date });

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lockedClaim.party_id)
      .forShare()
      .executeTakeFirst();
    if (!party) {
      throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy đối tượng quyết toán');
    }

    const docMap = await resolvePurchaseDocsForClaim(
      ctx,
      legalEntityId,
      evaluated.lines.flatMap((l) => (l.purchaseDocumentId ? [l.purchaseDocumentId] : [])),
      { excludeClaimId: lockedClaim.id, lock: true, claimDate: payload.date, regime },
    );
    assertPurchaseDocLineBounds(evaluated.lines, docMap);

    let settlementJournalEntryId: string | null = null;
    let deltaVoucherId: string | null = null;
    let deltaJournalEntryId: string | null = null;

    if (lockedClaim.kind === 'advance_settlement') {
      const settlementLines = buildSettlementJournalLines({
        employeePartyId: party.id,
        regime,
        lines: evaluated.lines.map((l) => ({
          ...l,
          supplierPartyId: l.purchaseDocumentId ? (docMap.get(l.purchaseDocumentId)?.supplierPartyId ?? null) : null,
        })),
      });
      if (!journalIsBalanced(settlementLines)) {
        throw new DomainError('UNBALANCED', 422, 'Bút toán quyết toán không cân');
      }

      settlementJournalEntryId = await postNewEntry(ctx, {
        entryDate: lockedClaim.claim_date,
        description: `${intl ? 'Advance settlement' : 'Quyết toán tạm ứng'}: ${lockedClaim.title}`.slice(0, 300),
        sourceType: EXPENSE_CLAIM_SOURCE,
        sourceId: lockedClaim.id,
        legalEntityId,
        lines: settlementLines,
      });

      const deltaVal = money(deltaRes.value.deltaAmount);
      if (deltaRes.value.deltaMode === 'refund_now' && deltaVal.lessThan(0)) {
        const refundAmount = canonical(deltaVal.negated());
        const payoutAccount = lockedClaim.payout_account;
        if (!payoutAccount || !isCashOrBankAccount(payoutAccount, regime)) {
          throw new DomainError('EXPENSE_CLAIM_INVALID', 422, cashBankAccountErrorMessage(regime, 'refund'));
        }
        const refundVoucher = zCashVoucherProposal.parse({
          type: voucherTypeForPayout(payoutAccount, 'in', regime),
          date: lockedClaim.claim_date,
          cashAccount: payoutAccount,
          party: { id: party.id, name: party.name, taxCode: party.tax_code },
          personName: party.name.slice(0, 120),
          description: `${intl ? 'Advance surplus refund' : 'Thu hoàn ứng thừa'}: ${lockedClaim.title}`.slice(0, 300),
          lines: [{ account: accounts.advance, amount: refundAmount, memo: intl ? 'Employee advance refund' : 'Hoàn ứng tạm ứng (TK 141)' }],
          total: refundAmount,
          legalEntityId,
          ...(payload.regime ? { regime: payload.regime } : {}),
          ...(payload.chartVersion ? { chartVersion: payload.chartVersion } : {}),
        });
        const posted = await recordVoucherPayload(ctx, refundVoucher);
        deltaVoucherId = posted.voucherId;
        deltaJournalEntryId = posted.journalEntryId;
      } else if (deltaRes.value.deltaMode === 'payout_now' && deltaVal.greaterThan(0)) {
        const extraAmount = canonical(deltaVal);
        const payoutAccount = lockedClaim.payout_account;
        if (!payoutAccount || !isCashOrBankAccount(payoutAccount, regime)) {
          throw new DomainError('EXPENSE_CLAIM_INVALID', 422, cashBankAccountErrorMessage(regime, 'claim'));
        }
        const extraVoucher = zCashVoucherProposal.parse({
          type: voucherTypeForPayout(payoutAccount, 'out', regime),
          date: lockedClaim.claim_date,
          cashAccount: payoutAccount,
          party: { id: party.id, name: party.name, taxCode: party.tax_code },
          personName: party.name.slice(0, 120),
          description: `${intl ? 'Additional settlement payout' : 'Chi bổ sung quyết toán tạm ứng'}: ${lockedClaim.title}`.slice(0, 300),
          lines: [{ account: accounts.advance, amount: extraAmount, memo: intl ? 'Additional settlement payout' : 'Chi bổ sung quyết toán tạm ứng (TK 141)' }],
          total: extraAmount,
          legalEntityId,
          ...(payload.regime ? { regime: payload.regime } : {}),
          ...(payload.chartVersion ? { chartVersion: payload.chartVersion } : {}),
        });
        const posted = await recordVoucherPayload(ctx, extraVoucher);
        deltaVoucherId = posted.voucherId;
        deltaJournalEntryId = posted.journalEntryId;
      }

      if (lockedAdvance && deltaRes.value.nextAdvanceStatus) {
        const nextSettled = canonical(money(lockedAdvance.settled_amount).plus(money(deltaRes.value.advanceSettledIncrement)));
        await ctx.trx
          .updateTable('ludy_finance.employee_advance')
          .set({
            settled_amount: nextSettled,
            status: deltaRes.value.nextAdvanceStatus,
            updated_at: sql`pg_catalog.now()`,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', lockedAdvance.id)
          .execute();
      }
    } else {
      // direct_reimbursement (advance_id IS NULL)
      const payoutAccount = lockedClaim.payout_account;
      if (!payoutAccount || !isCashOrBankAccount(payoutAccount, regime)) {
        throw new DomainError('EXPENSE_CLAIM_INVALID', 422, cashBankAccountErrorMessage(regime, 'claim'));
      }
      const hasPrebookedDocs = evaluated.lines.some((l) => l.purchaseDocumentId !== null);
      const voucherLines: Array<{
        account: string;
        amount: string;
        memo?: string;
        costObject?: { kind: 'project' | 'contract' | 'department'; code: string; id?: string | null | undefined } | null | undefined;
      }> = [];
      if (!hasPrebookedDocs) {
        for (const l of evaluated.lines) {
          const net = money(l.amountNet);
          const vat = money(l.vatAmount);
          const tag = l.costObject ? { costObject: l.costObject } : {};
          if (l.vatDeductible && vat.greaterThan(0)) {
            if (net.greaterThan(0)) {
              voucherLines.push({ account: l.expenseAccount, amount: canonical(net), memo: l.description.slice(0, 200), ...tag });
            }
            voucherLines.push({
              account: accounts.inputVat,
              amount: canonical(vat),
              memo: (intl ? `Input tax - ${l.description}` : `Thuế GTGT đầu vào - ${l.description}`).slice(0, 200),
            });
          } else {
            voucherLines.push({ account: l.expenseAccount, amount: l.total, memo: l.description.slice(0, 200), ...tag });
          }
        }
      }
      if (hasPrebookedDocs || voucherLines.length > VOUCHER_MAX_LINES) {
        const settlementLines = buildSettlementJournalLines({
          employeePartyId: party.id,
          clearingAccount: accounts.otherPayable,
          regime,
          lines: evaluated.lines.map((l) => ({
            ...l,
            supplierPartyId: l.purchaseDocumentId ? (docMap.get(l.purchaseDocumentId)?.supplierPartyId ?? null) : null,
          })),
        });
        if (!journalIsBalanced(settlementLines)) {
          throw new DomainError('UNBALANCED', 422, 'Bút toán hoàn chi không cân');
        }
        settlementJournalEntryId = await postNewEntry(ctx, {
          entryDate: lockedClaim.claim_date,
          description: `${intl ? 'Direct reimbursement expense' : 'Ghi nhận chi phí hoàn ứng trực tiếp'}: ${lockedClaim.title}`.slice(0, 300),
          sourceType: EXPENSE_CLAIM_SOURCE,
          sourceId: lockedClaim.id,
          legalEntityId,
          lines: settlementLines,
        });
        const reimburseVoucher = zCashVoucherProposal.parse({
          type: voucherTypeForPayout(payoutAccount, 'out', regime),
          date: lockedClaim.claim_date,
          cashAccount: payoutAccount,
          party: { id: party.id, name: party.name, taxCode: party.tax_code },
          personName: party.name.slice(0, 120),
          description: `${intl ? 'Employee reimbursement' : 'Chi hoàn tiền nhân viên'}: ${lockedClaim.title}`.slice(0, 300),
          lines: [{ account: accounts.otherPayable, amount: evaluated.totalAmount, memo: intl ? 'Employee direct reimbursement' : 'Hoàn chi trực tiếp nhân viên (TK 3388)' }],
          total: evaluated.totalAmount,
          legalEntityId,
          ...(payload.regime ? { regime: payload.regime } : {}),
          ...(payload.chartVersion ? { chartVersion: payload.chartVersion } : {}),
        });
        const posted = await recordVoucherPayload(ctx, reimburseVoucher);
        deltaVoucherId = posted.voucherId;
        deltaJournalEntryId = posted.journalEntryId;
      } else {
        const reimburseVoucher = zCashVoucherProposal.parse({
          type: voucherTypeForPayout(payoutAccount, 'out', regime),
          date: lockedClaim.claim_date,
          cashAccount: payoutAccount,
          party: { id: party.id, name: party.name, taxCode: party.tax_code },
          personName: party.name.slice(0, 120),
          description: `${intl ? 'Employee reimbursement' : 'Chi hoàn tiền nhân viên'}: ${lockedClaim.title}`.slice(0, 300),
          lines: voucherLines,
          total: evaluated.totalAmount,
          legalEntityId,
          ...(payload.regime ? { regime: payload.regime } : {}),
          ...(payload.chartVersion ? { chartVersion: payload.chartVersion } : {}),
        });
        const posted = await recordVoucherPayload(ctx, reimburseVoucher);
        deltaVoucherId = posted.voucherId;
        deltaJournalEntryId = posted.journalEntryId;
        settlementJournalEntryId = posted.journalEntryId;
      }
    }

    const updatedHeader = await ctx.trx
      .updateTable('ludy_finance.expense_claim')
      .set({
        delta_amount: deltaRes.value.deltaAmount,
        delta_mode: deltaRes.value.deltaMode,
        has_vat_non_cash_risk: evaluated.hasVatNonCashRisk,
        has_missing_invoice: evaluated.hasMissingInvoice,
        ly_flags: sql<string>`${JSON.stringify(evaluated.lyFlags)}::jsonb`,
        status: 'approved',
        proposal_id: ctx.proposalId,
        settlement_journal_entry_id: settlementJournalEntryId,
        delta_voucher_id: deltaVoucherId,
        updated_at: sql`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lockedClaim.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      claimId: updatedHeader.id,
      legalEntityId,
      partyId: updatedHeader.party_id,
      kind: updatedHeader.kind,
      advanceId: updatedHeader.advance_id,
      totalAmount: evaluated.totalAmount,
      deltaAmount: deltaRes.value.deltaAmount,
      deltaMode: deltaRes.value.deltaMode,
      acknowledgeNonCashVatRisk: payload.acknowledgeNonCashVatRisk,
      settlementJournalEntryId,
      deltaVoucherId,
    });
    await ctx.emit('finance.expense_claim.approved', {
      claimId: updatedHeader.id,
      kind: updatedHeader.kind,
      settlementJournalEntryId,
      deltaVoucherId,
    });

    return {
      claim: {
        ...toClaimView({ ...updatedHeader, party_name: party.name }),
        lines: mappedLines,
      },
      settlementJournalEntryId,
      deltaVoucherId,
      deltaJournalEntryId,
    };
  },
});

export const expenseClaimCancel = defineCommand({
  name: 'finance.expense_claim.cancel',
  input: zExpenseClaimCancelInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: REQUESTERS,
  target: (input) => ({ type: 'finance.expense_claim', id: input.claimId }),
  handler: async (ctx, input): Promise<ExpenseClaimDetailView> => {
    const claimId = input.claimId.toLowerCase();
    const locked = await ctx.trx
      .selectFrom('ludy_finance.expense_claim')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) {
      throw new DomainError('EXPENSE_CLAIM_NOT_FOUND', 404, 'Không tìm thấy đề nghị quyết toán / hoàn chi');
    }
    if (locked.status !== 'draft' && locked.status !== 'pending_approval') {
      throw new DomainError('EXPENSE_CLAIM_CANNOT_CANCEL', 409, 'Chỉ hủy được đề nghị chưa duyệt ghi sổ');
    }

    await ctx.trx
      .updateTable('ludy_finance.expense_claim')
      .set({ status: 'cancelled', updated_at: sql`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.id)
      .execute();

    ctx.audit({ claimId: locked.id, legalEntityId: locked.legal_entity_id, status: 'cancelled' });

    const detail = await loadClaimDetailById(ctx, locked.id);
    if (!detail) throw new DomainError('EXPENSE_CLAIM_NOT_FOUND', 404, 'Không tìm thấy đề nghị quyết toán / hoàn chi');
    return detail;
  },
});

export const expenseClaimList = defineQuery({
  name: 'finance.expense_claim.list',
  input: zExpenseClaimListInput,
  access: ALL,
  handler: async (ctx, input): Promise<ExpenseClaimListResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const limit = input.limit ?? 50;

    let query = ctx.trx
      .selectFrom('ludy_finance.expense_claim as c')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'c.org_id').onRef('p.id', '=', 'c.party_id'))
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.party_id',
        'p.name as party_name',
        'c.kind',
        'c.advance_id',
        'c.claim_date',
        'c.title',
        'c.total_net',
        'c.total_vat',
        'c.total_amount',
        'c.delta_amount',
        'c.delta_mode',
        'c.payout_account',
        'c.has_vat_non_cash_risk',
        'c.has_missing_invoice',
        'c.ly_flags',
        'c.status',
        'c.proposal_id',
        'c.settlement_journal_entry_id',
        'c.delta_voucher_id',
        'c.created_by',
        'c.created_at',
        'c.updated_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', legalEntityId);

    if (input.partyId) query = query.where('c.party_id', '=', input.partyId.toLowerCase());
    if (input.advanceId) query = query.where('c.advance_id', '=', input.advanceId.toLowerCase());
    if (input.kind) query = query.where('c.kind', '=', input.kind);
    if (input.status) query = query.where('c.status', '=', input.status);

    const rows = await query
      .orderBy('c.claim_date', 'desc')
      .orderBy('c.id', 'desc')
      .limit(Math.min(limit, EMPLOYEE_ADVANCE_LIST_MAX))
      .execute();

    return {
      legalEntityId,
      items: rows.map(toClaimView),
    };
  },
});

export const expenseClaimGet = defineQuery({
  name: 'finance.expense_claim.get',
  input: zExpenseClaimGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<ExpenseClaimDetailView | null> => {
    return loadClaimDetailById(ctx, input.claimId);
  },
});

export const employeeAdvanceCommands = [
  advanceRequestCreate,
  advanceRequestPrepare,
  advanceRequestApprove,
  advanceRequestRefundPrepare,
  advanceRequestRefundApprove,
  advanceRequestCancel,
  expenseClaimCreate,
  expenseClaimPrepare,
  expenseClaimApprove,
  expenseClaimCancel,
] as const;

export const employeeAdvanceQueries = [
  advanceRequestList,
  advanceRequestGet,
  expenseClaimList,
  expenseClaimGet,
] as const;
