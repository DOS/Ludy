// SPDX-License-Identifier: AGPL-3.0-only
// The deal board's pure part (#2226): where a card sits once it is dropped, before the server answers.
import { CURRENCY_MINOR_UNITS, vietnamToday, type Board, type BoardColumn, type Deal, type SavedViewSort } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import type { DealColumnCalcMode } from './deal-display-prefs.ts';
import { EMPTY_DEAL_FILTER, type DealFilterState } from './deal-filter.ts';
import { parseMoneyInput } from './money-input.ts';

// The five ways to look at deals (#3647, #10328, #11029, #12304). `?tab=` keeps the active view through a reload, Home links to `?tab=next`, `?tab=renewals` opens recurring retainers, and `?tab=analytics` (legacy `?tab=reports`) opens the dedicated Deals Analytics & Forecast tab.
// It is read and written on the address directly: `tab` is a param of other screens too, with other values, which the router's typed search cannot hold at once.
export const DEAL_VIEWS = ['board', 'list', 'hot_leads', 'next', 'renewals', 'promos', 'referrals', 'packs', 'pricing', 'analytics'] as const;
export type DealView = (typeof DEAL_VIEWS)[number];
export type DealOverviewView = Exclude<DealView, 'analytics'>;
export type DealTopTab = 'overview' | 'analytics';
export const isDealView = (value: unknown): value is DealView => DEAL_VIEWS.some((v) => v === value);

// Normalizes `?tab=` values, aliasing legacy `?tab=reports` to `analytics` (#11029).
export function normalizeDealView(value: unknown): DealView | undefined {
  if (value === 'reports') return 'analytics';
  return isDealView(value) ? value : undefined;
}

export const dealTopTabOf = (view: DealView): DealTopTab => (view === 'analytics' ? 'analytics' : 'overview');

// The view the address names, if it names one.
export function readDealView(search: string): DealView | undefined {
  return normalizeDealView(new URLSearchParams(search).get('tab'));
}

// The address with the view set, everything else of it kept.
export function withDealView(search: string, view: DealView): string {
  const params = new URLSearchParams(search);
  params.set('tab', view);
  return `?${params.toString()}`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Deep link params (`?deal=` and optional `?quote=`) passed from contact attention cards (#4993).
export function readDealTarget(search: string): { dealId: string; quoteId: string | null } | null {
  const params = new URLSearchParams(search);
  const deal = params.get('deal');
  if (!deal || !UUID_PATTERN.test(deal)) return null;
  const quote = params.get('quote');
  return { dealId: deal.toLowerCase(), quoteId: quote && UUID_PATTERN.test(quote) ? quote.toLowerCase() : null };
}

// An open deal past its expected close, by the calendar day in Vietnam (#3649): between 00:00 and 07:00 there the UTC date is still yesterday's, and a flag a day late is a deal nobody chased.
export const isDealOverdue = (deal: Pick<Deal, 'stageKind' | 'expectedClose'>, today: string = vietnamToday()): boolean => deal.stageKind === 'open' && deal.expectedClose !== null && deal.expectedClose < today;

const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

function parseLocalDateUtcMs(date: string): number | null {
  const match = LOCAL_DATE_RE.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) return null;
  return ms;
}

// Signed calendar-day delta between `expectedClose` and Vietnam today (`> 0` days left, `0` today, `< 0` days overdue).
export function dealCloseDeltaDays(expectedClose: string | null, today: string = vietnamToday()): number | null {
  if (!expectedClose) return null;
  const closeMs = parseLocalDateUtcMs(expectedClose);
  const todayMs = parseLocalDateUtcMs(today);
  if (closeMs === null || todayMs === null) return null;
  return Math.round((closeMs - todayMs) / MS_PER_DAY);
}

// No deal on the board and no filter in use: five empty columns, which the screen replaces with the one action (#3647). A deal closed more than 30 days ago is not on the board.
export const isEmptyBoard = (board: Board | undefined): boolean => board !== undefined && board.columns.length > 0 && board.columns.every((c) => c.count === 0 && c.cards.length === 0);

// Minor-unit decimal scale for an ISO 4217 currency code, capped at 2 to match NUMERIC(20, 2) deal storage
// (0 for VND/JPY/KRW, 2 for USD/EUR/SGD and 3-decimal currencies).
export function dealCurrencyScale(currency = 'VND'): number {
  return Math.min(CURRENCY_MINOR_UNITS[currency.toUpperCase()] ?? 2, 2);
}

// Normalizes user-typed deal amounts (supporting both grouped integers and decimal amounts) into a canonical decimal string.
export function parseDealAmountInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '0';
  return parseMoneyInput(trimmed) ?? trimmed;
}

// The weighted forecast of one open column (#9551, #11193): what its base-currency deals add up to times the stage's
// win probability, rounded to the currency's minor units. A closed column forecasts nothing: Won is already revenue,
// Lost never will be. decimal.js, never a JS number.
export function columnForecast(column: Pick<BoardColumn, 'stage' | 'total'>, currency = 'VND'): string {
  if (column.stage.kind !== 'open') return '0';
  return money(column.total)
    .times(column.stage.winProbability)
    .dividedBy(100)
    .toDecimalPlaces(dealCurrencyScale(currency))
    .toFixed();
}

// The board's weighted forecast (#9551, #11193): the open columns' forecasts added up in the board's base currency.
export function boardForecast(board: Board): string {
  const currency = board.currency ?? 'VND';
  return board.columns.reduce((acc, column) => acc.plus(columnForecast(column, currency)), money(0)).toFixed();
}

// Average deal size in a column (#11028, #11193): computed via decimal.js over base-currency deals only, rounded to the
// currency's minor units, with safe 0-deal handling.
export function columnAverage(
  column: Pick<BoardColumn, 'count' | 'total' | 'otherCurrencyCount'>,
  currency = 'VND',
): string {
  const baseCount = Math.max(0, column.count - (column.otherCurrencyCount ?? 0));
  if (baseCount <= 0) return '0';
  return money(column.total).dividedBy(baseCount).toDecimalPlaces(dealCurrencyScale(currency)).toFixed();
}

// Selected per-column Calculate value (#11028, #11193): decimal string for monetary modes, whole-count string for `count`.
export function columnCalcValue(
  column: Pick<BoardColumn, 'stage' | 'count' | 'total' | 'otherCurrencyCount'>,
  mode: DealColumnCalcMode,
  currency = 'VND',
): string {
  switch (mode) {
    case 'total':
      return money(column.total).toFixed();
    case 'weighted':
      return columnForecast(column, currency);
    case 'count':
      return String(Math.max(0, Math.trunc(column.count)));
    case 'average':
      return columnAverage(column, currency);
  }
}

function compareIsoTimestamp(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) {
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

// Within-column Board sorting (#11028): uses Decimal comparison for `amount`, NULLS LAST for `expected_close`,
// and deterministic `id` ASC tie-breaker matching the server's `sortTerms`. Returns input untouched when unsorted.
export function sortBoardCards(cards: readonly Deal[], sort: SavedViewSort | null | undefined): readonly Deal[] {
  if (!sort || cards.length <= 1) return cards;
  const dir = sort.dir === 'desc' ? -1 : 1;
  const supported =
    sort.field === 'amount' ||
    sort.field === 'expected_close' ||
    sort.field === 'created' ||
    sort.field === 'updated' ||
    sort.field === 'name';
  if (!supported) return cards;

  return [...cards].sort((a, b) => {
    let cmp = 0;
    switch (sort.field) {
      case 'amount':
        cmp = money(a.amount).comparedTo(money(b.amount)) * dir;
        break;
      case 'expected_close': {
        if (a.expectedClose === null && b.expectedClose === null) cmp = 0;
        else if (a.expectedClose === null) return 1;
        else if (b.expectedClose === null) return -1;
        else cmp = (a.expectedClose < b.expectedClose ? -1 : a.expectedClose > b.expectedClose ? 1 : 0) * dir;
        break;
      }
      case 'created':
        cmp = compareIsoTimestamp(a.createdAt, b.createdAt) * dir;
        break;
      case 'updated':
        cmp = compareIsoTimestamp(a.updatedAt, b.updatedAt) * dir;
        break;
      case 'name':
        cmp = a.title.localeCompare(b.title, 'vi') * dir;
        break;
    }
    if (cmp !== 0) return cmp;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export interface Drop {
  stageId: string;
  // The card the dragged one lands before; null at the end of the column.
  beforeDealId: string | null;
}

// The board as it will be once `deal` sits where `drop` says: the card leaves its column and enters the other at its
// place. Counts and totals are the server's, so they are left as they are until the answer refreshes them.
export function moveCard(board: Board, deal: Deal, drop: Drop): Board {
  const target = board.columns.find((c) => c.stage.id === drop.stageId);
  if (!target) return board;
  const moved: Deal = { ...deal, stageId: target.stage.id, stageKind: target.stage.kind };
  return {
    ...board,
    columns: board.columns.map((c) => {
      const cards = c.cards.filter((x) => x.id !== deal.id);
      if (c.stage.id !== target.stage.id) return { ...c, cards };
      const at = drop.beforeDealId ? cards.findIndex((x) => x.id === drop.beforeDealId) : -1;
      cards.splice(at < 0 ? cards.length : at, 0, moved);
      return { ...c, cards };
    }),
  };
}

// What "Xem tất cả" in a closed column shows (docs/plan/crm.md section 6, "Won and Lost show the last 30 days, with a link
// to the list for all"): the list of the deals of that status of every date. The rest of the bar is cleared, so no other
// condition (a stage, an owner, a search) leaves a closed deal out of "all".
export function showAllClosed(kind: 'won' | 'lost'): DealFilterState {
  return { ...EMPTY_DEAL_FILTER, rest: [], status: kind };
}
