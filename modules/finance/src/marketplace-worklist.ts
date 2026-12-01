// SPDX-License-Identifier: AGPL-3.0-only
// What the Sàn screen lets a person act on (#2516 slice F, plan docs/plan/stock-and-marketplaces.md section 8.4): three short lists read by code from the books and the stored settlements, and the gate. No
// model call, nothing stored, no buyer or order data; reading posts nothing. Each item is one proposal a person can ask for with the existing commands (finance.marketplace_settlement.record,
// finance.marketplace_payout.record, finance.marketplace_fee_clearing.record), which still check everything again when asked and when approved; a list may therefore show an item a command later refuses
// (for example a period that has since been locked), and says so in the command's own words. An item that already has a pending proposal carries its id, so the screen links to it instead of offering a
// second request.
// - settlements to post: stored settlements that stand and have no posting voucher, with the net the entry would post (a zero net posts nothing and is not offered);
// - payouts to match: settlements whose posting stands and that have no payout voucher (a reversed payout counts: it is not posted again), that would post one (a receivable, money received, no
//   unexplained deduction), with the entity's bank lines the transfer may be: money in, equal to the net, not before the period, and free of every voucher and of every pending proposal. A line with money the
//   report does not explain (above zero), or tax withheld from a seller that is no household, is listed in `adjustable`: the person classifies it when asking (#4303 S4);
// - invoices to clear: the platform's posted fee invoices that still have something to clear while fees wait on 1388, with what a clearing would take now.
// `postingConfirmed` is false while the accountant has not confirmed the account map of an entity in view (#2520): every request would be refused, so the screen shows the actions disabled.
// `salesPostingConfirmed` is the same read for the sales path alone: the settlement entries need no other path (finance.marketplace_settlement.record gates on 'sales'), so its rows follow it, not the payout and fee paths (#4303 S3b).
// `returns` are the lines that came back and wait for "are the goods back?" (#4355): a stock question, so no account map holds them.
import { sql } from 'kysely';
import { MARKETPLACE_FEE_CLEARING_COMMAND, MARKETPLACE_PAYOUT_ADJUSTMENTS_MAX, zMarketplaceBalanceInput, type MarketplaceWorklist } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, sum, toMoney } from '@ludy/l10n-vn';
import { bankLineStates } from './bank-match.ts';
import type { BooksRow } from './books.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { balanceOf, resolveInvoiceClearingState, standingInvoiceEntry } from './marketplace-fee-clearing-record.ts';
import { payoutOfBankLine } from './marketplace-payout-line.ts';
import { suggestCompensationCosts } from './marketplace-payout-cost.ts';
import { requireConfirmedMarketplaceMap, MARKETPLACE_POSTING_MAPS, type MarketplacePostingMap } from './marketplace-posting-map.ts';
import { feeAccrualOffers } from './marketplace-fee-accrual.ts';
import { returnsToConfirm } from './marketplace-return.ts';
import { halfReversedSettlements } from './marketplace-half-reversed.ts';
import { postingsOf, settlementMonthsFor, settlementPosted } from './marketplace-settlement-months.ts';
import type { SettlementVatRate } from './marketplace-settlement-posting.ts';
import { platformPartyName } from './marketplace-settlement-record.ts';
import { offeredMonths, readRegimeCached, separateReturnCached } from './marketplace-settlement-vat.ts';
import { databaseToday } from './period-lock.ts';
import { reversedSource } from './source-entry.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
type Maps = Readonly<Record<string, MarketplacePostingMap>>;
// A short list: the screen is a work list, not a report. The rest waits behind these.
const MAX_SETTLEMENTS = 50;
const MAX_CANDIDATES = 8;
const MAX_INVOICES = 30;

// The lines of a posted settlement a person must classify before its payout can be asked for (#4303 S4): `other` above zero (only when the settlement's `other` adds up to something: an offsetting pair is no
// adjustment), and the tax withheld when the seller is no household. A line with a fraction of a dong cannot be classified (an adjustment is whole dong), so such a settlement is not offered, as an unexplained one
// was not before. Null too when there are more lines than the request can carry (the accountant handles that settlement).
async function adjustableOf(ctx: QueryContext, settlementId: string, household: boolean, withOther: boolean): Promise<MarketplaceWorklist['payouts'][number]['adjustable'] | null> {
  const rows = (
    await sql<{ id: string; other: string; tax_withheld: string }>`
      SELECT id, other::text, tax_withheld::text FROM ludy_finance.channel_settlement_line
      WHERE org_id = ${ctx.orgId}::uuid AND settlement_id = ${settlementId}::uuid
        AND ((${withOther} AND other > 0) OR (NOT ${household} AND tax_withheld > 0))
      ORDER BY id LIMIT ${MARKETPLACE_PAYOUT_ADJUSTMENTS_MAX + 1}`.execute(ctx.trx)
  ).rows;
  const out: MarketplaceWorklist['payouts'][number]['adjustable'] = [];
  for (const r of rows) {
    if (withOther && money(r.other).greaterThan(0)) {
      if (!money(r.other).isInteger()) return null;
      out.push({ lineId: r.id, source: 'other', amount: toMoney(money(r.other)) });
    }
    if (!household && money(r.tax_withheld).greaterThan(0)) {
      if (!money(r.tax_withheld).isInteger()) return null;
      out.push({ lineId: r.id, source: 'withheld', amount: toMoney(money(r.tax_withheld)) });
    }
  }
  return out.length > MARKETPLACE_PAYOUT_ADJUSTMENTS_MAX ? null : out;
}

// The pending proposal of a command that names the item, if any (the id in a stored payload keeps the case it was given, so both sides are lowered).
const pendingOf = (ctx: QueryContext, command: string, key: string, id: string) =>
  sql<{ id: string }>`SELECT p.id FROM ludy_kernel.proposal p WHERE p.org_id = ${ctx.orgId}::uuid AND p.command = ${command} AND p.status = 'pending' AND lower(p.payload->>${key}) = ${id.toLowerCase()} ORDER BY p.created_at LIMIT 1`
    .execute(ctx.trx)
    .then((r) => r.rows[0]?.id ?? null);

// Whether the account map of every entity in view is confirmed for `paths`, on the chart the entity keeps today.
async function postingConfirmed(
  ctx: QueryContext,
  entities: readonly { id: string }[],
  today: string,
  booksCache: Map<string, Promise<BooksRow[]>>,
  maps: Maps,
  paths: Parameters<typeof requireConfirmedMarketplaceMap>[2],
): Promise<boolean> {
  if (entities.length === 0) return false;
  for (const entity of entities) {
    const regime = await readRegimeCached(ctx, entity.id, today, booksCache);
    try {
      // The paths every entity uses; the household tax path is gated at the request itself (refused as unconfirmed), so it does not lock the other buttons.
      requireConfirmedMarketplaceMap(regime, maps, paths);
    } catch {
      return false;
    }
  }
  return true;
}

// The read over a set of account maps. A test passes its own with a confirmed map; the shipped one is made from MARKETPLACE_POSTING_MAPS (the sales path is confirmed, #4303 S3b, but the payout and fee accrual rows are still `commentary`, so the gate that reads all three stays closed).
// `feeClearing` lists the platforms' fee invoices that still have fees to clear on 1388: RETIRED (slice D, #2516; the payout debits fees to 331 and the invoice nets them by itself), so the shipped read
// lists none; a test of the dormant logic passes `feeClearing: true` (deleting it is #3315).
export const createMarketplaceWorklist = (options: { maps?: Maps; feeClearing?: boolean; today?: string | (() => string) } = {}) =>
  defineQuery({
    name: 'finance.marketplace.worklist',
    input: zMarketplaceBalanceInput,
    access: ALL,
    handler: async (ctx, input): Promise<MarketplaceWorklist> => {
      const entity = input.legalEntityId === undefined ? sql`TRUE` : sql`s.legal_entity_id = ${input.legalEntityId}::uuid`;
      const standing = sql`s.reversal_of IS NULL AND NOT EXISTS (SELECT 1 FROM ludy_finance.channel_settlement r WHERE r.org_id = s.org_id AND r.legal_entity_id = s.legal_entity_id AND r.reversal_of = s.id)`;
      const maps = options.maps ?? MARKETPLACE_POSTING_MAPS;
      const today = typeof options.today === 'function' ? options.today() : (options.today ?? (await databaseToday(ctx.trx)));
      const booksCache = new Map<string, Promise<BooksRow[]>>();

      // Settlements that stand and have no live posting voucher (including settlements whose earlier posting was reversed in full, #3106): the platform paid for them and the books do not say so yet. A settlement posts as one voucher per month of delivery, all by ONE proposal
      // (#2516 rework, slice C1), so it is one row with its months and the net of their entries (a settlement of zero net posts nothing and is not offered). A settlement with a sale that has no
      // delivery day yet is one row that waits ("chờ ngày giao"), with no month and nothing to ask for.
      const standingRows = (
        await sql<{ id: string; legal_entity_id: string; platform: string; period_start: string; period_end: string }>`
          SELECT s.id, s.legal_entity_id, s.platform, s.period_start::text, s.period_end::text
          FROM ludy_finance.channel_settlement s
          WHERE s.org_id = ${ctx.orgId}::uuid AND ${entity} AND ${standing}
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.journal_voucher v
              WHERE v.org_id = s.org_id AND v.settlement_id = s.id AND NOT ${reversedSource('v', JOURNAL_VOUCHER_SOURCE)}
            )
          ORDER BY s.period_end DESC, s.id LIMIT ${MAX_SETTLEMENTS}`.execute(ctx.trx)
      ).rows;
      const monthsOf = await settlementMonthsFor(ctx, standingRows.map((s) => ({ id: s.id, periodEnd: s.period_end })));
      const settlements: MarketplaceWorklist['settlements'] = [];
      // The VAT rate of each delivery day, asked of the rate table once per entity and day for the whole list.
      const vatMemo = new Map<string, SettlementVatRate | null>();
      for (const s of standingRows) {
        const stored = monthsOf.get(s.id) ?? { months: [], waiting: 0 };
        // The months with something to post, known with the VAT rates (a month of pieces at different rates can net to zero while 33311 is not); a settlement whose sales have a delivery day but no VAT rate row for
        // it waits too (#4303 S3b): the months it waits for, nothing to ask for.
        const offered = stored.waiting > 0 ? { months: [], gaps: [] } : await offeredMonths(ctx, s.legal_entity_id, stored.months, await separateReturnCached(ctx, s.legal_entity_id, s.period_end, booksCache, maps), vatMemo);
        const m = { months: offered.months, waiting: stored.waiting };
        const vatGaps = offered.gaps;
        if (m.months.length === 0 && m.waiting === 0) continue;
        settlements.push({
          id: s.id,
          legalEntityId: s.legal_entity_id,
          platform: s.platform,
          platformName: platformPartyName(s.platform),
          periodFrom: s.period_start,
          periodTo: s.period_end,
          months: m.waiting > 0 ? [] : m.months.map((x) => x.month),
          net: m.waiting > 0 ? '0' : toMoney(sum(m.months.map((x) => x.net))),
          waitingLines: m.waiting,
          waitingVatMonths: vatGaps,
          proposalId: m.waiting > 0 || vatGaps.length > 0 ? null : await pendingOf(ctx, 'finance.marketplace_settlement.record', 'settlementId', s.id),
        });
      }

      // Settlements whose posting stands and that have no payout voucher (reversed or not): what the platform still has to be recorded as paying.
      // Flat 2-stage CTE avoids deeply nested RLS SubPlans (14+ table refs) timing out under un-analyzed bulk sets while excluding half-reversed settlements pre-limit.
      const posted = (
        await sql<{ id: string; legal_entity_id: string; platform: string; period_start: string; period_end: string; receivable: string; received: string; other: string; min_other: string }>`
          WITH candidate AS (
            SELECT s.id, s.legal_entity_id, s.platform, s.period_start, s.period_end
            FROM ludy_finance.channel_settlement s
            WHERE s.org_id = ${ctx.orgId}::uuid AND ${entity} AND ${standing}
              AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_voucher p WHERE p.org_id = s.org_id AND p.payout_settlement_id = s.id)
          ),
          voucher_state AS (
            SELECT v.settlement_id,
                   v.settlement_month,
                   (pg_catalog.count(o.id) > 0 AND pg_catalog.count(r.id) = pg_catalog.count(o.id)) AS reversed
            FROM candidate c
            JOIN ludy_finance.journal_voucher v
              ON v.org_id = ${ctx.orgId}::uuid AND v.settlement_id = c.id AND v.settlement_id IS NOT NULL
            LEFT JOIN ludy_finance.journal_entry o
              ON o.org_id = v.org_id
             AND o.source_type = ${JOURNAL_VOUCHER_SOURCE}
             AND o.source_id = v.id
             AND o.reverses_entry_id IS NULL
            LEFT JOIN ludy_finance.journal_entry r
              ON r.org_id = o.org_id
             AND r.reverses_entry_id = o.id
             AND r.reverses_entry_id IS NOT NULL
            GROUP BY v.id, v.settlement_id, v.settlement_month
          ),
          slot_state AS (
            SELECT vs.settlement_id,
                   vs.settlement_month,
                   pg_catalog.bool_or(NOT vs.reversed) AS has_live,
                   pg_catalog.bool_or(vs.reversed) AS has_reversed
            FROM voucher_state vs
            GROUP BY vs.settlement_id, vs.settlement_month
          ),
          posted_ids AS (
            SELECT ss.settlement_id
            FROM slot_state ss
            GROUP BY ss.settlement_id
            HAVING coalesce(pg_catalog.bool_or(ss.has_live), false)
               AND (
                 coalesce(pg_catalog.bool_or(ss.settlement_month IS NULL AND ss.has_live), false)
                 OR NOT coalesce(pg_catalog.bool_or(ss.settlement_month IS NOT NULL AND ss.has_reversed AND NOT ss.has_live), false)
               )
          )
          SELECT c.id, c.legal_entity_id, c.platform, c.period_start::text AS period_start, c.period_end::text AS period_end,
                 coalesce(sum(l.sales - l.seller_discount - l.refund), 0)::text AS receivable,
                 coalesce(sum(l.net), 0)::text AS received,
                 coalesce(sum(l.other), 0)::text AS other,
                 coalesce(min(l.other), 0)::text AS min_other
          FROM posted_ids p
          JOIN candidate c ON c.id = p.settlement_id
          JOIN ludy_finance.channel_settlement_line l ON l.org_id = ${ctx.orgId}::uuid AND l.settlement_id = c.id
          GROUP BY c.id, c.legal_entity_id, c.platform, c.period_start, c.period_end
          ORDER BY c.period_end DESC, c.id LIMIT ${MAX_SETTLEMENTS * 4}`.execute(ctx.trx)
      ).rows;
      // Posted: the settlement stands posted (live vouchers with no unreplaced reversed month), matching the payout command.
      const postedPostings = await postingsOf(ctx, posted.map((p) => p.id));
      const standingPosted = posted.filter((p) => settlementPosted(postedPostings.get(p.id) ?? [])).slice(0, MAX_SETTLEMENTS);
      // Only a settlement the payout command could post: a receivable to clear, money received, and nothing unexplained that a person cannot classify: the lines' `other` add up to zero (as before), or none is
      // below zero (an incentive or a compensation can be classified; a deduction cannot).
      const payable = standingPosted.filter((p) => money(p.receivable).greaterThan(0) && money(p.received).greaterThan(0) && (money(p.other).isZero() || !money(p.min_other).isNegative()));
      const payouts: MarketplaceWorklist['payouts'] = [];
      const kinds = new Map<string, string>();
      for (const e of payable.length === 0 ? [] : await ctx.trx.selectFrom('ludy_kernel.legal_entity').select(['id', 'kind']).where('org_id', '=', ctx.orgId).where('id', 'in', [...new Set(payable.map((p) => p.legal_entity_id))]).execute()) kinds.set(e.id, e.kind);
      for (const p of payable) {
        // A settlement whose `other` adds up to something is classified line by line; an offsetting pair is no adjustment, as before.
        const adjustable = await adjustableOf(ctx, p.id, kinds.get(p.legal_entity_id) === 'household', !money(p.other).isZero());
        if (adjustable === null) continue;
        const lines = (
          await sql<{ id: string; value_date: string; amount: string; bank_ref: string | null }>`
            SELECT id, value_date::text, amount::text, bank_ref FROM ludy_finance.bank_line
            WHERE org_id = ${ctx.orgId}::uuid AND legal_entity_id = ${p.legal_entity_id}::uuid AND amount = ${money(p.received).toFixed()}::numeric AND value_date >= ${p.period_start}::date
            ORDER BY value_date, id LIMIT ${MAX_CANDIDATES * 3}`.execute(ctx.trx)
        ).rows;
        const states = await bankLineStates(ctx, lines.map((l) => l.id));
        const free: MarketplaceWorklist['payouts'][number]['candidates'] = [];
        for (const l of lines) {
          if (free.length >= MAX_CANDIDATES) break;
          // Open for a bank voucher and never held by a payout (a reversed payout still holds its line: the database keeps one payout voucher per line for good).
          if (states.get(l.id)?.status !== 'open' || (await payoutOfBankLine(ctx, l.id, { reversedToo: true })) !== null) continue;
          free.push({ id: l.id, date: l.value_date, amount: toMoney(money(l.amount)), reference: l.bank_ref });
        }
        payouts.push({
          settlementId: p.id,
          legalEntityId: p.legal_entity_id,
          platform: p.platform,
          platformName: platformPartyName(p.platform),
          periodFrom: p.period_start,
          periodTo: p.period_end,
          received: toMoney(money(p.received)),
          candidates: free,
          proposalId: await pendingOf(ctx, 'finance.marketplace_payout.record', 'settlementId', p.id),
          adjustable,
        });
      }
      const otherLineIds = payouts.flatMap((p) => p.adjustable.filter((a) => a.source === 'other').map((a) => a.lineId));
      if (otherLineIds.length > 0) {
        const suggestedCosts = await suggestCompensationCosts(ctx, otherLineIds);
        for (const p of payouts) {
          p.adjustable = p.adjustable.map((a) => {
            if (a.source !== 'other') return a;
            const suggestedCostAmount = suggestedCosts.get(a.lineId.toLowerCase());
            return suggestedCostAmount === undefined ? a : { ...a, suggestedCostAmount };
          });
        }
      }

      // The platforms' fee invoices that still have something to clear while fees wait on 1388.
      let links = ctx.trx
        .selectFrom('ludy_finance.marketplace_party as m')
        .select(['m.legal_entity_id', 'm.platform', 'm.party_id'])
        .where('m.org_id', '=', ctx.orgId);
      if (input.legalEntityId !== undefined) links = links.where('m.legal_entity_id', '=', input.legalEntityId);
      const invoices: MarketplaceWorklist['invoices'] = [];
      const awaitingCodes = [...new Set(Object.values(maps).map((m) => m.feeAwaitingInvoice.code))];
      if (awaitingCodes.length === 0) awaitingCodes.push(MARKETPLACE_POSTING_MAPS.tt133?.feeAwaitingInvoice.code ?? '1388');
      for (const link of options.feeClearing === true ? await links.orderBy('m.platform').execute() : []) {
        const balances = new Map<string, Promise<{ balance: string; lastDate: string | null }>>();
        const readBalance = (code: string) => {
          let p = balances.get(code);
          if (!p) {
            p = balanceOf(ctx, link.legal_entity_id, link.party_id, code);
            balances.set(code, p);
          }
          return p;
        };
        let hasAnyWaiting = false;
        for (const code of awaitingCodes) {
          if (money((await readBalance(code)).balance).greaterThan(0)) {
            hasAnyWaiting = true;
            break;
          }
        }
        if (!hasAnyWaiting) continue;
        const docs = await ctx.trx
          .selectFrom('ludy_finance.purchase_document')
          .select(['id', 'invoice_series', 'invoice_number', 'invoice_date'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', link.legal_entity_id)
          .where('party_id', '=', link.party_id)
          .where('direction', '=', 'purchase')
          .where('currency', '=', 'VND')
          .orderBy('invoice_date', 'desc')
          .limit(MAX_INVOICES)
          .execute();
        for (const doc of docs) {
          const entry = await standingInvoiceEntry(ctx, doc.id);
          if (!entry || entry.reversed) continue;
          const resolved = await resolveInvoiceClearingState(ctx, maps, link.legal_entity_id, link.party_id, doc.id, entry.id, entry.entryDate, {
            readBalance,
            readRegime: (entityId, date) => readRegimeCached(ctx, entityId, date, booksCache),
          });
          if (!resolved) continue;
          const waiting = money(resolved.waiting.balance);
          if (!waiting.greaterThan(0)) continue;
          const remaining = money(resolved.payable).minus(money(resolved.cleared));
          const clearable = remaining.lessThan(waiting) ? remaining : waiting;
          if (!clearable.greaterThan(0)) continue;
          invoices.push({
            documentId: doc.id,
            legalEntityId: link.legal_entity_id,
            platform: link.platform,
            platformName: platformPartyName(link.platform),
            invoice: `${doc.invoice_series ?? ''}${doc.invoice_number ?? ''}`.trim() || doc.id.slice(0, 8),
            date: String(doc.invoice_date).slice(0, 10),
            clearable: toMoney(clearable),
            proposalId: await pendingOf(ctx, MARKETPLACE_FEE_CLEARING_COMMAND, 'purchaseDocumentId', doc.id),
          });
        }
      }

      // Settlements with some month vouchers reversed and some standing (#3329): the accountant finishes the reversal, the payout first.
      const halfReversed: MarketplaceWorklist['halfReversed'] = (await halfReversedSettlements(ctx, input.legalEntityId)).map((h) => ({
        settlementId: h.id,
        legalEntityId: h.legalEntityId,
        platform: h.platform,
        platformName: platformPartyName(h.platform),
        periodFrom: h.periodFrom,
        periodTo: h.periodTo,
        standingMonths: h.standing,
        reversedMonths: h.reversed,
      }));

      // The month-end accrual of the fees without an invoice, and the reversal of a standing one (slice F, option 2): a company's, never a household's. `options.today` is for a test.
      const offers = await feeAccrualOffers(ctx, input.legalEntityId, today, maps, platformPartyName);
      const accruals: MarketplaceWorklist['accruals'] = offers.accruals.map((a) => ({ ...a, platformName: platformPartyName(a.platform) }));
      const accrualReversals: MarketplaceWorklist['accrualReversals'] = offers.reversals.map((r) => ({ ...r, platformName: platformPartyName(r.platform) }));

      const entities = (
        await sql<{ id: string }>`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = ${ctx.orgId}::uuid AND (${input.legalEntityId ?? null}::uuid IS NULL OR id = ${input.legalEntityId ?? null}::uuid)`.execute(ctx.trx)
      ).rows;

      return {
        postingConfirmed: await postingConfirmed(ctx, entities, today, booksCache, maps, ['sales', 'payout', 'fee_accrual']),
        salesPostingConfirmed: await postingConfirmed(ctx, entities, today, booksCache, maps, ['sales']),
        settlements,
        payouts,
        invoices,
        halfReversed,
        accruals,
        accrualReversals,
        returns: await returnsToConfirm(ctx, input.legalEntityId),
      };
    },
  });

export const marketplaceWorklist = createMarketplaceWorklist();
export const marketplaceWorklistQueries = [marketplaceWorklist];
