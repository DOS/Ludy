// SPDX-License-Identifier: AGPL-3.0-only
// The "Báo giá" tab of the Reports screen (#2699, #11194, docs/plan/crm-quotes.md step Q6): crm.quote.report (every role reads) counts the org's quotes by status and sums
// their totals over the last 30, 90 or 365 days (by the day each quote was made) or ever. Read only, counts and decimal strings, no customer, number or text; the
// member sees what row-level security shows them, which is every quote of the org. `sent` is the quotes that left draft and were not replaced by a revision.
// Never sums mixed currencies: SQL groups by (q.currency, q.status), returning per-currency buckets in `byCurrency` and marking `mixedCurrencies: true` when >1 currency exists.
import { sql } from 'kysely';
import { QUOTE_STATUSES, zQuoteReportQuery, type QuoteReport, type QuoteReportCurrencyGroup, type QuoteStatus } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money } from '@ludy/l10n-vn';
import { defineQuery } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DEFAULT_DAYS = 90;
const SENT_STATUSES: readonly QuoteStatus[] = ['sent', 'accepted', 'declined'];

export const quoteReport = defineQuery({
  name: 'crm.quote.report',
  input: zQuoteReportQuery,
  access: ALL,
  handler: async (ctx, input): Promise<QuoteReport> => {
    const days = input.days === undefined ? DEFAULT_DAYS : input.days;
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('base_currency')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const orgCurrency = tenant?.base_currency ?? 'VND';

    const { rows } = await sql<{ currency: string; status: QuoteStatus; n: number; total: string }>`
      SELECT q.currency, q.status, pg_catalog.count(*)::int AS n, coalesce(pg_catalog.sum(q.total), 0)::text AS total
      FROM ludy_crm.quote q
      WHERE q.org_id = ${ctx.orgId}::uuid
        AND (${days}::int IS NULL OR q.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int))
      GROUP BY q.currency, q.status`.execute(ctx.trx);

    const currencySet = new Set(rows.map((r) => r.currency));
    const orderedCurrencies = [...currencySet].sort((a, b) => (a === orgCurrency ? -1 : b === orgCurrency ? 1 : a.localeCompare(b)));

    const byCurrency: QuoteReportCurrencyGroup[] = orderedCurrencies.map((currency) => {
      const groupRows = rows.filter((r) => r.currency === currency);
      const groupByStatus = QUOTE_STATUSES.map((status) => {
        const row = groupRows.find((r) => r.status === status);
        return { status, count: row?.n ?? 0, total: money(row?.total ?? '0').toFixed() };
      });
      const sentRows = groupByStatus.filter((s) => SENT_STATUSES.includes(s.status));
      return {
        currency,
        sent: {
          count: sentRows.reduce((n, s) => n + s.count, 0),
          total: sentRows.reduce((t, s) => t.plus(s.total), money(0)).toFixed(),
        },
        byStatus: groupByStatus,
      };
    });

    const mixedCurrencies = orderedCurrencies.length > 1;
    const primaryCurrency = orderedCurrencies.length === 1 ? (orderedCurrencies[0] ?? orgCurrency) : orgCurrency;
    const primaryGroup = byCurrency.find((g) => g.currency === primaryCurrency);

    // When only one currency is present, top-level totals reflect that currency.
    // When multiple currencies exist, never sum totals across currencies: top-level counts cover all quotes,
    // while top-level totals are scoped to the org's base currency (or '0' if none) and full per-currency totals live in `byCurrency`.
    const byStatus = QUOTE_STATUSES.map((status) => {
      const totalCount = rows.filter((r) => r.status === status).reduce((n, r) => n + r.n, 0);
      const scopedTotal = primaryGroup?.byStatus.find((s) => s.status === status)?.total ?? '0';
      return { status, count: totalCount, total: scopedTotal };
    });
    const sentCount = byStatus.filter((s) => SENT_STATUSES.includes(s.status)).reduce((n, s) => n + s.count, 0);
    const sentTotal = primaryGroup?.sent.total ?? '0';

    return {
      days,
      currency: mixedCurrencies ? null : primaryCurrency,
      mixedCurrencies,
      sent: { count: sentCount, total: sentTotal },
      byStatus,
      byCurrency,
    };
  },
});
