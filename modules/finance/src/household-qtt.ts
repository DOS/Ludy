// SPDX-License-Identifier: AGPL-3.0-only
// The annual PIT finalization worksheet 02/CNKD-TNCN-QTT of a household that pays by the income method (#5285, plan docs/plan/stock-and-marketplaces.md section 8.5), a view over the ledger and the stored
// marketplace settlements. A WORKSHEET: Ludy never files and never calls the tax authority; the person files, by 31 March of the next year (Decree 68/2026/NĐ-CP Art. 8(3)(c)).
// - finance.household.qtt (every role that reads the ledger): one calendar year of one household entity. Part A of the form in the layout of Circular 89/2026/TT-BTC Phụ lục I, lines [09] to [20], with
//   the form's own codes and labels; the arithmetic is `domain/household-qtt.ts`. Revenue [09] is the ledger's own movement of account 511 over the year (the same source as S1a and 01/CNKD, so they cannot
//   disagree); [09b] is the revenue of the stored platform settlements whose period ends in the year, reversed ones and reversals left out (as the 01/CNKD worksheet reads the withheld tax); the deductible
//   costs [10a] to [10e] are the expense lines of S2c (TT133 classes 6 and 8) by the group of `household_expense_group_map`, summed in SQL per account (no row cap); the rate [12] is the row of
//   `household_income_rate` for the year's revenue; the tax withheld by platforms [14], the tax prepaid in the year [15] and the revenue of platforms with no payment function [09c] are ENTERED by the
//   household per ask, nothing stored, because the settlement record has one tax column for VAT and PIT together and Ludy keeps no record of what the household paid the tax office.
// - Refused, as the quarterly worksheet is: an entity that is not a household or has no profile in the year, a household that files no return (group 1), a household on the revenue-percentage method
//   (it files 01/CNKD each quarter and has no annual form), and a profile that changes inside the year (the year cannot be asked for in parts).
// - Held, never guessed (`holds`): revenue at or under the tax-free threshold (no PIT, no return), a loss (no clause says how a loss is treated), an expense account no group covers, a platform revenue
//   larger than the ledger's revenue, a year closed to account 911, a revenue no rate row covers. `forExport` refuses while anything is held.
// - The 30% PIT cut (NQ 43/2026/QH16, Decree 398/2026/NĐ-CP) has no line on this form: [13] to [20] are BEFORE it and `reduction` shows the tax and the balance on both sides.
// - `commentary` is true while a row behind the figures (the form, the rate, the threshold, an expense group, the cut) is not confirmed by the accountant; the screen and the Excel file then label every
//   figure HOUSEHOLD_PROVISIONAL_LABEL.
// Amounts are decimal strings through decimal.js, never JS numbers.
import { sql } from 'kysely';
import {
  HOUSEHOLD_EXPENSE_GROUPS,
  HOUSEHOLD_QTT_FORM,
  vietnamToday,
  voucherCode,
  zHouseholdQtt,
  zHouseholdQttExpenseOverrideResult,
  zHouseholdQttExpenseOverrideSet,
  zHouseholdQttGet,
  type HouseholdQtt,
  type HouseholdQttExpenseDecision,
  type HouseholdQttExpenseOverrideResult,
  type HouseholdQttExpenseOverrideSet,
  type VoucherType,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { money, toMoney } from '@ludy/l10n-vn';
import { groupRowFor } from './domain/household-expense.ts';
import { applyQttExpenseRules, overrideKey, statusFromDecision, type QttExpenseCandidate, type QttExpenseOverrideRecord } from './domain/household-qtt-expense-rules.ts';
import { pickInForce } from './domain/household-rules.ts';
import { bandFor, computeQtt, reductionMemo, type QttHold } from './domain/household-qtt.ts';
import { THRESHOLD_CODE } from './household-annual.ts';
import { householdProfileView } from './household.ts';
import { reductionInForce } from './household-vat-cut.ts';
import { salesTotalsOf } from './household-year-sales.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
type Group = (typeof HOUSEHOLD_EXPENSE_GROUPS)[number];

const SYSTEM_DOCUMENT_SOURCES = new Set([
  'finance.depreciation',
  'finance.stock_closing',
  'finance.payroll_run',
  'finance.bank_match',
  'finance.channel_settlement',
]);

interface ExpenseLineRow {
  entry_id: string;
  line_no: number;
  entry_date: string;
  account_code: string;
  description: string;
  memo: string | null;
  amount: string;
  source_type: string;
  invoice_series: string | null;
  invoice_number: string | null;
  doc_file_id: string | null;
  cash_voucher_no: number | null;
  cash_voucher_type: VoucherType | null;
  cash_voucher_account: string | null;
  journal_voucher_no: number | null;
  has_cash_credit: boolean;
  has_pit_counterparty: boolean;
  has_insurance_counterparty: boolean;
  has_wages_counterparty: boolean;
}

const notRequired = () => new DomainError('HOUSEHOLD_RETURN_NOT_REQUIRED', 422, 'Hộ kinh doanh này không phải quyết toán thuế thu nhập cá nhân năm (tờ khai 02/CNKD-TNCN-QTT) trong năm đã chọn');
const expenseNotFound = () => new DomainError('HOUSEHOLD_QTT_EXPENSE_NOT_FOUND', 404, 'Không tìm thấy dòng chi phí này trong năm quyết toán đã chọn');
const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xác nhận hoặc ghi đè chi phí được trừ trên bảng quyết toán');

// What a held figure says when the file is asked for: the household can finish some of them, the accountant the rest.
const HELD_MESSAGES: Readonly<Record<QttHold, string>> = {
  below_threshold: 'Doanh thu năm không vượt ngưỡng chịu thuế nên hộ không phải nộp thuế thu nhập cá nhân và không có tờ khai quyết toán',
  loss: 'Thu nhập tính thuế của năm không dương; chưa có quy định nào nói cách xử lý khoản lỗ nên nhờ kế toán lập tờ khai',
  unmapped_costs: 'Còn chi phí chưa thuộc nhóm chi phí nào nên chưa tính được thu nhập tính thuế; hãy xếp nhóm cho các tài khoản chi phí',
  platform_split: 'Doanh thu trên nền tảng lớn hơn doanh thu trên sổ cái; nhờ kế toán kiểm tra việc ghi sổ các kỳ đối soát',
  rate_missing: 'Chưa có thuế suất cho mức doanh thu này',
  closing_entries: 'Năm đã kết chuyển về tài khoản 911 nên doanh thu và chi phí trên sổ đã triệt tiêu; nhờ kế toán lập tờ khai',
};

export const householdQtt = defineQuery({
  name: 'finance.household.qtt',
  input: zHouseholdQttGet,
  access: ALL,
  handler: async (ctx, input): Promise<HouseholdQtt> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const yearStart = `${input.year}-01-01`;
    const to = `${input.year}-12-31`;
    // The return starts the day the household's first profile took effect: days before it are outside it.
    const opened = await ctx.trx
      .selectFrom('ludy_finance.household_profile')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .orderBy('effective_from', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (!opened || opened.effective_from > to) throw notRequired();
    const from = yearStart > opened.effective_from ? yearStart : opened.effective_from;
    // One profile for the whole year: the method is fixed for two years once chosen, and a change inside the year cannot be asked for in parts.
    const changed = await ctx.trx
      .selectFrom('ludy_finance.household_profile')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('effective_from', '>', from)
      .where('effective_from', '<=', to)
      .executeTakeFirst();
    if (changed) throw new DomainError('HOUSEHOLD_RETURN_PROFILE_CHANGED', 422, 'Hồ sơ hộ kinh doanh đổi trong năm này nên chưa lập được bảng quyết toán năm; nhờ kế toán lập', { effectiveFrom: changed.effective_from });
    const profile = (await householdProfileView(ctx, entity, from)).profile;
    if (!profile || profile.pitMethod === null) throw notRequired();
    if (profile.pitMethod !== 'income') {
      throw new DomainError('HOUSEHOLD_RETURN_METHOD', 422, 'Hộ nộp thuế thu nhập cá nhân theo tỷ lệ trên doanh thu khai tờ khai 01/CNKD theo quý và không có tờ khai quyết toán năm 02/CNKD-TNCN-QTT');
    }

    const formRows = await ctx.trx
      .selectFrom('ludy_finance.household_return_form_version')
      .select(['form', 'version', 'effective_from', 'name', 'pit_methods', 'status'])
      .where('form', '=', HOUSEHOLD_QTT_FORM)
      .where('effective_from', '<=', to)
      .execute();
    const form = pickInForce(formRows, (r) => r.form, to)[0];
    if (!form || !form.pit_methods.includes('income')) throw notRequired();

    // What the household enters (per ask, nothing stored): never negative.
    const entered = {
      withheld: toMoney(money(input.withheld ?? '0')),
      prepaid: toMoney(money(input.prepaid ?? '0')),
      noPaymentRevenue: toMoney(money(input.noPaymentRevenue ?? '0')),
    };
    // Whole dong too: the form's amounts are whole dong, and a fraction would run on into [17] to [20] (the contract refuses one first; this keeps the rule where the money is worked out).
    for (const raw of [input.withheld, input.prepaid, input.noPaymentRevenue]) {
      if (raw !== undefined && !money(raw).isInteger()) throw new DomainError('HOUSEHOLD_QTT_INPUT', 422, 'Số tiền nhập vào phải là số đồng nguyên');
    }
    for (const value of Object.values(entered)) {
      if (money(value).lt(0)) throw new DomainError('HOUSEHOLD_QTT_INPUT', 422, 'Số tiền nhập vào không được âm');
    }

    const thresholdRows = await ctx.trx
      .selectFrom('ludy_finance.household_threshold')
      .select(['code', 'effective_from', 'amount', 'status'])
      .where('code', '=', THRESHOLD_CODE)
      .where('effective_from', '<=', to)
      .execute();
    const thresholdRow = pickInForce(thresholdRows, (r) => r.code, to)[0];
    const threshold = thresholdRow ? toMoney(money(thresholdRow.amount)) : '0';

    // [09]: the movement of 511 over the days of the return, as one scalar from one statement.
    const revenue = (await salesTotalsOf(ctx, entity, { yearStart: from, from, to })).quarter;

    // [09b]: the revenue of the settlements of the year that stand (not reversed, not a reversal): sales less the seller's discounts and the refunds.
    const platformRow = await ctx.trx
      .selectFrom('ludy_finance.channel_settlement as s')
      .innerJoin('ludy_finance.channel_settlement_line as l', (join) => join.onRef('l.org_id', '=', 's.org_id').onRef('l.settlement_id', '=', 's.id'))
      .select(sql<string>`COALESCE(SUM(l.sales - l.seller_discount - l.refund), 0)::text`.as('revenue'))
      .where('s.org_id', '=', ctx.orgId)
      .where('s.legal_entity_id', '=', entity)
      .where('s.period_end', '>=', from)
      .where('s.period_end', '<=', to)
      .where('s.reversal_of', 'is', null)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.channel_settlement r WHERE r.org_id = s.org_id AND r.reversal_of = s.id)`)
      .executeTakeFirst();
    const platformTotal = money(platformRow?.revenue ?? '0');
    const platformRevenue = toMoney(platformTotal.gt(0) ? platformTotal : money(0));

    // A year closed to the closing account 911 nets revenue and costs to nothing, so no figure of the year can be read from it.
    const closing = await ctx.trx
      .selectFrom('ludy_finance.journal_entry as j')
      .innerJoin('ludy_finance.journal_line as l', (join) => join.onRef('l.org_id', '=', 'j.org_id').onRef('l.entry_id', '=', 'j.id'))
      .select('j.id')
      .where('j.org_id', '=', ctx.orgId)
      .where('j.legal_entity_id', '=', entity)
      .where('j.entry_date', '>=', from)
      .where('j.entry_date', '<=', to)
      .where('l.account_code', 'like', '911%')
      .limit(1)
      .executeTakeFirst();

    // [10a] to [10e]: the net debit of each expense account (classes 6 and 8) over the days of the return, in one grouped statement, then by the group of the map row in force on the last day.
    const costRows = await ctx.trx
      .selectFrom('ludy_finance.journal_entry as j')
      .innerJoin('ludy_finance.journal_line as l', (join) => join.onRef('l.org_id', '=', 'j.org_id').onRef('l.entry_id', '=', 'j.id'))
      .select('l.account_code')
      .select(sql<string>`SUM(l.debit - l.credit)::text`.as('net'))
      .where('j.org_id', '=', ctx.orgId)
      .where('j.legal_entity_id', '=', entity)
      .where('j.entry_date', '>=', from)
      .where('j.entry_date', '<=', to)
      .where(sql<boolean>`l.account_code ~ '^[68]'`)
      .groupBy('l.account_code')
      .execute();
    const mapRows = await ctx.trx
      .selectFrom('ludy_finance.household_expense_group_map')
      .select(['expense_group', 'account_prefix', 'effective_from', 'source', 'status'])
      .where('effective_from', '<=', to)
      .execute();
    const used = new Map<string, (typeof mapRows)[number]>();
    const costs = Object.fromEntries(HOUSEHOLD_EXPENSE_GROUPS.map((g) => [g, money(0)])) as Record<Group, ReturnType<typeof money>>;
    let unmappedGross = money(0);
    for (const r of costRows) {
      const net = money(r.net);
      const row = groupRowFor(r.account_code, mapRows, to);
      if (!row) {
        unmappedGross = unmappedGross.plus(net.abs());
        continue;
      }
      used.set(row.account_prefix, row);
      const group = row.expense_group as Group;
      costs[group] = costs[group].plus(net);
    }

    // Decree 68/2026/ND-CP Art. 6.1-6.2: evaluate positive non-reversed class 6/8 expense lines and apply per-line human overrides.
    const { rows: expenseLineRows } = await sql<ExpenseLineRow>`
      SELECT
        j.id::text AS entry_id,
        l.line_no,
        j.entry_date::text AS entry_date,
        l.account_code,
        j.description,
        l.memo,
        (l.debit - l.credit)::text AS amount,
        j.source_type,
        d.invoice_series,
        d.invoice_number,
        d.source_file_id::text AS doc_file_id,
        cv.number AS cash_voucher_no,
        cv.voucher_type AS cash_voucher_type,
        cv.cash_account AS cash_voucher_account,
        jv.number AS journal_voucher_no,
        EXISTS (
          SELECT 1 FROM ludy_finance.journal_line s
          WHERE s.org_id = j.org_id AND s.entry_id = j.id AND s.account_code LIKE '111%' AND s.credit > 0
        ) AS has_cash_credit,
        EXISTS (
          SELECT 1 FROM ludy_finance.journal_line s
          WHERE s.org_id = j.org_id AND s.entry_id = j.id AND s.account_code LIKE '3335%'
        ) AS has_pit_counterparty,
        EXISTS (
          SELECT 1 FROM ludy_finance.journal_line s
          WHERE s.org_id = j.org_id AND s.entry_id = j.id
            AND (s.account_code LIKE '3382%' OR s.account_code LIKE '3383%' OR s.account_code LIKE '3384%' OR s.account_code LIKE '3386%')
        ) AS has_insurance_counterparty,
        EXISTS (
          SELECT 1 FROM ludy_finance.journal_line s
          WHERE s.org_id = j.org_id AND s.entry_id = j.id AND s.account_code LIKE '334%'
        ) AS has_wages_counterparty
      FROM ludy_finance.journal_entry j
      INNER JOIN ludy_finance.journal_line l
        ON l.org_id = j.org_id AND l.entry_id = j.id
      LEFT JOIN ludy_finance.purchase_document d
        ON j.source_type = 'finance.purchase_document' AND d.org_id = j.org_id AND d.id = j.source_id
      LEFT JOIN ludy_finance.cash_voucher cv
        ON j.source_type = 'finance.cash_voucher' AND cv.org_id = j.org_id AND cv.id = j.source_id
      LEFT JOIN ludy_finance.journal_voucher jv
        ON j.source_type = 'finance.journal_voucher' AND jv.org_id = j.org_id AND jv.id = j.source_id
      WHERE j.org_id = ${ctx.orgId}
        AND j.legal_entity_id = ${entity}
        AND j.entry_date >= ${from}
        AND j.entry_date <= ${to}
        AND j.reverses_entry_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id
        )
        AND l.account_code ~ '^[68]'
        AND l.debit > l.credit
      ORDER BY j.entry_date ASC, j.created_at ASC, j.id ASC, l.line_no ASC
    `.execute(ctx.trx);

    const overrideRows = await ctx.trx
      .selectFrom('ludy_finance.household_qtt_expense_override')
      .select(['entry_id', 'line_no', 'decision', 'note', 'decided_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('tax_year', '=', input.year)
      .execute();

    const overrides = new Map<string, QttExpenseOverrideRecord>();
    for (const o of overrideRows) {
      overrides.set(overrideKey(o.entry_id, o.line_no), {
        decision: o.decision as HouseholdQttExpenseDecision,
        note: o.note,
        decidedAt: o.decided_at instanceof Date ? o.decided_at.toISOString() : String(o.decided_at),
      });
    }

    const candidates: QttExpenseCandidate[] = expenseLineRows.map((row) => {
      const groupRow = groupRowFor(row.account_code, mapRows, to);
      const invoiceRef = row.invoice_number && row.invoice_number.trim() !== '' ? `${row.invoice_series ? `${row.invoice_series}-` : ''}${row.invoice_number.trim()}` : null;
      const voucherRef =
        row.cash_voucher_no !== null && row.cash_voucher_type !== null
          ? voucherCode(row.cash_voucher_type, row.cash_voucher_no)
          : row.journal_voucher_no !== null
            ? `PKT-${row.journal_voucher_no}`
            : null;
      const hasDocument = invoiceRef !== null || row.doc_file_id !== null || row.cash_voucher_no !== null || row.journal_voucher_no !== null || SYSTEM_DOCUMENT_SOURCES.has(row.source_type);
      const paidInCash = row.has_cash_credit || (row.cash_voucher_no !== null && row.cash_voucher_type === 'cash_payment' && (row.cash_voucher_account ?? '').startsWith('111'));
      return {
        entryId: row.entry_id,
        lineNo: row.line_no,
        date: row.entry_date,
        accountCode: row.account_code,
        group: groupRow ? (groupRow.expense_group as Group) : null,
        reference: invoiceRef ?? voucherRef,
        description: row.description,
        memo: row.memo,
        amount: row.amount,
        hasDocument,
        paidInCash,
        hasPitCounterparty: row.has_pit_counterparty,
        hasCompulsoryInsuranceCounterparty: row.has_insurance_counterparty,
        hasWagesCounterparty: row.has_wages_counterparty,
      };
    });

    const expenseEval = applyQttExpenseRules(candidates, overrides, { representativeName: profile.representativeName });
    for (const group of HOUSEHOLD_EXPENSE_GROUPS) {
      costs[group] = costs[group].minus(money(expenseEval.excludedByGroup[group]));
    }
    if (money(expenseEval.excludedUnmapped).gt(0)) {
      const remainingUnmapped = unmappedGross.minus(money(expenseEval.excludedUnmapped));
      unmappedGross = remainingUnmapped.gt(0) ? remainingUnmapped : money(0);
    }

    // [12]: the band of the year's revenue among the rows in force on the last day.
    const rateRows = await ctx.trx
      .selectFrom('ludy_finance.household_income_rate')
      .select(['revenue_over', 'effective_from', 'percent', 'status'])
      .where('effective_from', '<=', to)
      .execute();
    const bands = pickInForce(rateRows, (r) => r.revenue_over, to).map((r) => ({
      revenueOver: toMoney(money(r.revenue_over)),
      percent: toMoney(money(r.percent)),
      effectiveFrom: r.effective_from,
      status: r.status,
    }));
    const band = bandFor(revenue, bands);

    const result = computeQtt({
      revenue,
      platformRevenue,
      noPaymentRevenue: entered.noPaymentRevenue,
      costs: Object.fromEntries(HOUSEHOLD_EXPENSE_GROUPS.map((g) => [g, toMoney(costs[g])])) as Record<Group, string>,
      unmappedGross: toMoney(unmappedGross),
      threshold,
      band,
      withheld: entered.withheld,
      prepaid: entered.prepaid,
      closed: closing !== undefined,
    });
    if (input.forExport && result.holds.length > 0) throw new DomainError('HOUSEHOLD_RETURN_HELD', 422, HELD_MESSAGES[result.holds[0]!]);

    // The 30% cut on both sides, only when the tax of the year was worked out and a cut is in force on the last day.
    const cutRow = await reductionInForce(ctx, 'pit', to);
    const reduction =
      result.tax !== null && cutRow && money(cutRow.percent).gt(0)
        ? (() => {
            const memo = reductionMemo({ tax: result.tax, revenue, percent: cutRow.percent, ceiling: cutRow.ceiling, withheld: entered.withheld, prepaid: entered.prepaid });
            return { percent: cutRow.percent, ceiling: cutRow.ceiling, applies: memo.applies, cut: memo.cut, before: memo.before, after: memo.after, effectiveFrom: cutRow.effectiveFrom, status: cutRow.status };
          })()
        : null;

    const platformEntered = money(platformRevenue).plus(money(entered.noPaymentRevenue)).gt(0);
    const notes: HouseholdQtt['notes'] = [];
    if (input.withheld === undefined && platformEntered) notes.push('withheld_not_entered');
    if (input.prepaid === undefined) notes.push('prepaid_not_entered');
    notes.push('costs_not_checked');
    const ended = vietnamToday() > to;
    if (!ended) notes.push('year_not_ended');
    if (reduction?.applies) notes.push('reduction_not_in_form');

    // What the figures rest on and the accountant has not confirmed.
    const unconfirmed: HouseholdQtt['unconfirmed'] = [];
    if (form.status !== 'confirmed') unconfirmed.push({ kind: 'form', key: `${HOUSEHOLD_QTT_FORM} ${form.version}`, effectiveFrom: form.effective_from });
    if (thresholdRow && thresholdRow.status !== 'confirmed') unconfirmed.push({ kind: 'threshold', key: THRESHOLD_CODE, effectiveFrom: thresholdRow.effective_from });
    if (band && band.status !== 'confirmed') unconfirmed.push({ kind: 'rate', key: `${band.percent}%`, effectiveFrom: band.effectiveFrom });
    for (const prefix of [...used.keys()].sort()) {
      const row = used.get(prefix)!;
      if (row.status !== 'confirmed') unconfirmed.push({ kind: 'group', key: prefix, effectiveFrom: row.effective_from });
    }
    if (reduction?.applies && reduction.status !== 'confirmed') unconfirmed.push({ kind: 'reduction', key: 'pit', effectiveFrom: reduction.effectiveFrom });

    const entityRow = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select(['name', 'tax_code']).where('org_id', '=', ctx.orgId).where('id', '=', entity).executeTakeFirstOrThrow();
    return zHouseholdQtt.parse({
      period: { year: input.year, from, to, ended },
      household: { name: entityRow.name, taxCode: entityRow.tax_code, representativeName: profile.representativeName },
      form: { form: HOUSEHOLD_QTT_FORM, version: form.version, name: form.name, status: form.status },
      lines: result.lines,
      rate: band ? { revenueOver: band.revenueOver, percent: band.percent, effectiveFrom: band.effectiveFrom, status: band.status } : null,
      threshold,
      unmappedCosts: toMoney(unmappedGross),
      flaggedExpenses: expenseEval.flaggedExpenses,
      excludedExpensesTotal: expenseEval.excludedExpensesTotal,
      holds: result.holds,
      notes,
      entered,
      reduction,
      unconfirmed,
      commentary: unconfirmed.length > 0,
    });
  },
});

export const householdQttExpenseOverride = defineCommand({
  name: 'finance.household.qtt_expense_override',
  input: zHouseholdQttExpenseOverrideSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: HouseholdQttExpenseOverrideSet): Promise<HouseholdQttExpenseOverrideResult> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const userId = ctx.actor.userId;
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const yearStart = `${input.year}-01-01`;
    const to = `${input.year}-12-31`;

    // Verify the entity is an income-method household in force for this tax year (using the year's end date so a mid-year switch to income is supported).
    const opened = await ctx.trx
      .selectFrom('ludy_finance.household_profile')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .orderBy('effective_from', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (!opened || opened.effective_from > to) throw notRequired();
    const from = yearStart > opened.effective_from ? yearStart : opened.effective_from;
    const profile = (await householdProfileView(ctx, entity, to)).profile;
    if (!profile || profile.pitMethod !== 'income') throw notRequired();

    // Verify the target expense line exists in this entity and tax year and is a positive class 6/8 expense line.
    const lineRow = await ctx.trx
      .selectFrom('ludy_finance.journal_entry as j')
      .innerJoin('ludy_finance.journal_line as l', (join) => join.onRef('l.org_id', '=', 'j.org_id').onRef('l.entry_id', '=', 'j.id'))
      .select(['l.account_code'])
      .where('j.org_id', '=', ctx.orgId)
      .where('j.legal_entity_id', '=', entity)
      .where('j.id', '=', input.entryId)
      .where('l.line_no', '=', input.lineNo)
      .where('j.entry_date', '>=', from)
      .where('j.entry_date', '<=', to)
      .where('j.reverses_entry_id', 'is', null)
      .where(sql<boolean>`l.account_code ~ '^[68]'`)
      .where(sql<boolean>`l.debit > l.credit`)
      .executeTakeFirst();
    if (!lineRow) throw expenseNotFound();

    const trimmedExplanation = input.note && input.note.trim().length > 0 ? input.note.trim() : null;
    const hasExplanation = trimmedExplanation !== null;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.household_qtt_expense_override:${ctx.orgId}:${entity}:${input.year}:${input.entryId}:${input.lineNo}`}, 0))`.execute(ctx.trx);

    const before = await ctx.trx
      .selectFrom('ludy_finance.household_qtt_expense_override')
      .select(['decision'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('tax_year', '=', input.year)
      .where('entry_id', '=', input.entryId)
      .where('line_no', '=', input.lineNo)
      .executeTakeFirst();

    const decidedAt = ctx.now;
    await ctx.trx
      .insertInto('ludy_finance.household_qtt_expense_override')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: entity,
        tax_year: input.year,
        entry_id: input.entryId,
        line_no: input.lineNo,
        decision: input.decision,
        note: trimmedExplanation,
        decided_by: userId,
        decided_at: decidedAt,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'legal_entity_id', 'tax_year', 'entry_id', 'line_no']).doUpdateSet({
          decision: input.decision,
          note: trimmedExplanation,
          decided_by: userId,
          decided_at: decidedAt,
        }),
      )
      .execute();

    ctx.audit({
      legal_entity_id: entity,
      year: input.year,
      entry_id: input.entryId,
      line_no: input.lineNo,
      account_code: lineRow.account_code,
      decision: input.decision,
      previous_decision: before?.decision ?? null,
      has_note: hasExplanation,
    });

    const status = statusFromDecision(input.decision);
    return zHouseholdQttExpenseOverrideResult.parse({
      legalEntityId: entity,
      year: input.year,
      entryId: input.entryId,
      lineNo: input.lineNo,
      decision: input.decision,
      status: status === 'overridden_deductible' ? 'overridden_deductible' : 'confirmed_excluded',
      note: trimmedExplanation,
      decidedAt: decidedAt.toISOString(),
    });
  },
});

export const householdQttCommands = [householdQttExpenseOverride];
export const householdQttQueries = [householdQtt];
