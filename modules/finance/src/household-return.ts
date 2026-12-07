// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly return worksheet 01/CNKD of a household business that pays by a percentage of revenue (#2518, plan docs/plan/stock-and-marketplaces.md sections 8.5 and 12 row 7), a view over the ledger
// and the stored marketplace settlements. A WORKSHEET: Ludy never files and never calls the tax authority.
// - finance.household.cnkd (every role that reads the ledger): one quarter of one household entity. Revenue is the ledger's own movement of account 511 over the quarter (the same source as S1a, so
//   the two cannot disagree), split by the trades of the profile. A household with one trade has it all on that trade; with several, the ask carries the split the household entered (nothing is
//   stored) and what is not given a trade yet is `unassigned`, which holds the totals back: the code never guesses a split. VAT and PIT are revenue times the percentage in force on the quarter's last
//   day, each rounded to a whole dong; the yearly revenue threshold (1 billion VND from 2026, household_threshold) is deducted from the PIT base in the year-to-date calculation (household-annual.ts, #3710 slice 3). The tax the platforms already withheld is the sum of the stored
//   settlements whose period ends in the quarter, reversed ones and reversals left out: it is not posted to the ledger yet (#2516), so it comes from the settlement record.
// - The worksheet is `commentary` while any row behind it (the form, a percentage) is not confirmed by the accountant (owner's direction of 2026-11-17: build on the working answers while the accountant
//   reviews, #2520). It is still given, with `commentary` and the list of unconfirmed rows, so the screen and the Excel file label every figure "Số liệu tạm, kế toán chưa xác nhận tỷ lệ"; the label goes
//   when the rows are confirmed, with no code change. `forExport` still refuses while revenue is unassigned. Refused too for an entity with no profile in the quarter, a household that files no
//   return (group 1), and a profile that changes inside the quarter (the quarter cannot be asked for in parts).
// - The income method files the same return (#6784 slice 3, Decree 68/2026 Art. 10.2.b): the VAT as above, the provisional PIT HELD (`pitHeld`: the rate and base are not settled in the sources, #61), `due`, `exempt` and `overpaid` null, no Excel (HOUSEHOLD_RETURN_PIT_HELD).
// - The Decree 174 VAT cut is not applied to all revenue (#3710): the profile's answer decides. `vatCut` carries the cut by line, `totals.vat` stays the VAT before the cut.
// - On 01/CNKD (#6781): PIT on the return lines stays BEFORE the Decree 398 30% PIT cut (the cut is claimed on its own Decree 398 form, so netting it here would double-claim it); and tax payable
//   of 50,000 VND or less after deducting platform withholding is exempt (Decree 252/2026 Art. 32.2.b), with `exempt` holding the exempted amount and `due` set to 0.
// - The Excel file (`forExport`) is refused while the quarter has not ended (#3217): today in Vietnam is on or before the quarter's last day, so the revenue is partial (a quarter in progress) or zero (a quarter to come)
//   and a normal-looking worksheet would be wrong to file. Code HOUSEHOLD_CNKD_QUARTER_OPEN, with the day the file becomes available (the day after the quarter's last day) in the data and the message. The screen keeps asking
//   without `forExport`, so the running figures stay visible as a preview and are labelled as not final there.
// Amounts are decimal strings through decimal.js, never JS numbers.
import type { HouseholdCnkd, HouseholdCnkdLine } from '@ludy/kernel-contract';
import { HOUSEHOLD_TRADES, zHouseholdCnkd, zHouseholdCnkdGet } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { money, sum, toMoney } from '@ludy/l10n-vn';
import { dayAfter } from './books.ts';
import { cnkdPeriodEnded, cnkdPeriodSpec } from './domain/household-cnkd.ts';
import { settle } from './domain/household-qtt.ts';
import { pickInForce } from './domain/household-rules.ts';
import { taxOn } from './domain/household-tax.ts';
import { householdProfileView } from './household.ts';
import { yearToDateBlock } from './household-annual.ts';
import { salesTotalsOf, tradesDifferEarlierInYear } from './household-year-sales.ts';
import { vatCutBlock, vatCutInForce, vatCutUnconfirmed } from './household-vat-cut.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, dateLabel } from './period-lock.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const FORM = '01/CNKD';

const notRequired = (monthly: boolean) =>
  new DomainError(
    'HOUSEHOLD_RETURN_NOT_REQUIRED',
    422,
    monthly ? 'Hộ kinh doanh này không phải kê khai tờ khai 01/CNKD theo tháng trong kỳ đã chọn' : 'Hộ kinh doanh này không phải kê khai tờ khai 01/CNKD theo quý trong kỳ đã chọn',
  );

export const householdCnkd = defineQuery({
  name: 'finance.household.cnkd',
  input: zHouseholdCnkdGet,
  access: ALL,
  handler: async (ctx, input): Promise<HouseholdCnkd> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const spec = cnkdPeriodSpec({
      year: input.year,
      ...(input.quarter !== undefined ? { quarter: input.quarter } : {}),
      ...(input.month !== undefined ? { month: input.month } : {}),
    });
    const isMonthly = spec.kind === 'month';
    const { to } = spec;
    // The return starts the day the household's first profile took effect: days before it are outside it.
    const opened = await ctx.trx
      .selectFrom('ludy_finance.household_profile')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .orderBy('effective_from', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (!opened || opened.effective_from > to) throw notRequired(isMonthly);
    const from = spec.from > opened.effective_from ? spec.from : opened.effective_from;
    // One profile for the whole period: a change inside it would need two returns' worth of parts, which a period cannot be asked for.
    const changed = await ctx.trx
      .selectFrom('ludy_finance.household_profile')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('effective_from', '>', from)
      .where('effective_from', '<=', to)
      .executeTakeFirst();
    if (changed) {
      throw new DomainError(
        'HOUSEHOLD_RETURN_PROFILE_CHANGED',
        422,
        isMonthly
          ? 'Hồ sơ hộ kinh doanh đổi trong tháng này nên chưa lập được tờ khai theo tháng; nhờ kế toán lập'
          : 'Hồ sơ hộ kinh doanh đổi trong quý này nên chưa lập được tờ khai theo quý; nhờ kế toán lập',
        { effectiveFrom: changed.effective_from },
      );
    }
    const view = await householdProfileView(ctx, entity, from);
    const profile = view.profile;
    if (!profile || profile.pitMethod === null) throw notRequired(isMonthly);
    // The income method files the same periodic return (Decree 68/2026 Art. 10.2.b, #6784 slice 3, #6875): VAT as for the percentage method, the provisional PIT held for the accountant (#61).
    const income = profile.pitMethod === 'income';
    // The file is for a period that has ended (#3217, #6875); the screen's own ask (no forExport) still answers, as a preview. The day is the database's own in Vietnam, as the period lock's.
    if (input.forExport && !cnkdPeriodEnded(to, await databaseToday(ctx.trx))) {
      const availableFrom = dayAfter(to);
      if (isMonthly) {
        throw new DomainError(
          'HOUSEHOLD_CNKD_MONTH_OPEN',
          422,
          `Tháng này chưa kết thúc nên chưa xuất được tờ khai 01/CNKD (số liệu mới chạy một phần); xuất được từ ngày ${dateLabel(availableFrom)}`,
          { monthEnd: to, availableFrom },
        );
      }
      throw new DomainError(
        'HOUSEHOLD_CNKD_QUARTER_OPEN',
        422,
        `Quý này chưa kết thúc nên chưa xuất được tờ khai 01/CNKD (số liệu mới chạy một phần); xuất được từ ngày ${dateLabel(availableFrom)}`,
        { quarterEnd: to, availableFrom },
      );
    }

    // The form in force on the period's last day, and the percentage of each trade the profile names.
    const forms = await ctx.trx
      .selectFrom('ludy_finance.household_return_form_version')
      .select(['form', 'version', 'effective_from', 'name', 'pit_methods', 'status'])
      .where('form', '=', FORM)
      .where('effective_from', '<=', to)
      .execute();
    const form = pickInForce(forms, (r) => r.form, to)[0];
    if (!form || !form.pit_methods.includes(profile.pitMethod)) throw notRequired(isMonthly);
    const rateRows = await ctx.trx
      .selectFrom('ludy_finance.household_trade_rate')
      .select(['trade', 'effective_from', 'vat_percent', 'pit_percent', 'status'])
      .where('effective_from', '<=', to)
      .execute();
    const rates = new Map(pickInForce(rateRows, (r) => r.trade, to).map((r) => [r.trade, r]));
    const trades = HOUSEHOLD_TRADES.filter((t) => profile.trades.includes(t));
    for (const t of trades) {
      if (!rates.has(t)) throw new DomainError('HOUSEHOLD_RATE_MISSING', 422, 'Chưa có tỷ lệ thuế cho một ngành nghề trong hồ sơ', { trade: t });
    }

    // Revenue: the ledger's movement of 511 over the days of the return [from, to] and earlier in the year [Jan 1, from) in one SQL aggregate (credit less debit, so a return or a reversal lowers it), with no LEDGER_LINE_LIMIT cap (#3216).
    const { quarter: revenue, before: beforeRevenue } = await salesTotalsOf(ctx, entity, { yearStart: `${input.year}-01-01`, from, to });

    // The split: a single trade takes everything and cannot be split; several trades take what the household entered, each once, none negative, together no more than the revenue.
    const invalid = (message: string) => new DomainError('HOUSEHOLD_SPLIT_INVALID', 422, message);
    const given = new Map<string, string>();
    if (trades.length === 1) {
      if (input.split && input.split.length > 0) throw invalid('Hộ chỉ có một ngành nghề nên không chia doanh thu');
      given.set(trades[0]!, revenue);
    } else {
      for (const part of input.split ?? []) {
        if (!trades.includes(part.trade)) throw invalid('Ngành nghề không có trong hồ sơ hộ kinh doanh');
        if (given.has(part.trade)) throw invalid('Mỗi ngành nghề chỉ nhập một lần');
        if (money(part.revenue).lt(0)) throw invalid('Doanh thu của một ngành nghề không được âm');
        given.set(part.trade, toMoney(money(part.revenue)));
      }
    }
    // What can be split is the revenue when it is positive; a quarter of net returns has nothing to split and nothing unassigned.
    const splittable = money(revenue).gt(0) ? money(revenue) : money(0);
    if (trades.length > 1 && money(sum([...given.values()])).gt(splittable)) throw invalid('Tổng doanh thu đã chia theo ngành vượt doanh thu trên sổ cái');
    const unassigned = toMoney(trades.length === 1 ? money(0) : splittable.minus(sum([...given.values()])));

    const lines: HouseholdCnkdLine[] = trades.map((trade) => {
      const rate = rates.get(trade)!;
      const rev = given.get(trade) ?? '0';
      const vatPercent = toMoney(money(rate.vat_percent));
      const pitPercent = toMoney(money(rate.pit_percent));
      return income ? { trade, revenue: rev, vatPercent, pitPercent: '0', vat: taxOn(rev, vatPercent), pit: '0' } : { trade, revenue: rev, vatPercent, pitPercent, vat: taxOn(rev, vatPercent), pit: taxOn(rev, pitPercent) };
    });
    // The totals wait for the whole revenue to have a trade.
    const complete = money(unassigned).isZero();
    const totalVat = sum(lines.map((l) => l.vat));
    const totalPit = sum(lines.map((l) => l.pit));
    const totals = complete ? { revenue: toMoney(sum(lines.map((l) => l.revenue))), vat: toMoney(totalVat), pit: toMoney(totalPit), tax: toMoney(totalVat.plus(totalPit)) } : null; // income: pit is 0 (held), tax the VAT alone

    // The tax the platforms already withheld: settlements of the entity that stand (not reversed, not a reversal) and end in the quarter.
    const settlements = await ctx.trx
      .selectFrom('ludy_finance.channel_settlement')
      .select(['id', 'platform', 'period_start', 'period_end', 'reversal_of'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('period_end', '>=', from)
      .where('period_end', '<=', to)
      .execute();
    const reversed = new Set(settlements.map((s) => s.reversal_of).filter((id): id is string => id !== null));
    // A reversal is for the same platform and period as the settlement it undoes, so both fall in the quarter together.
    const standing = settlements.filter((s) => s.reversal_of === null && !reversed.has(s.id)).sort((a, b) => a.period_end.localeCompare(b.period_end) || a.id.localeCompare(b.id));
    const taxBySettlement = new Map<string, string[]>();
    const revenueBySettlement = new Map<string, string[]>();
    if (standing.length > 0) {
      const taxLines = await ctx.trx
        .selectFrom('ludy_finance.channel_settlement_line')
        .select(['settlement_id', 'sales', 'seller_discount', 'refund', 'tax_withheld'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity)
        .where('settlement_id', 'in', standing.map((s) => s.id))
        .execute();
      for (const l of taxLines) {
        taxBySettlement.set(l.settlement_id, [...(taxBySettlement.get(l.settlement_id) ?? []), l.tax_withheld]);
        const lineNet = toMoney(money(l.sales).minus(money(l.seller_discount)).minus(money(l.refund)));
        revenueBySettlement.set(l.settlement_id, [...(revenueBySettlement.get(l.settlement_id) ?? []), lineNet]);
      }
    }
    const withheldRows = standing.map((s) => ({ id: s.id, platform: s.platform, periodStart: s.period_start, periodEnd: s.period_end, taxWithheld: toMoney(sum(taxBySettlement.get(s.id) ?? [])) }));
    const withheldTotal = sum(withheldRows.map((r) => r.taxWithheld));
    // Form 01/CNKD has no dedicated row for platform-withheld revenue (#6785): compute net revenue of standing settlements with tax withheld and surface it as a separate memo line rather than dropping it.
    const platformWithheldSum = sum(
      standing.filter((s) => money(sum(taxBySettlement.get(s.id) ?? [])).gt(0)).map((s) => toMoney(sum(revenueBySettlement.get(s.id) ?? []))),
    );
    const platformWithheldRevenue = toMoney(platformWithheldSum.gt(0) ? platformWithheldSum : money(0));
    // The Decree 174 VAT cut on the quarter's last day, applied only as the profile's answer says (#3710): the VAT payable is the VAT less the cut, and what is owed follows it.
    const cutRow = await vatCutInForce(ctx, to);
    const vatCut = vatCutBlock({ answer: profile.vatCutEligible, cut: cutRow, lines, complete });
    // The yearly rule (#3710 slice 3): the year's revenue so far decides whether anything is owed. What is owed in the quarter is the year-to-date tax at its last day less the year-to-date tax before it.
    // `beforeRevenue` was read in the same SQL snapshot above; with several trades the household enters its split (`splitBefore`, per ask, nothing stored) and what is not given a trade holds the tax back.
    const beforeGiven = new Map<string, string>();
    if (trades.length === 1) {
      if (input.splitBefore && input.splitBefore.length > 0) throw invalid('Hộ chỉ có một ngành nghề nên không chia doanh thu');
      beforeGiven.set(trades[0]!, beforeRevenue);
    } else {
      for (const part of input.splitBefore ?? []) {
        if (!trades.includes(part.trade)) throw invalid('Ngành nghề không có trong hồ sơ hộ kinh doanh');
        if (beforeGiven.has(part.trade)) throw invalid('Mỗi ngành nghề chỉ nhập một lần');
        if (money(part.revenue).lt(0)) throw invalid('Doanh thu của một ngành nghề không được âm');
        beforeGiven.set(part.trade, toMoney(money(part.revenue)));
      }
    }
    const beforeSplittable = money(beforeRevenue).gt(0) ? money(beforeRevenue) : money(0);
    if (trades.length > 1 && money(sum([...beforeGiven.values()])).gt(beforeSplittable)) throw invalid('Tổng doanh thu đã chia theo ngành của các kỳ trước trong năm vượt doanh thu trên sổ cái');
    // Not clamped: net returns before the quarter (a negative figure) with no trade to put them on also hold the tax back.
    const beforeUnassigned = trades.length === 1 ? money(0) : money(beforeRevenue).minus(sum([...beforeGiven.values()]));
    // The quarter's own unassigned amount, not clamped: net returns with no trade to take them hold the tax back too, and every unassigned amount is counted in the year's totals.
    const quarterUnassigned = trades.length === 1 ? money(0) : money(revenue).minus(sum([...given.values()]));
    // One trade takes the whole year, so an earlier profile of the year with other trades makes the revenue before the quarter ambiguous: held for the accountant.
    const ambiguousBefore = trades.length === 1 && (await tradesDifferEarlierInYear(ctx, entity, String(input.year), from, trades));
    const toDate = new Map<string, string>(trades.map((t) => [t, toMoney(money(beforeGiven.get(t) ?? '0').plus(given.get(t) ?? '0'))]));
    const year = await yearToDateBlock(ctx, {
      to,
      trades,
      rates,
      answer: profile.vatCutEligible,
      pitApplies: !income,
      deductionTrade: input.deductionTrade,
      ...(input.deductionAllocation !== undefined ? { deductionAllocation: input.deductionAllocation } : {}),
      revenue: {
        toDate,
        before: beforeGiven,
        unassigned: { toDate: toMoney(quarterUnassigned.plus(beforeUnassigned)), before: toMoney(beforeUnassigned) },
        unassignedHeld: !complete || !quarterUnassigned.isZero() || !beforeUnassigned.isZero() || ambiguousBefore,
      },
    });
    // PIT on 01/CNKD stays before the Decree 398 30% cut (#6781): that cut is claimed on the separate Decree 398 form, so netting it here would double-claim it.
    // Tax payable of 50,000 VND or less after platform withholding is exempt (Decree 252/2026 Art. 32.2.b).
    // On the income method the provisional PIT is held, so what is owed on the return cannot be stated and the exemption (about the tax payable of both) is not applied: `due`, `exempt` and `overpaid` stay null.
    const owed = year.block.payable && !income ? money(year.block.payable.vat).plus(year.block.payable.pitBefore) : null;
    const settled = owed ? settle(toMoney(owed), toMoney(withheldTotal), '0') : null;

    const unconfirmed: HouseholdCnkd['unconfirmed'] = [];
    if (form.status !== 'confirmed') unconfirmed.push({ kind: 'form', key: `${FORM} ${form.version}`, effectiveFrom: form.effective_from });
    for (const t of trades) {
      const rate = rates.get(t)!;
      if (rate.status !== 'confirmed') unconfirmed.push({ kind: 'rate', key: t, effectiveFrom: rate.effective_from });
    }
    const cutUnconfirmed = vatCutUnconfirmed(vatCut, cutRow);
    if (cutUnconfirmed) unconfirmed.push(cutUnconfirmed);
    unconfirmed.push(...year.unconfirmed);
    // The rule that says what the provisional PIT of a quarter is on the income method is not settled in the sources (#61): the line is held until the accountant answers.
    if (income) unconfirmed.push({ kind: 'rule', key: 'income_method_provisional_pit', effectiveFrom: form.effective_from });
    const commentary = unconfirmed.length > 0;
    if (input.forExport && income) throw new DomainError('HOUSEHOLD_RETURN_PIT_HELD', 422, 'Thuế thu nhập cá nhân tạm nộp theo phương pháp thu nhập đang chờ kế toán xác nhận công thức nên chưa xuất được tờ khai Excel');
    if (input.forExport && !totals) throw invalid('Chưa chia hết doanh thu theo ngành nghề nên chưa xuất được tờ khai');
    if (input.forExport && !year.block.payable) {
      // Revenue that no split can place (net returns, or an earlier profile with other trades) is the accountant's; the rest the household can finish.
      const accountants = money(beforeRevenue).lt(0) || (!quarterUnassigned.isZero() && money(revenue).lt(0)) || ambiguousBefore;
      // The accountant's case comes first: a pick of the deduction trade cannot release revenue that has no trade.
      throw invalid(
        accountants
          ? 'Doanh thu thuần âm hoặc hồ sơ đổi ngành nghề trong năm nên chưa gắn được ngành nghề cho doanh thu; nhờ kế toán lập tờ khai'
          : year.block.deductionNeeded
            ? 'Chưa chọn ngành nghề được trừ ngưỡng doanh thu nên chưa tính được thuế năm và chưa xuất được tờ khai'
            : 'Chưa chia hết doanh thu các kỳ trước trong năm theo ngành nghề nên chưa xuất được tờ khai',
      );
    }

    const entityRow = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select(['name', 'tax_code']).where('org_id', '=', ctx.orgId).where('id', '=', entity).executeTakeFirstOrThrow();
    return zHouseholdCnkd.parse({
      method: profile.pitMethod,
      pitHeld: income,
      period: {
        year: input.year,
        ...(spec.quarter !== undefined ? { quarter: spec.quarter } : {}),
        ...(spec.month !== undefined ? { month: spec.month } : {}),
        from,
        to,
        dueDate: spec.dueDate,
      },
      household: { name: entityRow.name, taxCode: entityRow.tax_code, representativeName: profile.representativeName },
      form: { form: FORM, version: form.version, name: form.name, status: form.status },
      revenue,
      lines,
      unassigned,
      totals,
      vatCut,
      yearToDate: year.block,
      withheld: { total: toMoney(withheldTotal), settlements: withheldRows },
      platformWithheldRevenue,
      exempt: settled ? settled.exempt : null,
      due: settled ? settled.due : null,
      overpaid: settled ? settled.overpaid : null,
      unconfirmed,
      commentary,
    });
  },
});

export const householdReturnQueries = [householdCnkd];
