// SPDX-License-Identifier: AGPL-3.0-only
// The VAT rates a marketplace settlement's entries need (#4303 S3b, parent #2520, plan docs/plan/stock-and-marketplaces.md section 8.4). The rate of a piece is the one in force on its delivery day for the entity
// (the greatest effective date on or before the day, the latest entry of that date), resolved in memory from a single batch read of the entity's entries per request (#4341) with the exact same precedence rule as
// marketplaceVatRateAt. No row for a day gives null, which holds the settlement back with words (MARKETPLACE_SETTLEMENT_WAITING_VAT_RATE) instead of posting a guessed rate; method `none` gives no VAT line. No rate is a constant here.
import type { MarketplaceVatRateRow } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { money, reducedRateApplies } from '@ludy/l10n-vn';
import { booksFromRows, booksOn, entityBooksRows, type BooksRow } from './books.ts';
import type { SettlementMonth } from './marketplace-settlement-months.ts';
import { entryIsEmpty, vatDatesOf, type SettlementVatRate, type SettlementVatRates } from './marketplace-settlement-posting.ts';
import { MARKETPLACE_POSTING_MAPS, type MarketplacePostingMap } from './marketplace-posting-map.ts';
import { marketplaceVatRateEntries, pickMarketplaceVatRate } from './marketplace-vat-rate.ts';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

// Per-request cache of an entity's rate entries, keyed by the caller's memo Map so a worklist or multi-month settlement reads the entity's rate table at most once per request without changing caller signatures.
const entityRatesCache = new WeakMap<Map<string, SettlementVatRate | null>, Map<string, readonly MarketplaceVatRateRow[]>>();

async function entityRatesOf(ctx: Ctx, entityId: string, memo: Map<string, SettlementVatRate | null>): Promise<readonly MarketplaceVatRateRow[]> {
  let byEntity = entityRatesCache.get(memo);
  if (!byEntity) {
    byEntity = new Map();
    entityRatesCache.set(memo, byEntity);
  }
  const cacheKey = `${ctx.orgId}:${entityId}`;
  const cached = byEntity.get(cacheKey);
  if (cached !== undefined) return cached;
  const rows = await marketplaceVatRateEntries(ctx, entityId);
  byEntity.set(cacheKey, rows);
  return rows;
}

// The rate in force on each of the days for the entity, null where no row covers the day. `memo` shares the entity's entries and resolved days inside one request (a worklist reads many settlements of one entity).
export async function resolveVatRates(ctx: Ctx, entityId: string, days: Iterable<string>, memo: Map<string, SettlementVatRate | null> = new Map()): Promise<SettlementVatRates> {
  const out: Record<string, SettlementVatRate | null> = {};
  const missing: string[] = [];
  for (const day of days) {
    const key = `${ctx.orgId}:${entityId}:${day}`;
    if (memo.has(key)) out[day] = memo.get(key) ?? null;
    else missing.push(day);
  }
  if (missing.length === 0) return out;
  const entries = await entityRatesOf(ctx, entityId, memo);
  for (const day of missing) {
    const key = `${ctx.orgId}:${entityId}:${day}`;
    if (!memo.has(key)) {
      const row = pickMarketplaceVatRate(entries, day);
      memo.set(key, row === null ? null : row.method === 'deduction' && row.vatPercent !== null ? { method: 'deduction', vatPercent: row.vatPercent } : { method: 'none' });
    }
    out[day] = memo.get(key) ?? null;
  }
  return out;
}

// Whether any of the days has an 8% deduction rate in force while the reduced-rate period (the one table, REDUCED_RATE_PERIODS in @ludy/l10n-vn) does not cover the day (#6639). A warning input only: the rate row is a person's
// confirmation and is never changed by code. A day with no row (null), the method `none` and any other percent are not 8% and never warn.
export function reducedRateOutsideDays(rates: SettlementVatRates): string[] {
  return Object.entries(rates)
    .filter(([day, rate]) => rate !== null && rate.method === 'deduction' && money(rate.vatPercent).equals(8) && !reducedRateApplies(day))
    .map(([day]) => day)
    .sort();
}

// The rates one month's entry needs, from the days of its pieces.
export const vatRatesOfMonth = (ctx: Ctx, entityId: string, month: SettlementMonth, memo?: Map<string, SettlementVatRate | null>): Promise<SettlementVatRates> =>
  resolveVatRates(ctx, entityId, vatDatesOf({ lines: month.lines, date: month.date }), memo);

// Whether `regime` books a refund on its own account (TT99: 521), read from the regime's map; false for a regime with no map (the gate refuses it elsewhere).
export function separateReturnForRegime(regime: string, maps: Readonly<Record<string, MarketplacePostingMap>> = MARKETPLACE_POSTING_MAPS): boolean {
  const map = Object.hasOwn(maps, regime) ? maps[regime] : undefined;
  return map ? map.salesReturn.code !== map.revenue.code : false;
}

// Reads the entity's `legal_entity_books` rows from a per-request cache so multi-settlement and gate reads query each entity at most once.
export async function readBooksRowsCached(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entityId: string,
  booksCache: Map<string, Promise<BooksRow[]>>,
): Promise<BooksRow[]> {
  const cacheKey = `${ctx.orgId}:${entityId}`;
  let rows = booksCache.get(cacheKey);
  if (!rows) {
    rows = entityBooksRows(ctx, entityId).catch((error) => {
      if (booksCache.get(cacheKey) === rows) booksCache.delete(cacheKey);
      throw error;
    });
    booksCache.set(cacheKey, rows);
  }
  return rows;
}

// Reads the entity's accounting regime on `date` from a per-request cache of `legal_entity_books` rows so multi-settlement and gate reads query each entity at most once.
export async function readRegimeCached(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entityId: string,
  date: string,
  booksCache: Map<string, Promise<BooksRow[]>>,
): Promise<string> {
  return booksFromRows(await readBooksRowsCached(ctx, entityId, booksCache), date.slice(0, 10)).regime;
}

// Whether the entity's chart on `date` books a refund on its own account (TT99: 521), sharing a request-scoped `booksCache`.
export async function separateReturnCached(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entityId: string,
  date: string,
  booksCache: Map<string, Promise<BooksRow[]>>,
  maps: Readonly<Record<string, MarketplacePostingMap>> = MARKETPLACE_POSTING_MAPS,
): Promise<boolean> {
  return separateReturnForRegime(await readRegimeCached(ctx, entityId, date, booksCache), maps);
}

// Whether the entity's chart on `date` books a refund on its own account (TT99: 521), read from the regime's map; false for a regime with no map (the gate refuses it elsewhere).
export async function separateReturnOn(ctx: Ctx, entityId: string, date: string, maps: Readonly<Record<string, MarketplacePostingMap>> = MARKETPLACE_POSTING_MAPS): Promise<boolean> {
  return separateReturnForRegime((await booksOn(ctx, entityId, date)).regime, maps);
}

// The months of a settlement a person can be offered, with the months that wait for a VAT rate: a month with a piece whose day has no rate row waits (kept, with its gap); the others are kept only when their
// entry has something to post, which is known with the rates (a month of pieces at different rates can net to zero while 33311 is not). `separateReturn`: the regime's refund account differs from its revenue
// account (TT99), so a refund is its own debit line even at a zero net.
export async function offeredMonths(
  ctx: Ctx,
  entityId: string,
  months: readonly SettlementMonth[],
  separateReturn: boolean,
  memo: Map<string, SettlementVatRate | null> = new Map(),
): Promise<{ months: SettlementMonth[]; gaps: string[]; reducedOutside: string[] }> {
  const kept: SettlementMonth[] = [];
  const gaps: string[] = [];
  // The kept months with an 8% rate on a day outside the reduced-rate period (#6639), a warning beside the offer.
  const reducedOutside: string[] = [];
  for (const m of months) {
    const vatRates = await vatRatesOfMonth(ctx, entityId, m, memo);
    if (Object.values(vatRates).some((rate) => rate === null)) {
      gaps.push(m.month);
      kept.push(m);
      continue;
    }
    const withheld = m.lines.some((l) => /[1-9]/.test(l.taxWithheld ?? '0'));
    if (!entryIsEmpty({ lines: m.lines, date: m.date, vatRates }, separateReturn, withheld)) {
      kept.push(m);
      if (reducedRateOutsideDays(vatRates).length > 0) reducedOutside.push(m.month);
    }
  }
  return { months: kept, gaps, reducedOutside };
}
