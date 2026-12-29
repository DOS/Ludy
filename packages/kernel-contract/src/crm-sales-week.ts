// SPDX-License-Identifier: AGPL-3.0-only
// Dy's weekly sales summary contract (#8181; ADR-0051 decisions 2, 11, and 13; plan docs/plan/vy.md section 5 C5):
// deterministic Monday-to-Sunday figures in Vietnam calendar (`Asia/Ho_Chi_Minh`, UTC+7) shared by:
//   - `crm.mcp.sales_week_summary` (`ludy_sales_week_summary`, scope `ludy.read`, R0)
//   - `crm.sales_week.summary` (browser AI-off "Tuần rồi" block on CRM)
//   - `engage.sales_week_ready` (Monday 07:00 Vietnam time wake, `{ week_start }` only)
//   - `ludy_notes_draft_create` (`kind: 'sales_week'`, figures-checked against the read before saving)
// Every monetary amount is a decimal string per currency (never a JS number). No customer PII or deal titles.
import { z } from 'zod';
import { vietnamDayOf } from './engage-wake.ts';
import { zId } from './schemas.ts';
import { addCalendarDays } from './tax-calendar.ts';

export const SALES_WEEK_CONTACT_SOURCES = [
  'facebook_page',
  'zalo_oa',
  'telegram',
  'email',
  'tiktok_shop',
  'google_business',
  'booking',
  'import',
  'mcp',
  'manual',
] as const;
export type SalesWeekContactSource = (typeof SALES_WEEK_CONTACT_SOURCES)[number];

export const SALES_WEEK_STALE_REASONS = ['no_activity', 'past_close'] as const;
export type SalesWeekStaleReason = (typeof SALES_WEEK_STALE_REASONS)[number];

export const SALES_WEEK_STALE_LIMIT = 5;
// The most recent threads the customer care figures read (the bound the inbox workload digest uses).
export const SALES_WEEK_SUPPORT_THREAD_LIMIT = 2_000;
export const SALES_WEEK_WAKE_HOUR_VN = 7;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_MONEY_RE = /^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

/** True when `day` is a real YYYY-MM-DD calendar date (e.g. rejects 2026-02-30). */
export function isValidCalendarDate(day: string): boolean {
  if (!ISO_DATE_RE.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

/** True when `day` is a real YYYY-MM-DD calendar date falling on Monday (ISO weekday 1). */
export function isValidMonday(day: string): boolean {
  if (!isValidCalendarDate(day)) return false;
  return new Date(`${day}T00:00:00Z`).getUTCDay() === 1;
}

/**
 * Returns Monday (`YYYY-MM-DD`) of the last completed Monday-to-Sunday sales week
 * in Vietnam time (`Asia/Ho_Chi_Minh`, UTC+7).
 */
export function previousCompletedSalesWeekStart(now: Date = new Date()): string {
  const todayVn = vietnamDayOf(now);
  const dow = new Date(`${todayVn}T00:00:00Z`).getUTCDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const daysSinceMonday = (dow + 6) % 7;
  const currentWeekMonday = addCalendarDays(todayVn, -daysSinceMonday);
  return addCalendarDays(currentWeekMonday, -7);
}

/**
 * Exact Monday..Sunday Vietnam-time (`UTC+7`, no DST) boundaries for a sales week.
 * `fromInstant` is Monday 00:00:00+07:00 (inclusive); `toInstant` is next Monday 00:00:00+07:00 (exclusive).
 */
export function salesWeekBounds(weekStart: string): {
  weekStart: string;
  weekEnd: string;
  fromInstant: string;
  toInstant: string;
} {
  if (!isValidMonday(weekStart)) {
    throw new Error(`weekStart must be a valid Monday (YYYY-MM-DD): ${weekStart}`);
  }
  const weekEnd = addCalendarDays(weekStart, 6);
  const nextMonday = addCalendarDays(weekStart, 7);
  return {
    weekStart,
    weekEnd,
    fromInstant: new Date(`${weekStart}T00:00:00+07:00`).toISOString(),
    toInstant: new Date(`${nextMonday}T00:00:00+07:00`).toISOString(),
  };
}

/**
 * True on Monday at or after 07:00 Vietnam time (`Asia/Ho_Chi_Minh`, UTC+7), returning
 * the `weekStart` (Monday YYYY-MM-DD) of the completed previous sales week.
 */
export function isSalesWeekWakeDue(now: Date = new Date()): { due: boolean; weekStart: string } {
  const vn = new Date(now.getTime() + 7 * 3_600_000);
  const dow = vn.getUTCDay(); // 1 = Monday
  const hour = vn.getUTCHours();
  return {
    due: dow === 1 && hour >= SALES_WEEK_WAKE_HOUR_VN,
    weekStart: previousCompletedSalesWeekStart(now),
  };
}

export const zSalesWeekStart = z
  .string()
  .regex(ISO_DATE_RE, 'weekStart must be YYYY-MM-DD (Monday)')
  .refine(isValidMonday, 'weekStart must be a valid Monday (YYYY-MM-DD)');

export const zSalesWeekSummaryInput = z.strictObject({
  weekStart: zSalesWeekStart
    .optional()
    .describe('Monday (YYYY-MM-DD, Vietnam calendar Asia/Ho_Chi_Minh) of the sales week to summarize. Omit for the last completed Monday-to-Sunday week.'),
});
export type SalesWeekSummaryInput = z.input<typeof zSalesWeekSummaryInput>;

const zDecimalMoney = z.string().regex(DECIMAL_MONEY_RE);
const zCurrency = z.string().regex(CURRENCY_RE);

export const zSalesWeekContactSourceCount = z.strictObject({
  source: z.enum(SALES_WEEK_CONTACT_SOURCES),
  count: z.number().int().min(1),
});
export type SalesWeekContactSourceCount = z.infer<typeof zSalesWeekContactSourceCount>;

export const zSalesWeekOpenStage = z.strictObject({
  stageId: zId,
  stageName: z.string().min(1).max(240),
  position: z.number().int().min(0),
  count: z.number().int().min(0),
  valueByCurrency: z.record(zCurrency, zDecimalMoney),
});
export type SalesWeekOpenStage = z.infer<typeof zSalesWeekOpenStage>;

export const zSalesWeekStaleDeal = z.strictObject({
  dealId: zId,
  stageId: zId,
  amount: zDecimalMoney,
  currency: zCurrency,
  reason: z.enum(SALES_WEEK_STALE_REASONS),
  sinceOn: z.string().regex(ISO_DATE_RE),
});
export type SalesWeekStaleDeal = z.infer<typeof zSalesWeekStaleDeal>;

// Customer care in the week (#13654), over the direct and email conversations the caller may read. An inquiry is a customer who
// started waiting: the first message since a person last answered, so three messages in a row are one inquiry. `waiting` is what
// no sent reply has answered yet and nobody has closed; `medianReplyMinutes` is null when nothing was answered;
// `answered` includes replies written in the platform's own inbox, which cannot be told from another tool's automatic ones;
// `partial` is true when the inbox had more recent threads than the read covers, so the counts are a floor.
export const zSalesWeekSupport = z.strictObject({
  inquiries: z.number().int().min(0),
  answered: z.number().int().min(0),
  waiting: z.number().int().min(0),
  medianReplyMinutes: z.number().int().min(0).nullable(),
  partial: z.boolean(),
});
export type SalesWeekSupport = z.infer<typeof zSalesWeekSupport>;

export const zSalesWeekSummary = z.strictObject({
  weekStart: zSalesWeekStart,
  weekEnd: z.string().regex(ISO_DATE_RE),
  baseCurrency: zCurrency.optional(),
  newContacts: z.strictObject({
    total: z.number().int().min(0),
    bySource: z.array(zSalesWeekContactSourceCount),
  }),
  newDeals: z.number().int().min(0),
  quotes: z.strictObject({
    sent: z.number().int().min(0),
    accepted: z.number().int().min(0),
    declined: z.number().int().min(0),
    expired: z.number().int().min(0),
  }),
  orders: z.strictObject({
    count: z.number().int().min(0),
    valueByCurrency: z.record(zCurrency, zDecimalMoney),
  }),
  deliveries: z.strictObject({
    delivered: z.number().int().min(0),
    failed: z.number().int().min(0),
  }),
  support: zSalesWeekSupport,
  openDealsByStage: z.array(zSalesWeekOpenStage),
  staleDeals: z.array(zSalesWeekStaleDeal).max(SALES_WEEK_STALE_LIMIT),
  figures: z.array(z.string()),
  tainted: z.literal(true),
});
export type SalesWeekSummary = z.infer<typeof zSalesWeekSummary>;
