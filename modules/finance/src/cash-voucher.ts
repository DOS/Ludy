// Cash and bank vouchers (issue #327): phiếu thu, phiếu chi, giấy báo Có, giấy báo Nợ. A voucher is a posting, so it
// follows the rules of every posting (plan §4.7: R3, P10 four-eyes, P11 fresh MFA, P12 eligible approvers):
// - finance.voucher.prepare: a user enters a voucher through kernel.proposal.request, which runs this to check it and
//   build the proposal (the party as found, the total). It writes nothing. Owners, admins and members may ask.
// - finance.voucher.record: runs only through kernel.proposal.approve, on the stored payload. It checks everything
//   again, inserts the voucher (the database numbers it from the kernel's series per
//   legal entity, type and year, PT00001, PC00001 ..., 20261103030000) and, in the same
//   transaction, posts its journal entry through the posting path, linked by source_type 'finance.cash_voucher'.
//   The database checks at commit (a deferred constraint trigger, 20261019270000) that the voucher has such an entry,
//   dated the voucher's date, that moves its cash account by its amount; it refuses the voucher otherwise. That check
//   only asks for the entry to exist by commit, not to be written in the same transaction (its error message says
//   more than it checks; applied migrations are never edited). The entry is this transaction's because this command
//   writes it right after the insert, for a voucher id the database has just generated.
// - finance.vouchers.list: the posted vouchers, page by page, with their reversal when their entry was reversed.
// - finance.voucher.get: one posted voucher by its id, for its print view (#6814); null for a voucher that is not there or not readable.
// - finance.vouchers.cash: the posted phiếu thu, phiếu chi, giấy báo Có or giấy báo Nợ of a date range, with their
//   lines, for the MISA SME export (#657).
// A voucher is corrected by reversing its entry (finance.journal.reverse); it keeps its number and shows as reversed.
// A bank voucher may be made from a bank statement line (#326, bank-match.ts): it then names the line (bankLineId),
// follows it (account, date, direction, amount) and settles it; both commands check that, and the database holds it.
import { z } from 'zod';
import { sql } from 'kysely';
import {
  PAYROLL_PAYMENT_COMMAND,
  VOUCHER_COMMAND,
  VOUCHER_KIND,
  VOUCHER_PAGE_SIZE,
  isInflow,
  isInternationalRegime,
  levelOneAccount,
  voucherCode,
  zCashVoucherProposal,
  zCashVoucherRequest,
  zId,
  zLocalDate,
  zVoucherCursor,
  zVoucherType,
  type AccountingRegime,
  type BankMatchedBy,
  type CashVoucherPage,
  type CashVoucherPrintView,
  type CashVoucherView,
  type CashVoucherProposal,
  type Check,
  type OpenForeignInvoice,
  type PayrollPaymentKind,
  type VoucherFxSettlement,
  type VoucherType,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { assertAutomationActor, LEDGER_APPROVE_PERMISSION } from '@ludy/kernel';
import { PAYROLL_POSTING_MAPS, journalIsBalanced, money, sum, type PayrollRegime } from '@ludy/l10n-vn';
import { refuseChangedBooks, stampBooks } from './books-stamp.ts';
import { assertBookAmount, orgBookCurrency, orgLocale } from './book-currency.ts';
import { assertUsableAccounts } from './accounts.ts';
import { accountNumberIsOwn, maskAccountNumber } from './account-number.ts';
import { learnAccountFromVoucher } from './bank-account-rules.ts';
import { checkBankLineVoucher, checkCounterBankLineVoucher, lineMatchFor, lockBankLines, OPEN_READ_REASONS, readParties, resolvePropagatedBankDraftParty, type StoredBankLine } from './bank-match.ts';
import { autoCloseDocumentRequestsForBankLines } from './document-request.ts';
import { duplicateBankVoucherCheck } from './bank-voucher-link.ts';
import {
  VOUCHER_LABELS,
  VOUCHER_SOURCE,
  buildVoucherJournalEntries,
  isFxGainAccount,
  voucherEntryDescription,
  voucherProblems,
  voucherTitle,
  voucherTotal,
  type VoucherProblem,
} from './domain/cash-voucher.ts';
import { loadOpenForeignInvoices, lockFxDocument, lockFxPartyBalance, resolveFxSettlements } from './fx-settlement.ts';
import { validateVoucherInvoiceAllocations } from './invoice-allocations.ts';
import { validateVoucherFeeSettlement } from './bank-fee-settlement.ts';
import { canonical } from './domain/money.ts';
import { dailyCashNets } from './cash-balance.ts';
import { firstNegativeAfter, negativeCashCheck } from './domain/cash-balance.ts';
import { HISTORY_WINDOW, amountCheck, isSupplierCashAccount, payrollLiabilityCheck, supplierCashCheck } from './domain/anomaly.ts';
import { nonCashThreshold } from './domain/non-cash-payment.ts';
import { learnFromVoucher } from './bank-rules.ts';
import { postNewEntry } from './ledger.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { customsKeyReserved } from './customs.ts';
import { dateLabel, periodLockedThrough } from './period-lock.ts';
import { booksOn, lockBooks, regimeOf } from './books.ts';
import { accountFor } from './domain/account-map.ts';
import { latestRevision, reversedSource } from './source-entry.ts';
import type { CashVoucher } from './misa.ts';
import { JOURNAL_EXPORT_LIMIT } from './queries.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const PROBLEM_MESSAGES: Record<VoucherProblem, (type: VoucherType) => string> = {
  CASH_ACCOUNT_TYPE: (type) =>
    type === 'cash_receipt' || type === 'cash_payment'
      ? `${VOUCHER_LABELS[type]} thu chi qua quỹ tiền mặt: hãy chọn tài khoản 111 hoặc tài khoản con của 111`
      : `${VOUCHER_LABELS[type]} thu chi qua ngân hàng: hãy chọn tài khoản 112 hoặc tài khoản con của 112`,
  LINE_IS_CASH_ACCOUNT: () => 'Tài khoản đối ứng không được trùng tài khoản tiền của chứng từ',
  PARTY_REQUIRED: () => 'Dòng hạch toán vào 131 hoặc 331 cần chọn đối tượng (khách hàng hoặc nhà cung cấp)',
  FX_SETTLEMENT_ACCOUNT: () => 'Dòng thanh toán hóa đơn ngoại tệ phải hạch toán vào 131 (thu) hoặc 331 (chi)',
  TOTAL_TOO_LARGE: () => 'Tổng số tiền vượt quá giới hạn cho phép',
};

function refuseProblems(type: VoucherType, problems: VoucherProblem[]): void {
  const first = problems[0];
  if (first) throw new DomainError('VOUCHER_INVALID', 422, PROBLEM_MESSAGES[first](type), { problems });
}

// The party as stored, or a refusal. Read FOR SHARE when posting, so it stays as read until commit.
async function findParty(ctx: QueryContext, partyId: string, lock: boolean) {
  let query = ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name', 'tax_code', 'duplicate_of']).where('org_id', '=', ctx.orgId).where('id', '=', partyId);
  if (lock) query = query.forShare();
  const party = await query.executeTakeFirst();
  if (!party) throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy đối tượng đã chọn; hãy chọn lại');
  return party;
}

// The checks of a voucher that depend on the entity's effective books regime (cash/bank root, party-required control accounts, FX settlement control account).
function checkVoucher(
  voucher: {
    type: VoucherType;
    cashAccount: string;
    partyId: string | null;
    lines: ReadonlyArray<{ account: string; amount: string; memo?: string | undefined; fxSettlement?: unknown }>;
  },
  regime?: AccountingRegime,
) {
  refuseProblems(voucher.type, voucherProblems(voucher, regime));
}

// The accounts of a voucher, when it is asked for and again when it is posted: in the chart of the entity's books on the voucher's date (the org's TT133 chart and in use, or the regime's own chart, #1403).
async function checkVoucherAccounts(
  ctx: QueryContext,
  voucher: { cashAccount: string; lines: CashVoucherProposal['lines']; feeSettlement?: CashVoucherProposal['feeSettlement'] },
  books: { legalEntityId: string; date: string },
) {
  const extraFxAccounts = voucher.lines.flatMap((l) => (l.fxSettlement?.fxDiffAccount ? [l.fxSettlement.fxDiffAccount] : []));
  const extraFeeAccounts = voucher.feeSettlement ? [voucher.feeSettlement.feeAccount] : [];
  await assertUsableAccounts(ctx, [voucher.cashAccount, ...voucher.lines.map((l) => l.account), ...extraFxAccounts, ...extraFeeAccounts], books);
}

export const openForeignInvoices = defineQuery({
  name: 'finance.vouchers.open_foreign_invoices',
  input: z.object({ partyId: zId, direction: z.enum(['purchase', 'sale']), search: z.string().trim().max(50).optional(), legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<OpenForeignInvoice[]> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const rows = await loadOpenForeignInvoices(ctx, { legalEntityId, direction: input.direction, partyIds: [input.partyId], search: input.search });
    return rows.map(({ partyGroupId: _group, ...invoice }) => invoice);
  },
});

// The match recorded on a voucher made from a bank line: `suggested` only when the matcher, run now on the line, suggests this very
// party for this very reason (the invoice kept only if it is one of the party's open invoices of the line's amount), so
// a request cannot label its own choice as the suggestion; anything else is the person's own choice.
async function verifiedMatch(ctx: CommandContext, line: StoredBankLine, partyId: string | null, claimed: BankMatchedBy | undefined): Promise<BankMatchedBy> {
  if (claimed?.kind !== 'suggested' || !partyId) return { kind: 'manual' };
  // The open-balance reason and the two weaker ones (#6649) only decide when no stronger one exists, so their costly reads run only for a claim of one of them.
  const { made, invoices } = await lineMatchFor(ctx, line, { status: 'open' }, await readParties(ctx), claimed.reason !== undefined && OPEN_READ_REASONS.includes(claimed.reason));
  const suggested = made.suggested;
  if (!suggested || suggested.party.id !== partyId || suggested.reason !== claimed.reason) return { kind: 'manual' };
  const named = claimed.invoice;
  // The invoice of a weak reason is the matcher's own: the one open invoice of the amount (invoice_amount), and none for a sum (#6649); a claim may not name another, since an invoice named here counts as settled once the voucher posts.
  let invoice: { series: string; number: string } | undefined;
  if (suggested.reason === 'invoice_amount') {
    if (named && suggested.invoice && named.series === suggested.invoice.series && named.number === suggested.invoice.number) invoice = named;
  } else if (suggested.reason !== 'invoices_sum') {
    if (named && invoices.some((i) => i.partyId === partyId && i.series === named.series && i.number === named.number)) invoice = named;
  }
  return { kind: 'suggested', reason: suggested.reason, ...(invoice ? { invoice } : {}) };
}

// The amounts of the party's last payment vouchers in force (cash payments and bank debits, not reversed) in one legal
// entity, newest first: what its next payment is compared with (#2419). Only the voucher's own entity, whoever asks: a
// caller who reads several entities must not put another entity's payments into a flag the first entity's members read.
async function paymentHistory(ctx: QueryContext, partyId: string, legalEntityId: string): Promise<string[]> {
  const { rows } = await sql<{ amount: string }>`
    SELECT v.amount::text AS amount
    FROM ludy_finance.cash_voucher v
    JOIN ludy_finance.journal_entry j ON j.org_id = v.org_id AND j.source_id = v.id AND j.source_type = ${VOUCHER_SOURCE} AND j.reverses_entry_id IS NULL AND ${latestRevision('j')}
    WHERE v.org_id = ${ctx.orgId} AND v.legal_entity_id = ${legalEntityId} AND v.party_id = ${partyId} AND v.voucher_type IN ('cash_payment', 'bank_debit')
      AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id)
    ORDER BY v.voucher_date DESC, v.id DESC
    LIMIT ${HISTORY_WINDOW}`.execute(ctx.trx);
  return rows.map((r) => r.amount);
}

const PAYROLL_PAYABLE_PREFIXES = ['334', '3382', '3383', '3384', '3385', '3386', '3335'] as const;

// When a plain payment voucher (finance.voucher.record) debits a payroll payable account of the entity's regime while that
// entity has a pending or live (unreversed) pay-run payment voucher for the same payroll obligation kind (#2793), raise a
// warning so the reviewer checks it does not double-pay a pay-run liability. Never run for finance.payroll_payment.prepare.
async function payrollPayableVoucherCheck(
  ctx: QueryContext,
  type: VoucherType,
  date: string,
  lines: ReadonlyArray<{ account: string }>,
  legalEntityId: string,
): Promise<Check | null> {
  if (type !== 'cash_payment' && type !== 'bank_debit') return null;
  const { regime } = await booksOn(ctx, legalEntityId, date);
  if (isInternationalRegime(regime)) return null;
  if (!lines.some((l) => PAYROLL_PAYABLE_PREFIXES.some((prefix) => l.account.startsWith(prefix)))) return null;
  const map = PAYROLL_POSTING_MAPS[regime as PayrollRegime] ?? PAYROLL_POSTING_MAPS.tt133;
  const rootsByKind: ReadonlyArray<readonly [PayrollPaymentKind, readonly string[]]> = [
    ['net_pay', [map.wages]],
    ['insurance', [map.social, map.health, map.unemployment]],
    ['union', [map.union]],
    ['tax', [map.pit]],
  ];
  const byKind = new Map<PayrollPaymentKind, Set<string>>();
  for (const line of lines) {
    for (const [kind, roots] of rootsByKind) {
      if (roots.some((root) => line.account === root || line.account.startsWith(root))) {
        const set = byKind.get(kind) ?? new Set<string>();
        set.add(line.account);
        byKind.set(kind, set);
      }
    }
  }
  if (byKind.size === 0) return null;
  const kinds = [...byKind.keys()];
  const { rows } = await sql<{ kind: string | null }>`
    SELECT DISTINCT coalesce(p.payload #>> '{payroll,kind}', p.request_input ->> 'kind') AS kind
    FROM ludy_kernel.proposal p
    WHERE p.org_id = ${ctx.orgId}
      AND p.legal_entity_id = ${legalEntityId}
      AND p.command = ${PAYROLL_PAYMENT_COMMAND}
      AND p.status = 'pending'
      AND coalesce(p.payload #>> '{payroll,kind}', p.request_input ->> 'kind') = ANY(${kinds}::text[])
    UNION
    SELECT DISTINCT v.payroll_payment_kind AS kind
    FROM ludy_finance.cash_voucher v
    WHERE v.org_id = ${ctx.orgId}
      AND v.legal_entity_id = ${legalEntityId}
      AND v.payroll_run_id IS NOT NULL
      AND v.payroll_payment_kind = ANY(${kinds}::text[])
      AND NOT ${reversedSource('v', VOUCHER_SOURCE)}`.execute(ctx.trx);
  const activeAccounts: string[] = [];
  for (const row of rows) {
    const matched = row.kind ? byKind.get(row.kind as PayrollPaymentKind) : undefined;
    if (matched) activeAccounts.push(...matched);
  }
  return payrollLiabilityCheck(activeAccounts);
}

// Whether a party (or any duplicate in its group) is a known supplier in this org/entity: has a purchase document in the
// voucher's legal entity or a learned vendor account rule (#6644). Only called for cash payments at or above the non-cash
// threshold when no line already touches 331/15x/6xx.
async function isSupplierParty(ctx: QueryContext, partyGroupId: string, legalEntityId: string): Promise<boolean> {
  const { rows } = await sql<{ found: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1
        FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}
          AND d.legal_entity_id = ${legalEntityId}
          AND d.direction = 'purchase'
          AND d.party_id IN (
            SELECT x.id FROM ludy_kernel.party x
            WHERE x.org_id = ${ctx.orgId} AND (x.id = ${partyGroupId} OR x.duplicate_of = ${partyGroupId})
          )
      )
      OR EXISTS (
        SELECT 1
        FROM ludy_finance.vendor_account_rule r
        WHERE r.org_id = ${ctx.orgId}
          AND r.party_id IN (
            SELECT x.id FROM ludy_kernel.party x
            WHERE x.org_id = ${ctx.orgId} AND (x.id = ${partyGroupId} OR x.duplicate_of = ${partyGroupId})
          )
      )
    ) AS found`.execute(ctx.trx);
  return rows[0]?.found === true;
}

// The warnings of a voucher when it is asked for (#2419, #2793, #6644, #6769): a payment far from what the party is usually
// paid, a cash payment that takes the cash account below zero, on a plain voucher a debit to a payroll payable that already has a pending or recorded pay-run payment, and a
// cash payment to a supplier (or on 331/15x/6xx) at or above the dated non-cash threshold. Judged once, when the
// voucher is asked for.
async function voucherChecks(
  ctx: QueryContext,
  type: VoucherType,
  cashAccount: string,
  date: string,
  partyId: string | null,
  partyGroupId: string | null,
  lines: ReadonlyArray<{ account: string }>,
  total: string,
  legalEntityId: string,
  plainVoucher: boolean,
  bankLineId?: string | undefined,
): Promise<Check[]> {
  const checks: Check[] = [];
  if (bankLineId && (type === 'bank_credit' || type === 'bank_debit')) {
    const dupFlag = await duplicateBankVoucherCheck(ctx, { legalEntityId, type, cashAccount, date, amount: total });
    if (dupFlag) checks.push(dupFlag);
  }
  if (type !== 'cash_payment' && type !== 'bank_debit') return checks;
  const { baseCurrency: bookCurrency, localizationPack } = await orgLocale(ctx);
  if (partyId !== null) {
    const flag = amountCheck(total, await paymentHistory(ctx, partyId, legalEntityId), 'payment', bookCurrency);
    if (flag) checks.push(flag);
  }
  // A cash payment that would take the cash account below zero on its date or on any later day (#6769): a warning, never a block.
  if (type === 'cash_payment') {
    // Asked only of a cash book that has had money paid in: an entity that has recorded no receipt on this account has not started keeping its cash book, and every payment would be told the same (the month close
    // still counts the days once such payments are posted).
    const daily = await dailyCashNets(ctx, legalEntityId, { account: cashAccount });
    const short = daily.some((r) => money(r.net).greaterThan(0)) ? firstNegativeAfter(daily, date, total) : null;
    if (short) checks.push(negativeCashCheck({ account: cashAccount, day: short.day, balance: short.balance }));
  }
  if (plainVoucher) {
    const payrollFlag = await payrollPayableVoucherCheck(ctx, type, date, lines, legalEntityId);
    if (payrollFlag) checks.push(payrollFlag);
    if (type === 'cash_payment' && localizationPack === 'vn') {
      const lineMatches = lines.some((l) => isSupplierCashAccount(l.account));
      const atOrAboveThreshold = money(total).greaterThanOrEqualTo(money(nonCashThreshold(date).amount));
      const supplier = !lineMatches && atOrAboveThreshold && partyGroupId !== null ? await isSupplierParty(ctx, partyGroupId, legalEntityId) : false;
      const supplierCashFlag = supplierCashCheck({ type, date, amount: total, isSupplier: supplier, lines }, undefined, localizationPack);
      if (supplierCashFlag) checks.push(supplierCashFlag);
    }
  }
  return checks;
}

// A voucher request checked and built into its proposal: shared by the voucher a person enters (finance.voucher.prepare) and the payment voucher of a pay run
// (finance.payroll_payment.prepare, payroll-payment.ts), which adds checks of its own.
export async function buildVoucherProposal(
  ctx: CommandContext,
  input: z.infer<typeof zCashVoucherRequest>,
  extraChecks: readonly Check[] = [],
  options: { plainVoucher?: boolean } = {},
) {
  if (input.description.includes('[CUSTOMS:')) throw customsKeyReserved();
  const bookCurrency = await orgBookCurrency(ctx);
  for (let i = 0; i < input.lines.length; i += 1) {
    const l = input.lines[i]!;
    assertBookAmount(l.amount, bookCurrency, { lineNo: i + 1, account: l.account });
  }
  if (input.invoiceAllocations) {
    for (const a of input.invoiceAllocations) assertBookAmount(a.amount, bookCurrency);
  }
  if (input.feeSettlement) {
    assertBookAmount(input.feeSettlement.feeAmount, bookCurrency, { account: input.feeSettlement.feeAccount });
    assertBookAmount(input.feeSettlement.invoiceOpenAmount, bookCurrency);
  }
  let partyId = input.partyId ?? null;
  let propagatedPartner: { taxCode: string | null; name: string | null } | null = null;
  let lockedThrough: string | null | undefined;
  let books: Awaited<ReturnType<typeof booksOn>> | undefined;
  // The legal entity whose books the voucher goes to (#1280): a bank line's own, else the one resolved for the caller.
  // It is stored with the proposal, so the approver posts it there.
  let legalEntityId: string;
  // How the party of a voucher made from a bank line was found (#2385).
  let matchedBy: BankMatchedBy | undefined;
  // Masked counterparty account tail shown on the proposal when approving teaches an `account` rule (#6432).
  let counterpartyAccountMask: string | undefined;
  if (input.counterBankLineId && !input.bankLineId) {
    throw new DomainError('VOUCHER_INVALID', 422, 'Dòng sao kê đối ứng chỉ dùng kèm dòng sao kê chính của chứng từ', { problems: ['COUNTER_WITHOUT_PRIMARY'] });
  }
  if (input.bankLineId) {
    // One voucher proposal per line at a time (locked in deterministic order for paired internal transfers):
    // a second request for either line waits here for the first to commit, then sees its proposal.
    await lockBankLines(ctx, [input.bankLineId, input.counterBankLineId]);
    const voucher = { type: input.type, date: input.date, cashAccount: input.cashAccount, total: voucherTotal(input.lines) };
    const line = await checkBankLineVoucher(ctx, input.bankLineId, voucher, { pendingToo: true, legalEntityId: input.legalEntityId });
    if (input.counterBankLineId) {
      await checkCounterBankLineVoucher(ctx, input.counterBankLineId, line, input.lines, { pendingToo: true });
    }
    // The line's entity, checked against the caller's scope like a named one (the line's own policy already hides
    // another entity's lines).
    legalEntityId = await resolveLegalEntity(ctx, line.legalEntityId);
    // Propagate normalized partner MST/name onto unposted plain bank voucher proposals ONLY when partyId is absent,
    // not an internal bank transfer, not an explicit manual request, period is unlocked, and the line is clean (Wave 32-1, #13399).
    if (
      options.plainVoucher === true &&
      !input.counterBankLineId &&
      input.matchedBy?.kind !== 'manual' &&
      partyId === null &&
      (input.type === 'bank_credit' || input.type === 'bank_debit')
    ) {
      lockedThrough = await periodLockedThrough(ctx, legalEntityId);
      if (!(lockedThrough && input.date <= lockedThrough)) {
        const propagated = await resolvePropagatedBankDraftParty(ctx, line, {
          id: input.bankLineId,
          orgId: ctx.orgId,
          legalEntityId,
          posted: false,
          periodLocked: false,
          partyId: null,
          partnerTaxCode: null,
          partnerName: null,
          approvalStatus: 'pending',
          approvedBy: null,
          approvedAt: null,
          lines: input.lines.map((l, idx) => ({
            lineNo: idx + 1,
            account: l.account,
            amount: l.amount,
            memo: l.memo ?? null,
          })),
        });
        if (propagated?.result.propagated && propagated.result.draft.partyId) {
          partyId = propagated.result.draft.partyId;
          propagatedPartner = {
            taxCode: propagated.result.draft.partnerTaxCode,
            name: propagated.result.draft.partnerName,
          };
          books = await booksOn(ctx, legalEntityId, input.date);
          const regime = regimeOf(books);
          const intl = isInternationalRegime(regime);
          const inflow = isInflow(input.type);
          const controlRoot = intl
            ? accountFor(regime, inflow ? 'accounts_receivable' : 'accounts_payable')
            : inflow
              ? '131'
              : '331';
          const isControlLine = (account: string) =>
            intl
              ? account === controlRoot || account.startsWith(`${controlRoot}.`)
              : levelOneAccount(account) === controlRoot;
          const controlAmount = sum(input.lines.filter((l) => isControlLine(l.account)).map((l) => l.amount));
          const settlesControl = controlAmount.greaterThan(0);
          // Only attach matchedBy.invoice when the voucher lines touch the matching AR/AP control account:
          // pure expense vouchers (e.g. 642) never mark the invoice settled, while partial AR/AP splits keep
          // the link so settledMatchedInvoices still blocks duplicate full-amount matches (#13497).
          matchedBy = settlesControl
            ? propagated.matchedBy
            : { kind: 'suggested', reason: propagated.matchedBy.reason };
        }
      }
    }
    matchedBy = matchedBy ?? (await verifiedMatch(ctx, line, partyId, input.matchedBy));
    if (
      partyId !== null &&
      matchedBy.kind === 'manual' &&
      line.counterpartyAccount !== null &&
      !(await accountNumberIsOwn(ctx, line.counterpartyAccount))
    ) {
      counterpartyAccountMask = maskAccountNumber(line.counterpartyAccount);
    }
  } else {
    legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  }
  books = books ?? (await booksOn(ctx, legalEntityId, input.date));
  checkVoucher({ type: input.type, cashAccount: input.cashAccount, partyId, lines: input.lines }, regimeOf(books));
  if (lockedThrough === undefined) lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  if (lockedThrough && input.date <= lockedThrough) {
    throw new DomainError('PERIOD_LOCKED', 409, `Sổ đã khóa đến hết ngày ${dateLabel(lockedThrough)}, nên không ghi được bút toán ngày ${dateLabel(input.date)}`, {
      lockedThrough,
      entryDate: input.date,
    });
  }
  const party = partyId ? await findParty(ctx, partyId, false) : null;
  const partyGroupId = party ? (party.duplicate_of ?? party.id) : null;
  const fxSettlements = await resolveFxSettlements(ctx, {
    type: input.type,
    date: input.date,
    legalEntityId,
    partyGroupId,
    lines: input.lines.map((l) => ({ account: l.account, amount: l.amount, ...(l.fxSettlement ? { fxSettlement: l.fxSettlement } : {}) })),
  });
  const proposalLines = input.lines.map((l, i) => ({
    account: l.account,
    amount: l.amount,
    ...(l.memo?.trim() ? { memo: l.memo.trim() } : {}),
    // Preserve explicit null so a line can opt out of the voucher-level costObject default.
    ...(l.costObject !== undefined ? { costObject: l.costObject } : {}),
    ...(fxSettlements[i] ? { fxSettlement: fxSettlements[i] } : {}),
  }));
  const invoiceAllocations = input.invoiceAllocations?.map((a) => ({ documentId: a.documentId, amount: a.amount }));
  if (invoiceAllocations && invoiceAllocations.length > 0) {
    await validateVoucherInvoiceAllocations(ctx, {
      type: input.type,
      date: input.date,
      legalEntityId,
      partyGroupId,
      lines: proposalLines,
      invoiceAllocations,
    });
  }
  if (input.feeSettlement) {
    await validateVoucherFeeSettlement(ctx, {
      type: input.type,
      date: input.date,
      cashAccount: input.cashAccount,
      legalEntityId,
      partyGroupId,
      bankLineId: input.bankLineId,
      counterBankLineId: input.counterBankLineId,
      lines: proposalLines,
      hasInvoiceAllocations: Boolean(invoiceAllocations && invoiceAllocations.length > 0),
      feeSettlement: input.feeSettlement,
    });
  }
  // Asked for, not posted: the books are not locked here (the pay run's payment is asked for by a command that declares it writes nothing), and every check runs again, under the entity's lock, when it is approved.
  await checkVoucherAccounts(ctx, { cashAccount: input.cashAccount, lines: proposalLines, feeSettlement: input.feeSettlement }, { legalEntityId, date: input.date });
  const total = voucherTotal(input.lines);
  const checks = [...(await voucherChecks(ctx, input.type, input.cashAccount, input.date, partyId, partyGroupId, input.lines, total, legalEntityId, options.plainVoucher === true, input.bankLineId)), ...extraChecks];
  const built: CashVoucherProposal = {
    type: input.type,
    date: input.date,
    cashAccount: input.cashAccount,
    party: party
      ? {
          id: party.id,
          name: propagatedPartner?.name ?? party.name,
          taxCode: propagatedPartner?.taxCode ?? party.tax_code,
        }
      : null,
    personName: input.personName?.trim() || null,
    description: input.description.trim(),
    lines: proposalLines,
    total: voucherTotal(input.lines),
    ...(invoiceAllocations && invoiceAllocations.length > 0 ? { invoiceAllocations } : {}),
    ...(input.feeSettlement ? { feeSettlement: input.feeSettlement } : {}),
    ...(checks.length > 0 ? { checks } : {}),
    ...(input.bankLineId ? { bankLineId: input.bankLineId } : {}),
    ...(input.counterBankLineId ? { counterBankLineId: input.counterBankLineId } : {}),
    ...(input.costObject ? { costObject: input.costObject } : {}),
    ...(matchedBy ? { matchedBy } : {}),
    ...(counterpartyAccountMask ? { counterpartyAccountMask } : {}),
    legalEntityId,
  };
  // The payload is stored as the proposal and parsed again with this schema when it is approved
  // (finance.voucher.record). A payload the schema refuses (a party whose stored name or tax code is longer than a
  // voucher holds, say) could never be approved, and would abort every bulk approval it is part of, so it is refused
  // now, while the user is still on the form.
  const parsed = zCashVoucherProposal.safeParse(built);
  if (!parsed.success) {
    throw new DomainError('VOUCHER_INVALID', 422, 'Không lập được chứng từ từ dữ liệu này; hãy kiểm tra lại đối tượng và các dòng hạch toán', {
      problems: ['PROPOSAL_INVALID'],
      fields: [...new Set(parsed.error.issues.map((i) => i.path.join('.')))],
    });
  }
  const payload = parsed.data;
  return { kind: VOUCHER_KIND, command: VOUCHER_COMMAND, title: voucherTitle(payload, bookCurrency), payload: await stampBooks(ctx, payload) };
}

export const prepareVoucher = defineCommand({
  name: 'finance.voucher.prepare',
  input: zCashVoucherRequest,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: (ctx, input) => buildVoucherProposal(ctx, input, [], { plainVoucher: true }),
});

// SystemActor voucher preparer for Ludy Flows (#13408): runs the full buildVoucherProposal + voucherChecks
// server-side (anomaly detection, duplicate bank checks, books validation) so flow-created voucher proposals
// never bypass Finance checks or single-approval anomaly guards.
export const flowPrepareVoucher = defineCommand({
  name: 'finance.flow.prepare_voucher',
  input: z.strictObject({
    actingUserId: zId,
    request: zCashVoucherRequest,
  }),
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: async (ctx, input) => {
    await assertAutomationActor(ctx, input.actingUserId, ['owner', 'admin'], input.request.legalEntityId ?? null);
    return buildVoucherProposal(ctx, input.request, [], { plainVoucher: true });
  },
});

// Defense-in-depth separation of duties for manual recurring expense draft proposals (#13776).
// Scheduled flow proposals already include template editors directly in proposal.authors (system insert).
// Manual user-context proposals cannot add other users to proposal.authors under proposal_status_guard,
// so recordVoucherPayload enforces matching co-author P10 rules on the immutable template_editor_ids snapshot
// inside the same transaction as kernel.proposal.approve (throwing rolls back the approval cleanly).
async function assertRecurringTemplateEditorSeparation(ctx: CommandContext): Promise<void> {
  if (!ctx.proposalId || ctx.actor.type !== 'user') return;
  // Aggregate across ALL generation rows for (org_id, proposal_id) in one round-trip so a duplicate empty row
  // cannot shadow real template_editor_ids attribution (recurring_expense_generation_proposal_idx is non-unique).
  const { rows: genRows } = await sql<{
    gen_count: number;
    snapshot_editor_ids: string[];
    fallback_editor_ids: string[];
  }>`
    SELECT
      pg_catalog.count(*)::int AS gen_count,
      coalesce(
        (SELECT pg_catalog.array_agg(DISTINCT u)
           FROM ludy_finance.recurring_expense_generation g2
           CROSS JOIN LATERAL pg_catalog.unnest(COALESCE(g2.template_editor_ids, ARRAY[]::uuid[])) AS u
          WHERE g2.org_id = ${ctx.orgId}::uuid
            AND g2.proposal_id = ${ctx.proposalId}::uuid
            AND u IS NOT NULL),
        ARRAY[]::uuid[]
      ) AS snapshot_editor_ids,
      coalesce(
        (SELECT pg_catalog.array_agg(DISTINCT u)
           FROM ludy_finance.recurring_expense_generation g3
           INNER JOIN ludy_finance.recurring_expense_template t
             ON t.org_id = g3.org_id AND t.id = g3.template_id
           CROSS JOIN LATERAL pg_catalog.unnest(
             COALESCE(t.editor_user_ids, ARRAY[]::uuid[])
             || CASE WHEN t.created_by IS NOT NULL THEN ARRAY[t.created_by] ELSE ARRAY[]::uuid[] END
           ) AS u
          WHERE g3.org_id = ${ctx.orgId}::uuid
            AND g3.proposal_id = ${ctx.proposalId}::uuid
            AND pg_catalog.cardinality(g3.template_editor_ids) = 0
            AND u IS NOT NULL),
        ARRAY[]::uuid[]
      ) AS fallback_editor_ids
    FROM ludy_finance.recurring_expense_generation g
    WHERE g.org_id = ${ctx.orgId}::uuid
      AND g.proposal_id = ${ctx.proposalId}::uuid
  `.execute(ctx.trx);
  const agg = genRows[0];
  if (!agg || Number(agg.gen_count) === 0) return;

  const editorIds = new Set<string>();
  for (const id of agg.snapshot_editor_ids ?? []) editorIds.add(id.toLowerCase());
  for (const id of agg.fallback_editor_ids ?? []) editorIds.add(id.toLowerCase());

  const actorId = ctx.actor.userId.toLowerCase();
  if (!editorIds.has(actorId)) return;

  const prop = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['authors', 'eligible_approvers'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', ctx.proposalId)
    .executeTakeFirst();
  if (!prop) return;

  const userAuthors = new Set<string>();
  if (Array.isArray(prop.authors)) {
    for (const entry of prop.authors) {
      if (
        entry &&
        typeof entry === 'object' &&
        (entry as { type?: unknown }).type === 'user' &&
        typeof (entry as { id?: unknown }).id === 'string'
      ) {
        userAuthors.add((entry as { id: string }).id.toLowerCase());
      }
    }
  }
  // When the caller is already listed in proposal.authors (including scheduled flow proposals),
  // ludy_kernel.proposal_approve has already enforced P09/P10 on written authors.
  if (userAuthors.has(actorId)) return;

  const policy = await ctx.trx
    .selectFrom('ludy_kernel.tenant as t')
    .innerJoin('ludy_kernel.approval_preset as ap', 'ap.key', 't.approval_preset')
    .select(['ap.ledger_chief_accountant_only'])
    .where('t.org_id', '=', ctx.orgId)
    .executeTakeFirst();
  // Missing tenant row fails closed to the strictest preset (accountant), matching orgApprovalPolicy().
  const ledgerChiefAccountantOnly = policy ? policy.ledger_chief_accountant_only : true;
  if (ledgerChiefAccountantOnly) {
    throw new DomainError(
      'FOUR_EYES_REQUIRED',
      403,
      'Cần một người khác duyệt (bạn đã tạo hoặc chỉnh sửa mẫu chi phí định kỳ này)',
      { rule: 'P10' },
    );
  }

  const snapshot = prop.eligible_approvers ?? [];
  if (snapshot.length === 0) return;

  const { rows: eligibleRows } = await sql<{ user_id: string }>`
    SELECT m.user_id
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.user_id = ANY (${snapshot}::uuid[])
      AND (
        m.role IN ('owner', 'admin')
        OR (
          m.role <> 'viewer'
          AND EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment a
            JOIN ludy_kernel.role_permission rp ON rp.role_key = a.role_key
            WHERE a.org_id = m.org_id
              AND a.user_id = m.user_id
              AND a.legal_entity_id IS NULL
              AND rp.permission = ${LEDGER_APPROVE_PERMISSION}
          )
        )
      )
  `.execute(ctx.trx);
  const eligible = eligibleRows.map((r) => r.user_id.toLowerCase());
  // Preserve solo-owner / sole-approver SME ergonomics when fewer than two eligible approvers exist.
  if (eligible.length < 2) return;
  // Hold back template editors while another eligible approver exists who is neither a proposal author nor an editor.
  if (eligible.some((id) => !userAuthors.has(id) && !editorIds.has(id))) {
    throw new DomainError(
      'FOUR_EYES_REQUIRED',
      403,
      'Cần một người khác duyệt (bạn đã tạo hoặc chỉnh sửa mẫu chi phí định kỳ này)',
      { rule: 'P10' },
    );
  }
}

// A stored voucher proposal checked again and posted: shared by finance.voucher.record, finance.payroll_payment.record, which names the pay run and what it pays on the voucher (`payroll`), and
// finance.supplier_payment.settle.record, which names the supplier payment it settles (`supplierPaymentId`).
export async function recordVoucherPayload(
  ctx: CommandContext,
  payload: CashVoucherProposal,
  payroll: { runId: string; kind: string } | null = null,
  supplierPaymentId: string | null = null,
) {
  if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
  if (payload.description.includes('[CUSTOMS:')) throw customsKeyReserved();
  if (!payroll && !supplierPaymentId) {
    await assertRecurringTemplateEditorSeparation(ctx);
  }
  const bookCurrency = await orgBookCurrency(ctx);
  for (let i = 0; i < payload.lines.length; i += 1) {
    const l = payload.lines[i]!;
    assertBookAmount(l.amount, bookCurrency, { lineNo: i + 1, account: l.account });
    if (l.fxSettlement) {
      assertBookAmount(l.fxSettlement.bookVnd, bookCurrency, { lineNo: i + 1, account: l.account });
      assertBookAmount(l.fxSettlement.paidVnd, bookCurrency, { lineNo: i + 1, account: l.account });
      assertBookAmount(l.fxSettlement.fxDiffVnd, bookCurrency, { lineNo: i + 1, account: l.fxSettlement.fxDiffAccount ?? undefined });
    }
  }
  if (payload.invoiceAllocations) {
    for (const a of payload.invoiceAllocations) assertBookAmount(a.amount, bookCurrency);
  }
  if (payload.feeSettlement) {
    assertBookAmount(payload.feeSettlement.feeAmount, bookCurrency, { account: payload.feeSettlement.feeAccount });
    assertBookAmount(payload.feeSettlement.invoiceOpenAmount, bookCurrency);
  }
  assertBookAmount(payload.total, bookCurrency);
  const partyId = payload.party?.id ?? null;
  const total = voucherTotal(payload.lines);
  if (!money(total).equals(money(payload.total))) throw new DomainError('VOUCHER_INVALID', 422, 'Tổng số tiền không khớp các dòng của chứng từ', { problems: ['TOTAL_MISMATCH'] });
  // The line it settles is checked again: another voucher may have settled it since the proposal was made. The
  // database checks it once more under the line's lock when the voucher is inserted. The voucher is in the line's
  // legal entity (#1280), else in the one stored with the proposal (resolved again, so the approver must see it).
  let legalEntityId: string;
  // The text of the bank line a person's own choice of party was made from (#2402), kept to teach a rule below.
  let taughtBy: { description: string; counterpartyAccount: string | null } | null = null;
  // Original bank statement description when settling an open bank line (#5427), used to learn no-party account rules.
  let bankLineDescription: string | null = null;
  if (payload.counterBankLineId && !payload.bankLineId) {
    throw new DomainError('VOUCHER_INVALID', 422, 'Dòng sao kê đối ứng chỉ dùng kèm dòng sao kê chính của chứng từ', { problems: ['COUNTER_WITHOUT_PRIMARY'] });
  }
  if (payload.bankLineId) {
    // Under deterministic locks for both lines, like the payout's record (#2516, #6764).
    await lockBankLines(ctx, [payload.bankLineId, payload.counterBankLineId]);
    const line = await checkBankLineVoucher(
      ctx,
      payload.bankLineId,
      { type: payload.type, date: payload.date, cashAccount: payload.cashAccount, total },
      { pendingToo: false, legalEntityId: payload.legalEntityId },
    );
    if (payload.counterBankLineId) {
      await checkCounterBankLineVoucher(ctx, payload.counterBankLineId, line, payload.lines, { pendingToo: false });
    }
    // The line's entity, checked against the caller's scope like a named one (the line's own policy already hides
    // another entity's lines).
    legalEntityId = await resolveLegalEntity(ctx, line.legalEntityId);
    bankLineDescription = line.description;
    if (payload.matchedBy?.kind === 'manual') taughtBy = { description: line.description, counterpartyAccount: line.counterpartyAccount };
  } else {
    legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);
  }
  // Posting: the entity's books are locked before the first read of them (the accounts below, the pay checks after): a switch of regime cannot commit in between.
  await lockBooks(ctx, legalEntityId);
  const books = await booksOn(ctx, legalEntityId, payload.date);
  const regime = regimeOf(books);
  // The stored payload is checked as if new under the locked books regime.
  checkVoucher({ type: payload.type, cashAccount: payload.cashAccount, partyId, lines: payload.lines }, regime);
  const fxDocIds = [...new Set(payload.lines.flatMap((l) => (l.fxSettlement ? [l.fxSettlement.documentId.toLowerCase()] : [])))].sort();
  const allocDocIds = [...new Set((payload.invoiceAllocations ?? []).map((a) => a.documentId.toLowerCase()))].sort();
  const feeDocIds = payload.feeSettlement ? [payload.feeSettlement.documentId.toLowerCase()] : [];
  const lockedDocIds = [...new Set([...fxDocIds, ...allocDocIds, ...feeDocIds])].sort();
  const extraFxAccounts = payload.lines.flatMap((l) => (l.fxSettlement?.fxDiffAccount ? [l.fxSettlement.fxDiffAccount] : []));
  const extraFeeAccounts = payload.feeSettlement ? [payload.feeSettlement.feeAccount] : [];
  await refuseChangedBooks(ctx, payload, legalEntityId, [payload.cashAccount, ...payload.lines.map((l) => l.account), ...extraFxAccounts, ...extraFeeAccounts]);
  await checkVoucherAccounts(ctx, payload, { legalEntityId, date: payload.date });
  const party = partyId ? await findParty(ctx, partyId, true) : null;
  const partyGroupId = party ? (party.duplicate_of ?? party.id) : null;
  const controlPrefix = isInternationalRegime(regime)
    ? accountFor(regime, isInflow(payload.type) ? 'accounts_receivable' : 'accounts_payable')
    : isInflow(payload.type)
      ? '131'
      : '331';
  const touchesPartyLedger = payload.lines.some((l) => l.account.startsWith(controlPrefix));
  if ((lockedDocIds.length > 0 || touchesPartyLedger) && partyGroupId) {
    await lockFxPartyBalance(ctx, legalEntityId, isInflow(payload.type) ? 'sale' : 'purchase', partyGroupId);
  }
  for (const docId of lockedDocIds) await lockFxDocument(ctx, docId);
  if (fxDocIds.length > 0) {
    const recomputed = await resolveFxSettlements(ctx, {
      type: payload.type,
      date: payload.date,
      legalEntityId,
      partyGroupId,
      lines: payload.lines.map((l) => ({
        account: l.account,
        amount: l.amount,
        ...(l.fxSettlement
          ? { fxSettlement: { documentId: l.fxSettlement.documentId, foreignAmount: l.fxSettlement.foreignAmount, exchangeRate: l.fxSettlement.settlementRate } }
          : {}),
      })),
    });
    for (let i = 0; i < payload.lines.length; i += 1) {
      const stored = payload.lines[i]!.fxSettlement;
      const fresh = recomputed[i];
      if (!stored) continue;
      if (
        !fresh ||
        stored.currency !== fresh.currency ||
        !money(stored.bookRate).equals(money(fresh.bookRate)) ||
        !money(stored.bookVnd).equals(money(fresh.bookVnd)) ||
        !money(stored.paidVnd).equals(money(fresh.paidVnd)) ||
        stored.fxDiffAccount !== fresh.fxDiffAccount ||
        !money(stored.fxDiffVnd).equals(money(fresh.fxDiffVnd))
      ) {
        throw new DomainError('FX_SETTLEMENT_STALE', 409, 'Số dư hoặc tỷ giá quy đổi của hóa đơn ngoại tệ đã thay đổi từ khi lập đề xuất; hãy lập lại chứng từ');
      }
    }
  }
  if (payload.invoiceAllocations && payload.invoiceAllocations.length > 0) {
    await validateVoucherInvoiceAllocations(ctx, {
      type: payload.type,
      date: payload.date,
      legalEntityId,
      partyGroupId,
      lines: payload.lines,
      invoiceAllocations: payload.invoiceAllocations,
      excludeProposalId: ctx.proposalId,
    });
  }
  if (payload.feeSettlement) {
    await validateVoucherFeeSettlement(ctx, {
      type: payload.type,
      date: payload.date,
      cashAccount: payload.cashAccount,
      legalEntityId,
      partyGroupId,
      bankLineId: payload.bankLineId,
      counterBankLineId: payload.counterBankLineId,
      lines: payload.lines,
      hasInvoiceAllocations: Boolean(payload.invoiceAllocations && payload.invoiceAllocations.length > 0),
      feeSettlement: payload.feeSettlement,
      excludeProposalId: ctx.proposalId,
    });
  }
  const journal = buildVoucherJournalEntries(payload);
  if (!journalIsBalanced(journal)) throw new DomainError('UNBALANCED', 422, 'Bút toán không cân');

  const storedFxRows = payload.lines.flatMap((line, index) => {
    const fx = line.fxSettlement;
    if (!fx) return [];
    const voucherLineNo = index + 1;
    const settleEntry = journal.find((j) => j.voucherLineNo === voucherLineNo && !j.isFxDiff);
    const diffEntry = journal.find((j) => j.voucherLineNo === voucherLineNo && j.isFxDiff === true);
    if (!settleEntry) throw new DomainError('UNBALANCED', 422, 'Bút toán không cân');
    return [
      {
        voucherLineNo,
        settlementJournalLineNo: settleEntry.lineNo,
        diffJournalLineNo: diffEntry ? diffEntry.lineNo : null,
        documentId: fx.documentId,
        accountCode: line.account,
        invoiceSeries: fx.invoiceSeries,
        invoiceNumber: fx.invoiceNumber,
        currency: fx.currency,
        foreignAmount: fx.foreignAmount,
        bookRate: fx.bookRate,
        settlementRate: fx.settlementRate,
        bookVnd: fx.bookVnd,
        paidVnd: fx.paidVnd,
        fxDiffAccount: fx.fxDiffAccount,
        fxDiffVnd: fx.fxDiffVnd,
      },
    ];
  });

  let disbursementItem:
    | { supplier_payment_id: string; amount: string; legal_entity_id: string; status: string; provider_code: string | null }
    | undefined;
  if (ctx.proposalId && !supplierPaymentId) {
    // Wave 26-1 (#12946) + #13071: look up any linked disbursement_batch_item regardless of status so
    // an item flagged ambiguous / AMOUNT_MISMATCH after proposal creation cannot be approved as an ordinary voucher.
    disbursementItem = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select(['supplier_payment_id', 'amount', 'legal_entity_id', 'status', 'provider_code'])
      .where('org_id', '=', ctx.orgId)
      .where('voucher_proposal_id', '=', ctx.proposalId)
      .executeTakeFirst();
    if (disbursementItem) {
      if (disbursementItem.status !== 'succeeded' || disbursementItem.provider_code === 'AMOUNT_MISMATCH') {
        throw new DomainError(
          'DISBURSEMENT_SETTLEMENT_BLOCKED',
          409,
          'Khoản chi hộ này đang ở trạng thái cần đối chiếu hoặc sai lệch số tiền; không thể duyệt phiếu chi tự động',
          { paymentId: disbursementItem.supplier_payment_id },
        );
      }
      if (!money(total).eq(money(disbursementItem.amount)) || disbursementItem.legal_entity_id !== legalEntityId) {
        throw new DomainError(
          'SUPPLIER_PAYMENT_SETTLE_MISMATCH',
          409,
          'Số tiền hoặc pháp nhân của phiếu chi không khớp với khoản chi hộ đã thanh toán',
          { paymentId: disbursementItem.supplier_payment_id },
        );
      }
    }
  }

  const lineCostObjects = payload.lines.map((l) => (l.costObject !== undefined ? l.costObject : (payload.costObject ?? null)));
  const firstTag = lineCostObjects[0] ?? null;
  const firstCode = firstTag ? firstTag.code.trim().toUpperCase() : null;
  const sharedTag =
    firstTag !== null &&
    firstCode !== null &&
    lineCostObjects.every(
      (t) =>
        t !== null &&
        t.kind === firstTag.kind &&
        t.code.trim().toUpperCase() === firstCode &&
        (t.id ?? null) === (firstTag.id ?? null),
    )
      ? { ...firstTag, code: firstCode }
      : null;

  const voucher = await ctx.trx
    .insertInto('ludy_finance.cash_voucher')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: legalEntityId,
      voucher_type: payload.type,
      voucher_date: payload.date,
      cash_account: payload.cashAccount,
      party_id: party?.id ?? null,
      person_name: payload.personName,
      description: payload.description,
      amount: total,
      proposal_id: ctx.proposalId,
      bank_line_id: payload.bankLineId ?? null,
      counter_bank_line_id: payload.counterBankLineId ?? null,
      ...(sharedTag
        ? {
            cost_object_kind: sharedTag.kind,
            cost_object_code: sharedTag.code.trim().toUpperCase(),
            cost_object_id: sharedTag.id ?? null,
          }
        : {}),
      ...(storedFxRows.length > 0 ? { fx_settlements: sql`${JSON.stringify(storedFxRows)}::jsonb` as unknown as typeof storedFxRows } : {}),
      ...(payroll ? { payroll_run_id: payroll.runId, payroll_payment_kind: payroll.kind } : {}),
      ...(supplierPaymentId ? { supplier_payment_id: supplierPaymentId } : {}),
      created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
    })
    .returning(['id', 'number'])
    .executeTakeFirstOrThrow()
    .catch((error: { code?: string; constraint?: string; message?: string }) => {
      // A voucher of the same line committed between the check above and this insert (the database's check waits for
      // it under the line's lock, then sees it).
      if (error?.code === '23505' && /is already settled by another cash voucher/.test(error.message ?? '')) {
        throw new DomainError('BANK_LINE_MATCHED', 409, 'Dòng sao kê này vừa được ghi chứng từ khác; hãy tải lại trang ngân hàng');
      }
      // A payment of the same run and kind committed between the command's check and this insert (ludy_finance.cash_voucher_payroll_slot waited for it).
      if (payroll && error?.code === '23505' && error?.constraint === 'cash_voucher_payroll_payment_uq') {
        throw new DomainError('HR_PAYMENT_DONE', 409, 'Khoản này của bảng lương đã được chi');
      }
      throw error;
    });
  const code = voucherCode(payload.type, voucher.number);
  // The party as it is now (its name may have changed since the voucher was asked for).
  const described = { description: payload.description, party: party ? { name: party.name } : null };
  const journalEntryId = await postNewEntry(ctx, {
    entryDate: payload.date,
    description: voucherEntryDescription(code, described),
    sourceType: VOUCHER_SOURCE,
    sourceId: voucher.id,
    legalEntityId,
    // A voucher made from a bank statement line has the line's date; any other voucher's date is the user's.
    beforeOpening: payload.bankLineId ? 'fixed' : 'later_date',
    lines: journal.map((j) => {
      const lineTag =
        j.voucherLineNo !== undefined && !j.isFxDiff
          ? (lineCostObjects[j.voucherLineNo - 1] ?? null)
          : null;
      return {
        lineNo: j.lineNo,
        accountCode: j.accountCode,
        debit: j.debit,
        credit: j.credit,
        // Every line but the cash line, auto-generated FX gain/loss lines (515/635), and net-of-fee bank fee lines
        // names the party, so 131 and 331 per party (and an advance per employee on 141) follow the voucher.
        partyId: party && j.accountCode !== payload.cashAccount && !j.isFxDiff && !j.isFeeLine ? party.id : null,
        memo: j.memo,
        ...(lineTag ? { costObject: lineTag } : {}),
      };
    }),
  });
  // The person chose the party themselves for a bank line: the line's words now point at it (#2402).
  const learned = taughtBy !== null && party ? await learnFromVoucher(ctx, { voucherId: voucher.id, partyId: party.id, legalEntityId, ...taughtBy }) : null;
  // A user approved a single-line bank voucher with no party: teach bank_account_rule for that chart account (#5427).
  const onlyLine = payload.lines.length === 1 ? payload.lines[0] : undefined;
  const learnedAccount =
    bankLineDescription !== null && !party && !payroll && !supplierPaymentId && !payload.counterBankLineId && onlyLine
      ? await learnAccountFromVoucher(ctx, {
          voucherId: voucher.id,
          voucherType: payload.type,
          date: payload.date,
          legalEntityId,
          lineDescription: bankLineDescription,
          amount: onlyLine.amount,
          accountCode: onlyLine.account,
        })
      : null;
  const matchedDocumentId =
    payload.invoiceAllocations?.length === 1
      ? payload.invoiceAllocations[0]!.documentId
      : payload.feeSettlement?.documentId;
  const bankLineIds = [payload.bankLineId, payload.counterBankLineId].filter((id): id is string => Boolean(id));
  if (bankLineIds.length > 0) {
    await autoCloseDocumentRequestsForBankLines(ctx.trx, ctx.orgId, bankLineIds, matchedDocumentId);
  }

  if (disbursementItem) {
    // Atomically mark the linked supplier_payment paid; if RLS refuses a non-owner/admin chief accountant
    // or the payment status changed concurrently, roll back the entire voucher transaction cleanly.
    const moved = await ctx.trx
      .updateTable('ludy_finance.supplier_payment')
      .set({ status: 'paid' })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', disbursementItem.supplier_payment_id)
      .where('status', '=', 'approved')
      .returning('id')
      .executeTakeFirst();
    if (!moved) {
      const current = await ctx.trx
        .selectFrom('ludy_finance.supplier_payment')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', disbursementItem.supplier_payment_id)
        .executeTakeFirst();
      if (current?.status === 'approved') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ sở hữu hoặc quản trị viên mới duyệt phiếu chi tất toán khoản chi hộ này',
          { paymentId: disbursementItem.supplier_payment_id },
        );
      }
      throw new DomainError(
        'SUPPLIER_PAYMENT_NOT_APPROVED',
        409,
        'Khoản chi hộ này không còn ở trạng thái đã duyệt',
        { paymentId: disbursementItem.supplier_payment_id },
      );
    }
  }

  ctx.audit({
    voucher_type: payload.type,
    number: voucher.number,
    amount: total,
    lines: payload.lines.length,
    legal_entity_id: legalEntityId,
    ...(learned?.text ? { learned_bank_rule: learned.text } : {}),
    ...(learned?.account ? { learned_bank_account_rule: learned.account } : {}),
    ...(learnedAccount ? { learned_bank_line_account_rule: learnedAccount.id } : {}),
  });
  await ctx.activity('finance.cash_voucher', voucher.id, 'voucher.recorded', `Ghi sổ ${VOUCHER_LABELS[payload.type].toLowerCase()} ${code}`);
  await ctx.emit('finance.voucher.recorded', { voucherId: voucher.id, journalEntryId, type: payload.type, number: voucher.number });
  return { voucherId: voucher.id, journalEntryId, code };
}

export const recordVoucher = defineCommand({
  name: VOUCHER_COMMAND,
  input: z.object({ payload: zCashVoucherProposal, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: VOUCHER_KIND,
  handler: (ctx, { payload }) => recordVoucherPayload(ctx, payload),
});

// The rows of the vouchers screen and of one voucher (#6814): the voucher with its party, the entry that posted it and the reversal of that entry. A voucher has at most one entry and that entry at most one reversal, so each
// voucher is one row. Row security keeps a member to the legal entities they may read, here as in every read of the books.
function voucherSelect(ctx: QueryContext) {
  return ctx.trx
    .selectFrom('ludy_finance.cash_voucher as v')
    .leftJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.party_id'))
    .leftJoin('ludy_finance.journal_entry as j', (join) =>
      join.onRef('j.org_id', '=', 'v.org_id').onRef('j.source_id', '=', 'v.id').on('j.source_type', '=', VOUCHER_SOURCE).on('j.reverses_entry_id', 'is', null).on(latestRevision('j')),
    )
    .leftJoin('ludy_finance.journal_entry as r', (join) => join.onRef('r.org_id', '=', 'j.org_id').onRef('r.reverses_entry_id', '=', 'j.id'))
    .select([
      'v.id',
      'v.legal_entity_id',
      'v.voucher_type',
      'v.number',
      'v.voucher_date',
      'v.cash_account',
      'v.party_id',
      'p.name as party_name',
      'p.tax_code as party_tax_code',
      'v.person_name',
      'v.description',
      'v.amount',
      'v.proposal_id',
      'v.fx_settlements',
      'j.id as entry_id',
      'r.id as reversal_id',
      'r.entry_date as reversal_date',
    ])
    .where('v.org_id', '=', ctx.orgId);
}
type VoucherRow = Awaited<ReturnType<ReturnType<typeof voucherSelect>['execute']>>[number];

// The views of voucher rows, with the series and number of each invoice a foreign-currency settlement names.
async function voucherViews(ctx: QueryContext, rows: readonly VoucherRow[]): Promise<CashVoucherView[]> {
  const missingSeriesDocs = [
    ...new Set(
      rows.flatMap((r) =>
        (r.fx_settlements ?? []).flatMap((fx) => (fx.invoiceNumber === undefined ? [fx.documentId] : [])),
      ),
    ),
  ];
  const docMeta = new Map<string, { series: string; number: string }>();
  if (missingSeriesDocs.length > 0) {
    const docs = await ctx.trx
      .selectFrom('ludy_finance.purchase_document')
      .select(['id', 'invoice_series', 'invoice_number'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', missingSeriesDocs)
      .execute();
    for (const d of docs) docMeta.set(d.id, { series: d.invoice_series, number: d.invoice_number });
  }
  return rows.map((r) => {
    const fxSettlements: VoucherFxSettlement[] = (r.fx_settlements ?? []).map((fx) => {
      const meta = docMeta.get(fx.documentId);
      return {
        documentId: fx.documentId,
        invoiceSeries: fx.invoiceSeries ?? meta?.series ?? '',
        invoiceNumber: fx.invoiceNumber ?? meta?.number ?? '',
        currency: fx.currency,
        foreignAmount: canonical(money(fx.foreignAmount)),
        bookRate: canonical(money(fx.bookRate)),
        settlementRate: canonical(money(fx.settlementRate)),
        bookVnd: canonical(money(fx.bookVnd)),
        paidVnd: canonical(money(fx.paidVnd)),
        fxDiffAccount: fx.fxDiffAccount,
        fxDiffVnd: canonical(money(fx.fxDiffVnd)),
      };
    });
    return {
      id: r.id,
      type: r.voucher_type,
      number: r.number,
      code: voucherCode(r.voucher_type, r.number),
      date: r.voucher_date,
      cashAccount: r.cash_account,
      party: r.party_id && r.party_name !== null ? { id: r.party_id, name: r.party_name, taxCode: r.party_tax_code } : null,
      personName: r.person_name,
      description: r.description,
      amount: r.amount,
      journalEntryId: r.entry_id,
      reversal: r.reversal_id && r.reversal_date ? { id: r.reversal_id, entryDate: r.reversal_date } : null,
      proposalId: r.proposal_id,
      ...(fxSettlements.length > 0 ? { fxSettlements } : {}),
    };
  });
}

// The posted vouchers of a date range, newest first (by date, then by id: ids are time-ordered, so the newest voucher of
// a day comes first), with the entry that posted each and its reversal, if any. One page holds at most
// VOUCHER_PAGE_SIZE vouchers; before names the last voucher of the previous page, and more says whether older ones
// follow. A voucher has at most one entry and that entry at most one reversal, so each voucher is one row.
export const vouchersList = defineQuery({
  name: 'finance.vouchers.list',
  input: z.object({
    from: zLocalDate.optional(),
    to: zLocalDate.optional(),
    type: zVoucherType.optional(),
    partyId: zId.optional(),
    before: zVoucherCursor.optional(),
    legalEntityId: zId.optional(),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<CashVoucherPage> => {
    // The vouchers of one legal entity (#1280).
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    let query = voucherSelect(ctx)
      .where('v.legal_entity_id', '=', legalEntityId)
      .orderBy('v.voucher_date', 'desc')
      .orderBy('v.id', 'desc')
      // One more than a page, to tell whether another page follows.
      .limit(VOUCHER_PAGE_SIZE + 1);
    if (input.from) query = query.where('v.voucher_date', '>=', input.from);
    if (input.to) query = query.where('v.voucher_date', '<=', input.to);
    if (input.type) query = query.where('v.voucher_type', '=', input.type);
    if (input.partyId) query = query.where('v.party_id', '=', input.partyId);
    if (input.before) query = query.where(sql<boolean>`(v.voucher_date, v.id) < (${input.before.date}::date, ${input.before.id}::uuid)`);
    const rows = await query.execute();
    const page = rows.slice(0, VOUCHER_PAGE_SIZE);
    return { items: await voucherViews(ctx, page), more: rows.length > VOUCHER_PAGE_SIZE };
  },
});

// One posted voucher by its id, for its print view (#6814): the same row as the vouchers screen shows, with its reversal when its entry was reversed, and its legal entity. `null` when there is no such voucher or the caller may not read its legal entity
// (row security hides the row), the same answer for both so it tells nothing about a voucher the caller cannot see. The entry's lines come from finance.journal.get with the voucher's journalEntryId.
export const voucherGet = defineQuery({
  name: 'finance.voucher.get',
  input: z.object({ id: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<CashVoucherPrintView | null> => {
    const row = await voucherSelect(ctx).where('v.id', '=', input.id).executeTakeFirst();
    if (!row) return null;
    const [view] = await voucherViews(ctx, [row]);
    return view ? { ...view, legalEntityId: row.legal_entity_id } : null;
  },
});

// The cash or bank vouchers of one type for the MISA SME export (GET /api/export/misa/receipts.xlsx, payments.xlsx,
// bank-receipts.xlsx and bank-payments.xlsx, #657), oldest first, with their lines as posted: every line of the
// voucher's entry but the cash or bank line. A voucher whose entry was reversed is left out: it is no longer in Ludy's
// books. At most `limit` vouchers.
export const cashVouchers = defineQuery({
  name: 'finance.vouchers.cash',
  input: z.object({
    from: zLocalDate.optional(),
    to: zLocalDate.optional(),
    type: zVoucherType,
    limit: z.number().int().positive().max(JOURNAL_EXPORT_LIMIT).optional(),
    legalEntityId: zId.optional(),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<CashVoucher[]> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    let query = ctx.trx
      .selectFrom('ludy_finance.cash_voucher as v')
      .innerJoin('ludy_finance.journal_entry as j', (join) =>
        join.onRef('j.org_id', '=', 'v.org_id').onRef('j.source_id', '=', 'v.id').on('j.source_type', '=', VOUCHER_SOURCE).on('j.reverses_entry_id', 'is', null).on(latestRevision('j')),
      )
      .leftJoin('ludy_finance.journal_entry as r', (join) => join.onRef('r.org_id', '=', 'j.org_id').onRef('r.reverses_entry_id', '=', 'j.id'))
      .leftJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.party_id'))
      .select([
        'v.id as source_id',
        'v.voucher_type',
        'v.number',
        'v.number_period',
        'v.voucher_date',
        'v.cash_account',
        'v.person_name',
        'v.description',
        'v.fx_settlements',
        'j.id as entry_id',
        'p.id as party_id',
        'p.name as party_name',
        'p.tax_code as party_tax_code',
        'p.address as party_address',
      ])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.legal_entity_id', '=', legalEntityId)
      .where('v.voucher_type', '=', input.type)
      .where('r.id', 'is', null)
      .orderBy('v.voucher_date')
      // Two series of one type may share a number once a series resets (yearly by default, #1401): the period first.
      .orderBy('v.number_period')
      .orderBy('v.number')
      .limit(input.limit ?? 1000);
    if (input.from) query = query.where('v.voucher_date', '>=', input.from);
    if (input.to) query = query.where('v.voucher_date', '<=', input.to);
    const vouchers = await query.execute();
    if (vouchers.length === 0) return [];
    const lines = await ctx.trx
      .selectFrom('ludy_finance.journal_line')
      .select(['entry_id', 'line_no', 'account_code', 'debit', 'credit', 'memo'])
      .where('org_id', '=', ctx.orgId)
      .where(
        'entry_id',
        'in',
        vouchers.map((v) => v.entry_id),
      )
      .orderBy('entry_id')
      .orderBy('line_no')
      .execute();
    const byEntry = new Map<string, CashVoucher['lines']>();
    const voucherByEntry = new Map(vouchers.map((v) => [v.entry_id, v]));
    const inflow = isInflow(input.type);
    for (const l of lines) {
      const voucher = voucherByEntry.get(l.entry_id);
      if (!voucher || l.account_code === voucher.cash_account) continue;
      const list = byEntry.get(l.entry_id) ?? [];
      const fxList = voucher.fx_settlements ?? [];
      const fxSettle = fxList.find((fx) => fx.settlementJournalLineNo === l.line_no);
      const fxDiff = fxList.find((fx) => fx.diffJournalLineNo === l.line_no);
      if (fxSettle && fxSettle.fxDiffAccount !== null && ((inflow && !isFxGainAccount(fxSettle.fxDiffAccount)) || (!inflow && isFxGainAccount(fxSettle.fxDiffAccount)))) {
        // Pair the cash/bank account strictly for actual paid/received cash so bank turnover is never inflated.
        list.push({ lineNo: l.line_no, account: l.account_code, amount: canonical(money(fxSettle.paidVnd)), memo: l.memo });
      } else if (fxDiff && !inflow && fxDiff.fxDiffAccount !== null && isFxGainAccount(fxDiff.fxDiffAccount)) {
        // Offset payment FX gain directly between AP (331/2000) and FX gain (515/7050) with zero cash-account movement.
        list.push({ lineNo: l.line_no, account: l.account_code, amount: canonical(money(fxDiff.fxDiffVnd)), memo: l.memo, debitAccount: fxDiff.accountCode, creditAccount: fxDiff.fxDiffAccount });
      } else if (fxDiff && inflow && fxDiff.fxDiffAccount !== null && !isFxGainAccount(fxDiff.fxDiffAccount)) {
        // Offset receipt FX loss directly between FX loss (635/7150) and AR (131/1100) with zero cash-account movement.
        list.push({ lineNo: l.line_no, account: l.account_code, amount: canonical(money(fxDiff.fxDiffVnd)), memo: l.memo, debitAccount: fxDiff.fxDiffAccount, creditAccount: fxDiff.accountCode });
      } else {
        const isDebit = money(l.debit).greaterThan(0);
        const side = isDebit ? 'debit' : 'credit';
        const normalSide = inflow ? 'credit' : 'debit';
        list.push({
          lineNo: l.line_no,
          account: l.account_code,
          amount: isDebit ? l.debit : l.credit,
          memo: l.memo,
          ...(side !== normalSide ? { side } : {}),
        });
      }
      byEntry.set(l.entry_id, list);
    }
    return vouchers.map((v) => ({
      sourceId: v.source_id,
      type: input.type,
      code: voucherCode(v.voucher_type, v.number),
      numberPeriod: v.number_period,
      date: v.voucher_date,
      cashAccount: v.cash_account,
      party: v.party_name !== null ? { id: v.party_id, name: v.party_name, taxCode: v.party_tax_code, address: v.party_address } : null,
      personName: v.person_name,
      description: v.description,
      lines: byEntry.get(v.entry_id) ?? [],
    }));
  },
});

