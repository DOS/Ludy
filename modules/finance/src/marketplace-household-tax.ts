// SPDX-License-Identifier: AGPL-3.0-only
// The rate pair that splits the tax a platform withheld from a household seller into VAT and PIT (#2516 rework, slice C2; plan docs/plan/stock-and-marketplaces.md section 8.4, rows 9 and 18).
// A settlement line holds ONE amount withheld, no split by the platform (no real file gives one yet, #2521), so the split rule is the household's: the percentages of its line of business on the
// day of the settlement's last day (household_trade_rate, dated rows), adjusted for any confirmed active VAT cut (Decree 174, when the profile answered yes) and PIT cut (Decree 398) in force on
// that day (#6785). When a household sells in several trades and goods/services cannot be told apart, Decree 252/2026 Art. 44.2.b applies the highest rate among its trades (`mixedTradeHighestRate: true`).
// A household with no line of business is refused. A seller that is no household (an entity that is not of kind household) has no tax lines at all (null); a household with no profile in force is refused.
// A rate row still `commentary` is refused too: nothing that computes a tax may rely on a row the accountant has not checked (household.ts, #2520).
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { pickInForce } from './domain/household-rules.ts';
import { reductionInForce } from './household-vat-cut.ts';
import type { HouseholdTaxRate } from './marketplace-settlement-posting.ts';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

export async function householdTaxRate(ctx: Ctx, legalEntityId: string, date: string): Promise<HouseholdTaxRate | null> {
  const entity = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('kind').where('org_id', '=', ctx.orgId).where('id', '=', legalEntityId).executeTakeFirst();
  if (entity?.kind !== 'household') return null;
  const profile = await ctx.trx
    .selectFrom('ludy_finance.household_profile')
    .select(['trades', 'vat_cut_eligible'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('effective_from', '<=', date)
    .orderBy('effective_from', 'desc')
    .limit(1)
    .executeTakeFirst();
  // An entity of kind household with no profile in force is no company: its tax cannot be split, so it is refused, never treated as a seller with no tax lines.
  if (!profile) throw new DomainError('MARKETPLACE_SETTLEMENT_NOT_POSTABLE', 422, 'Hộ kinh doanh chưa có hồ sơ hiệu lực vào ngày đối soát nên chưa tách được thuế sàn đã khấu trừ: hãy lập hồ sơ hộ kinh doanh', { reason: 'TAX_SPLIT_PROFILE' });
  const trades = [...profile.trades];
  if (trades.length === 0) {
    throw new DomainError(
      'MARKETPLACE_SETTLEMENT_NOT_POSTABLE',
      422,
      'Hồ sơ hộ kinh doanh chưa có ngành nghề nên chưa tách được thuế sàn đã khấu trừ: hãy chọn ngành nghề',
      { reason: 'TAX_SPLIT_TRADES', trades: 0 },
    );
  }
  const rows = await ctx.trx
    .selectFrom('ludy_finance.household_trade_rate')
    .select(['trade', 'effective_from', 'vat_percent', 'pit_percent', 'status'])
    .where('trade', 'in', trades)
    .where('effective_from', '<=', date)
    .execute();
  const inForce = new Map(pickInForce(rows, (r) => r.trade, date).map((r) => [r.trade, r]));
  for (const trade of trades) {
    const rate = inForce.get(trade);
    if (!rate) throw new DomainError('MARKETPLACE_SETTLEMENT_NOT_POSTABLE', 422, 'Chưa có tỷ lệ thuế của ngành nghề này vào ngày đối soát', { reason: 'TAX_SPLIT_RATE', trade });
    if (rate.status !== 'confirmed') {
      throw new DomainError('MARKETPLACE_TAX_RATE_UNCONFIRMED', 409, 'Tỷ lệ thuế của ngành nghề chưa được kế toán xác nhận: chờ kế toán xác nhận', { trade });
    }
  }
  // Single trade: use its rate. Several trades (mixed seller): apply the highest combined trade rate (Decree 252/2026 Art. 44.2.b), breaking ties by higher VAT rate then trade name.
  const picked = trades
    .map((trade) => inForce.get(trade)!)
    .sort((a, b) => {
      const totalDiff = money(b.vat_percent).plus(money(b.pit_percent)).cmp(money(a.vat_percent).plus(money(a.pit_percent)));
      if (totalDiff !== 0) return totalDiff;
      const vatDiff = money(b.vat_percent).cmp(money(a.vat_percent));
      if (vatDiff !== 0) return vatDiff;
      return a.trade.localeCompare(b.trade);
    })[0]!;
  // Active tax cuts in force on the settlement's last day (consistent with household-annual.ts): VAT cut applies when the profile answered yes; PIT cut applies when confirmed and in force.
  const [vatCut, pitCut] = await Promise.all([reductionInForce(ctx, 'vat', date), reductionInForce(ctx, 'pit', date)]);
  const vatCutPercent = profile.vat_cut_eligible === 'yes' && vatCut && vatCut.status === 'confirmed' && money(vatCut.percent).gt(0) ? vatCut.percent : '0';
  const pitCutPercent = pitCut && pitCut.status === 'confirmed' && money(pitCut.percent).gt(0) ? pitCut.percent : '0';
  return {
    vatPercent: picked.vat_percent,
    pitPercent: picked.pit_percent,
    ...(vatCutPercent !== '0' ? { vatCutPercent } : {}),
    ...(pitCutPercent !== '0' ? { pitCutPercent } : {}),
    ...(trades.length > 1 ? { mixedTradeHighestRate: true, trade: picked.trade } : {}),
  };
}
