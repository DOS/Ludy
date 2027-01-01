// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic weekly sales summary for Dy's weekly sales note and the AI-off CRM "Tuần rồi" block (#8181;
// ADR-0051 decisions 2, 11, and 13; plan docs/plan/vy.md section 5 C5):
//   - `crm.mcp.sales_week_summary` (`ludy_sales_week_summary`, scope `ludy.read`, R0): MCP read for company grants
//     and member-bound grants (member-bound grants read strictly what their member may read under RLS).
//   - `crm.sales_week.summary`: browser read for the AI-off CRM "Tuần rồi" block (same bounded SQL query set).
//
// Figures computed for Monday..Sunday in Vietnam calendar (`Asia/Ho_Chi_Minh`, UTC+7) in one bounded query set:
//   1. New contacts by source (canonical non-duplicate, non-erased parties; messaging attribution respects RLS on
//      `ludy_kernel.conversation`, and booking attribution respects member host scope for non-owner/admin callers).
//   2. New deals created in the week.
//   3. Quotes sent, accepted, declined, and expired in the week (matching CRM Quotes screen definitions).
//   4. Confirmed sales order count and total value as decimal strings per currency (never JS numbers for money).
//   5. Non-reversed deliveries recorded in the week and failed shipments in the week.
//   6. Customer care: inquiries that started in the week, how many a person answered, the median minutes to that answer,
//      and how many still wait (direct and email conversations the caller may read under RLS; counts only, #13654).
//   7. Current open deals grouped by pipeline stage (count + decimal money per currency) and the 5 largest stale
//      open deals (IDs, stageId, decimal amount, currency, closed reason enum, and sinceOn date only; zero PII).
import { sql } from 'kysely';
import {
  SALES_WEEK_CONTACT_SOURCES,
  SALES_WEEK_STALE_LIMIT,
  SALES_WEEK_SUPPORT_THREAD_LIMIT,
  plainLine,
  previousCompletedSalesWeekStart,
  salesWeekBounds,
  vietnamDayOf,
  vietnamToday,
  zSalesWeekSummary,
  zSalesWeekSummaryInput,
  type SalesWeekContactSource,
  type SalesWeekOpenStage,
  type SalesWeekStaleDeal,
  type SalesWeekSummary,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { staleDays } from './next-steps.ts';
import { DEFAULT_CRM_CURRENCY } from './org-currency.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DAY_MS = 86_400_000;
const STAGE_NAME_MAX = 120;
const SOURCE_ORDER = new Map<SalesWeekContactSource, number>(SALES_WEEK_CONTACT_SOURCES.map((source, index) => [source, index]));
const KNOWN_CHANNELS = new Set<string>(['facebook_page', 'zalo_oa', 'telegram', 'email', 'tiktok_shop', 'google_business']);
const FAILED_SHIPMENT_STATUSES = ['delivery_failed', 'returned', 'returning', 'lost', 'failed'] as const;

function canonicalMoney(raw: string): string {
  const d = money(raw);
  if (d.isZero()) return '0';
  const fixed = d.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

function canonicalFigure(value: string | number): string | null {
  try {
    const raw = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value.trim();
    if (raw === '' || !/^-?\d+(\.\d+)?$/.test(raw)) return null;
    const d = new Decimal(raw);
    if (!d.isFinite()) return null;
    if (d.isZero()) return '0';
    const fixed = d.toFixed();
    return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  } catch {
    return null;
  }
}

function dayOf(value: Date | string): string {
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

/** Collects every authoritative numeric figure from a weekly sales summary for deterministic draft checking. */
export function collectSalesWeekFigures(summary: Omit<SalesWeekSummary, 'figures' | 'tainted'>): string[] {
  const out = new Set<string>();
  const add = (value: string | number) => {
    const c = canonicalFigure(value);
    if (c !== null) out.add(c);
  };

  add(summary.newContacts.total);
  for (const s of summary.newContacts.bySource) add(s.count);
  add(summary.newDeals);
  add(summary.quotes.sent);
  add(summary.quotes.accepted);
  add(summary.quotes.declined);
  add(summary.quotes.expired);
  add(summary.orders.count);
  for (const total of Object.values(summary.orders.valueByCurrency)) add(total);
  add(summary.deliveries.delivered);
  add(summary.deliveries.failed);
  // Customer care is left out on purpose: the draft check reads `support` itself, so '95 minutes' never lets '95 orders' pass.

  let openTotalCount = 0;
  const openTotalsByCurrency = new Map<string, ReturnType<typeof money>>();
  for (const stage of summary.openDealsByStage) {
    add(stage.count);
    openTotalCount += stage.count;
    for (const [currency, total] of Object.entries(stage.valueByCurrency)) {
      add(total);
      const prev = openTotalsByCurrency.get(currency) ?? money('0');
      openTotalsByCurrency.set(currency, prev.plus(money(total)));
    }
  }
  add(openTotalCount);
  for (const total of openTotalsByCurrency.values()) add(canonicalMoney(total.toFixed()));

  add(summary.staleDeals.length);
  for (const deal of summary.staleDeals) add(deal.amount);

  return [...out].sort();
}

function normalizeSource(raw: string): SalesWeekContactSource {
  if (KNOWN_CHANNELS.has(raw)) return raw as SalesWeekContactSource;
  if (raw === 'booking' || raw === 'import' || raw === 'mcp') return raw;
  return 'manual';
}

export async function loadSalesWeekSummary(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  input: { weekStart?: string | undefined },
  now: Date = new Date(),
): Promise<SalesWeekSummary> {
  const weekStart = input.weekStart ?? previousCompletedSalesWeekStart(now);
  let bounds: ReturnType<typeof salesWeekBounds>;
  try {
    bounds = salesWeekBounds(weekStart);
  } catch {
    throw new DomainError('INVALID_WEEK_START', 422, 'Ngày bắt đầu tuần phải là thứ Hai hợp lệ (YYYY-MM-DD)');
  }
  const { weekEnd, fromInstant, toInstant } = bounds;
  const today = vietnamToday(now);
  const isViewer = ctx.actor.type === 'user' && ctx.role === 'viewer';
  const restrictBookingsToHost =
    ctx.actor.type === 'user' &&
    (ctx.role !== 'owner' && ctx.role !== 'admin');
  const callerUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;

  // Query 1: New canonical (non-duplicate, non-erased) contacts created in the week, attributed by source.
  // `ludy_kernel.conversation` RLS enforces member channel scope automatically in member-bound MCP and user contexts.
  const contactSourceRows = await sql<{ source: string; n: number }>`
    WITH new_parties AS (
      SELECT p.id, p.actor_origin
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        AND p.created_at >= ${fromInstant}::timestamptz
        AND p.created_at < ${toInstant}::timestamptz
    ),
    attributed AS (
      SELECT
        np.id,
        COALESCE(
          (
            SELECT cc.provider
            FROM ludy_kernel.conversation c
            JOIN ludy_kernel.channel_connection cc
              ON cc.org_id = c.org_id
             AND cc.id = c.channel_connection_id
            LEFT JOIN ludy_kernel.conversation_identity ci
              ON ci.org_id = c.org_id
             AND ci.id = c.identity_id
            WHERE c.org_id = ${ctx.orgId}::uuid
              AND (c.party_id = np.id OR ci.party_id = np.id)
            ORDER BY c.opened_at ASC, c.id ASC
            LIMIT 1
          ),
          CASE
            WHEN NOT ${isViewer}::boolean AND EXISTS (
              SELECT 1
              FROM ludy_crm.booking b
              JOIN ludy_crm.event_type e
                ON e.org_id = b.org_id
               AND e.id = b.event_type_id
              LEFT JOIN ludy_kernel.calendar_event ev
                ON ev.org_id = b.org_id
               AND ev.id = b.calendar_event_id
              WHERE b.org_id = ${ctx.orgId}::uuid
                AND b.party_id = np.id
                AND b.party_unverified = false
                AND b.status IN ('confirmed', 'cancelled', 'no_show')
                AND (
                  NOT ${restrictBookingsToHost}::boolean
                  OR (
                    ${callerUserId}::uuid IS NOT NULL
                    AND (
                      e.host_user_id = ${callerUserId}::uuid
                      OR ev.user_id = ${callerUserId}::uuid
                      OR EXISTS (
                        SELECT 1
                        FROM ludy_kernel.calendar_event h
                        WHERE h.org_id = b.org_id
                          AND h.id = ANY (b.hold_event_ids)
                          AND h.user_id = ${callerUserId}::uuid
                      )
                    )
                  )
                )
            ) THEN 'booking'
            WHEN EXISTS (
              SELECT 1
              FROM ludy_kernel.activity a
              WHERE a.org_id = ${ctx.orgId}::uuid
                AND a.record_type = 'kernel.party'
                AND a.record_id = np.id
                AND a.kind = 'party.imported'
            ) THEN 'import'
            WHEN np.actor_origin = 'mcp' THEN 'mcp'
            ELSE 'manual'
          END
        ) AS source
      FROM new_parties np
    )
    SELECT source, pg_catalog.count(*)::int AS n
    FROM attributed
    GROUP BY source
  `.execute(ctx.trx);

  const sourceCounts = new Map<SalesWeekContactSource, number>();
  let newContactsTotal = 0;
  for (const row of contactSourceRows.rows) {
    const src = normalizeSource(row.source);
    sourceCounts.set(src, (sourceCounts.get(src) ?? 0) + row.n);
    newContactsTotal += row.n;
  }
  const bySource = [...sourceCounts.entries()]
    .filter(([, count]) => count > 0)
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => (SOURCE_ORDER.get(a.source) ?? 99) - (SOURCE_ORDER.get(b.source) ?? 99));

  // Query 2: New deals, quote counts, and delivery/failed-delivery counts in one bounded SQL statement.
  const activityRow = (
    await sql<{
      new_deals: number;
      quotes_sent: number;
      quotes_accepted: number;
      quotes_declined: number;
      quotes_expired: number;
      deliveries_done: number;
      deliveries_failed: number;
      base_currency: string | null;
    }>`
      SELECT
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_crm.deal d
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.created_at >= ${fromInstant}::timestamptz
            AND d.created_at < ${toInstant}::timestamptz
        ) AS new_deals,
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_crm.quote q
          WHERE q.org_id = ${ctx.orgId}::uuid
            AND q.sent_at >= ${fromInstant}::timestamptz
            AND q.sent_at < ${toInstant}::timestamptz
        ) AS quotes_sent,
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_crm.quote q
          WHERE q.org_id = ${ctx.orgId}::uuid
            AND q.status = 'accepted'
            AND q.decided_at >= ${fromInstant}::timestamptz
            AND q.decided_at < ${toInstant}::timestamptz
        ) AS quotes_accepted,
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_crm.quote q
          WHERE q.org_id = ${ctx.orgId}::uuid
            AND q.status = 'declined'
            AND q.decided_at >= ${fromInstant}::timestamptz
            AND q.decided_at < ${toInstant}::timestamptz
        ) AS quotes_declined,
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_crm.quote q
          WHERE q.org_id = ${ctx.orgId}::uuid
            AND q.status = 'sent'
            AND q.valid_until >= ${weekStart}::date
            AND q.valid_until <= ${weekEnd}::date
            AND q.valid_until < ${today}::date
        ) AS quotes_expired,
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_crm.sales_order_delivery d
          LEFT JOIN ludy_crm.sales_order_delivery rev
            ON rev.org_id = d.org_id
           AND rev.reverses_id = d.id
           AND rev.kind = 'reversal'
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.kind = 'delivery'
            AND rev.id IS NULL
            AND d.delivered_on >= ${weekStart}::date
            AND d.delivered_on <= ${weekEnd}::date
        ) AS deliveries_done,
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_crm.sales_order_shipment sh
          WHERE sh.org_id = ${ctx.orgId}::uuid
            AND sh.status = ANY(${FAILED_SHIPMENT_STATUSES}::text[])
            AND COALESCE(sh.status_at, sh.created_at) >= ${fromInstant}::timestamptz
            AND COALESCE(sh.status_at, sh.created_at) < ${toInstant}::timestamptz
        ) AS deliveries_failed,
        (
          SELECT t.base_currency
          FROM ludy_kernel.tenant t
          WHERE t.org_id = ${ctx.orgId}::uuid
        ) AS base_currency
    `.execute(ctx.trx)
  ).rows[0];

  const baseCurrency = activityRow?.base_currency ?? DEFAULT_CRM_CURRENCY;

  // Query 3: Confirmed sales orders in the week, count + decimal total grouped by order currency.
  const orderRows = await sql<{ currency: string | null; n: number; total: string }>`
    SELECT
      o.currency,
      pg_catalog.count(*)::int AS n,
      COALESCE(pg_catalog.sum(o.total), 0)::text AS total
    FROM ludy_crm.sales_order o
    WHERE o.org_id = ${ctx.orgId}::uuid
      AND o.status = 'confirmed'
      AND o.total > 0
      AND o.order_date >= ${weekStart}::date
      AND o.order_date <= ${weekEnd}::date
    GROUP BY o.currency
    HAVING pg_catalog.count(*) > 0
    ORDER BY o.currency ASC
  `.execute(ctx.trx);

  let ordersCount = 0;
  const orderValueByCurrency: Record<string, string> = {};
  for (const row of orderRows.rows) {
    ordersCount += row.n;
    const cur = row.currency ?? baseCurrency;
    const prev = orderValueByCurrency[cur] !== undefined ? money(orderValueByCurrency[cur]) : money('0');
    orderValueByCurrency[cur] = canonicalMoney(prev.plus(money(row.total)).toFixed());
  }

  // Query 4: Open deals grouped by pipeline stage and currency (current pipeline snapshot).
  const openStageRows = await sql<{
    stage_id: string;
    stage_name: string;
    position: number;
    currency: string | null;
    n: number;
    total: string;
  }>`
    SELECT
      s.id AS stage_id,
      s.name AS stage_name,
      s.position,
      d.currency,
      pg_catalog.count(d.id)::int AS n,
      COALESCE(pg_catalog.sum(d.amount), 0)::text AS total
    FROM ludy_crm.pipeline_stage s
    JOIN ludy_crm.pipeline p
      ON p.org_id = s.org_id
     AND p.id = s.pipeline_id
    LEFT JOIN ludy_crm.deal d
      ON d.org_id = s.org_id
     AND d.stage_id = s.id
     AND d.closed_at IS NULL
    WHERE s.org_id = ${ctx.orgId}::uuid
      AND s.kind = 'open'
      AND (p.archived_at IS NULL OR d.id IS NOT NULL)
    GROUP BY p.archived_at, p.position, s.id, s.name, s.position, d.currency
    ORDER BY (p.archived_at IS NOT NULL) ASC, p.position ASC, s.position ASC, s.id ASC, d.currency ASC
  `.execute(ctx.trx);

  const stageMap = new Map<string, SalesWeekOpenStage>();
  for (const row of openStageRows.rows) {
    let entry = stageMap.get(row.stage_id);
    if (!entry) {
      entry = {
        stageId: row.stage_id,
        stageName: plainLine(row.stage_name, STAGE_NAME_MAX) || row.stage_id,
        position: row.position,
        count: 0,
        valueByCurrency: {},
      };
      stageMap.set(row.stage_id, entry);
    }
    if (row.n > 0) {
      entry.count += row.n;
      const cur = row.currency ?? baseCurrency;
      const prev = entry.valueByCurrency[cur] !== undefined ? money(entry.valueByCurrency[cur]) : money('0');
      entry.valueByCurrency[cur] = canonicalMoney(prev.plus(money(row.total)).toFixed());
    }
  }
  const openDealsByStage = [...stageMap.values()];

  // Query 5 + 6: Stale days setting + top 5 largest stale open deals (IDs and figures only; zero PII).
  const { staleDays: days } = await staleDays(ctx);
  const quietSince = new Date(now.getTime() - days * DAY_MS).toISOString();
  const staleRows = await sql<{
    deal_id: string;
    stage_id: string;
    amount: string;
    currency: string;
    expected_close: Date | string | null;
    updated_at: Date | string;
  }>`
    SELECT
      d.id AS deal_id,
      d.stage_id,
      d.amount::text AS amount,
      COALESCE(d.currency, ${baseCurrency}) AS currency,
      d.expected_close,
      d.updated_at
    FROM ludy_crm.deal d
    INNER JOIN ludy_crm.pipeline_stage s
      ON s.org_id = d.org_id
     AND s.id = d.stage_id
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND s.kind = 'open'
      AND d.closed_at IS NULL
      AND (d.expected_close < ${today}::date OR d.updated_at <= ${quietSince}::timestamptz)
    ORDER BY d.amount DESC, d.id ASC
    LIMIT ${SALES_WEEK_STALE_LIMIT}
  `.execute(ctx.trx);

  const staleDeals: SalesWeekStaleDeal[] = staleRows.rows.map((r) => {
    const overdue = r.expected_close !== null && dayOf(r.expected_close) < today;
    return {
      dealId: r.deal_id,
      stageId: r.stage_id,
      amount: canonicalMoney(r.amount),
      currency: r.currency,
      reason: overdue ? 'past_close' : 'no_activity',
      sinceOn: overdue && r.expected_close !== null ? dayOf(r.expected_close) : vietnamDayOf(new Date(r.updated_at)),
    };
  });

  // Query 7: Customer care. An inquiry is a customer message with no customer message between it and the last answer of a person
  // (by seq, the order the inbox uses). Only a reply that was sent answers: an automatic, queued or failed one does not. A message
  // the customer removed, the org hid or a bot wrote does not wait. A reply the platform
  // echoes back counts, even one another tool sent by itself, as the echo does not say who wrote it. Times are the platform's (sent_at), but an email's is its
  // arrival, because its Date header is the sender's clock; a reply dated before the message does not answer it.
  // A resent reply keeps its first attempt's time, so it counts as an answer but not in the median.
  // Bounded to the newest SALES_WEEK_SUPPORT_THREAD_LIMIT threads (conversation_recent_idx), as every row passes row security;
  // `partial` says when the bound was met. RLS on both tables limits a member to the channels they may read.
  const supportRow = (
    await sql<{ inquiries: number; answered: number; waiting: number; median_reply_minutes: number | null; threads: number }>`
      WITH recent AS MATERIALIZED (
        SELECT c.id, c.kind, c.status, c.intent
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.kind IN ('direct', 'email')
          AND c.last_message_at >= ${fromInstant}::timestamptz
        ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC
        LIMIT ${SALES_WEEK_SUPPORT_THREAD_LIMIT}
      )
      SELECT
        pg_catalog.count(*)::int AS inquiries,
        pg_catalog.count(a.sent_at)::int AS answered,
        (pg_catalog.count(*) FILTER (WHERE a.sent_at IS NULL AND r.status <> 'resolved'))::int AS waiting,
        pg_catalog.round(
          pg_catalog.percentile_cont(0.5::double precision) WITHIN GROUP (
            ORDER BY EXTRACT(EPOCH FROM (a.sent_at - m.at))::double precision / 60
          ) FILTER (WHERE a.sent_at IS NOT NULL AND a.send_attempt <= 1)
        )::int AS median_reply_minutes,
        (SELECT pg_catalog.count(*)::int FROM recent) AS threads
      FROM recent r
      -- Two branches, so a chat's week is a range on conversation_message_recent_idx (org_id, conversation_id, sent_at)
      -- and an email's week is a range on conversation_message_inbound_received_idx (org_id, conversation_id, received_at).
      CROSS JOIN LATERAL (
        SELECT d.org_id, d.conversation_id, d.seq, d.sent_at AS at
        FROM ludy_kernel.conversation_message d
        WHERE r.kind = 'direct'
          AND d.org_id = ${ctx.orgId}::uuid
          AND d.conversation_id = r.id
          AND d.sent_at >= ${fromInstant}::timestamptz
          AND d.sent_at < ${toInstant}::timestamptz
          AND d.direction = 'in'
          AND NOT d.from_bot
          AND d.platform_removed_at IS NULL
          AND d.hidden_at IS NULL
        UNION ALL
        SELECT e.org_id, e.conversation_id, e.seq, e.received_at AS at
        FROM ludy_kernel.conversation_message e
        WHERE r.kind = 'email'
          AND e.org_id = ${ctx.orgId}::uuid
          AND e.conversation_id = r.id
          AND e.received_at >= ${fromInstant}::timestamptz
          AND e.received_at < ${toInstant}::timestamptz
          AND e.direction = 'in'
          AND NOT e.from_bot
          AND e.platform_removed_at IS NULL
          AND e.hidden_at IS NULL
      ) m
      -- Order turns by effective time (at, seq) with separate top-1 inbound/outbound branches.
      -- Direct messages and outbound email replies use conversation_message_recent_idx (sent_at);
      -- inbound email turns use conversation_message_inbound_received_idx (received_at, seq) WHERE direction = 'in' (#13725).
      LEFT JOIN LATERAL (
        SELECT sub.direction
        FROM (
          (
            SELECT p.direction, p.sent_at AS at, p.seq
            FROM ludy_kernel.conversation_message p
            WHERE r.kind = 'direct'
              AND p.org_id = m.org_id
              AND p.conversation_id = m.conversation_id
              AND (p.sent_at, p.seq) < (m.at, m.seq)
              AND (
                (p.direction = 'in' AND NOT p.from_bot AND p.platform_removed_at IS NULL AND p.hidden_at IS NULL)
                OR (p.direction = 'out' AND NOT p.is_auto_reply AND p.send_state = 'sent')
              )
            ORDER BY p.sent_at DESC, p.seq DESC
            LIMIT 1
          )
          UNION ALL
          (
            SELECT p.direction, p.received_at AS at, p.seq
            FROM ludy_kernel.conversation_message p
            WHERE r.kind = 'email'
              AND p.org_id = m.org_id
              AND p.conversation_id = m.conversation_id
              AND p.direction = 'in'
              AND NOT p.from_bot
              AND p.platform_removed_at IS NULL
              AND p.hidden_at IS NULL
              AND (p.received_at, p.seq) < (m.at, m.seq)
            ORDER BY p.received_at DESC, p.seq DESC
            LIMIT 1
          )
          UNION ALL
          (
            SELECT p.direction, p.sent_at AS at, p.seq
            FROM ludy_kernel.conversation_message p
            WHERE r.kind = 'email'
              AND p.org_id = m.org_id
              AND p.conversation_id = m.conversation_id
              AND p.direction = 'out'
              AND NOT p.is_auto_reply
              AND p.send_state = 'sent'
              AND (p.sent_at, p.seq) < (m.at, m.seq)
            ORDER BY p.sent_at DESC, p.seq DESC
            LIMIT 1
          )
        ) sub
        ORDER BY sub.at DESC, sub.seq DESC
        LIMIT 1
      ) prev ON true
      LEFT JOIN LATERAL (
        SELECT o.sent_at, o.send_attempt
        FROM ludy_kernel.conversation_message o
        WHERE o.org_id = m.org_id
          AND o.conversation_id = m.conversation_id
          AND o.direction = 'out'
          AND NOT o.is_auto_reply
          AND o.send_state = 'sent'
          AND (o.sent_at, o.seq) > (m.at, m.seq)
        ORDER BY o.sent_at ASC, o.seq ASC
        LIMIT 1
      ) a ON true
      WHERE r.intent IS DISTINCT FROM 'spam'
        AND prev.direction IS DISTINCT FROM 'in'
    `.execute(ctx.trx)
  ).rows[0];

  const base: Omit<SalesWeekSummary, 'figures' | 'tainted'> = {
    weekStart,
    weekEnd,
    baseCurrency,
    newContacts: { total: newContactsTotal, bySource },
    newDeals: activityRow?.new_deals ?? 0,
    quotes: {
      sent: activityRow?.quotes_sent ?? 0,
      accepted: activityRow?.quotes_accepted ?? 0,
      declined: activityRow?.quotes_declined ?? 0,
      expired: activityRow?.quotes_expired ?? 0,
    },
    orders: {
      count: ordersCount,
      valueByCurrency: orderValueByCurrency,
    },
    deliveries: {
      delivered: activityRow?.deliveries_done ?? 0,
      failed: activityRow?.deliveries_failed ?? 0,
    },
    support: {
      inquiries: supportRow?.inquiries ?? 0,
      answered: supportRow?.answered ?? 0,
      waiting: supportRow?.waiting ?? 0,
      medianReplyMinutes: supportRow?.median_reply_minutes ?? null,
      partial: (supportRow?.threads ?? 0) >= SALES_WEEK_SUPPORT_THREAD_LIMIT,
    },
    openDealsByStage,
    staleDeals,
  };

  return zSalesWeekSummary.parse({
    ...base,
    figures: collectSalesWeekFigures(base),
    tainted: true as const,
  });
}

// Browser query for the AI-off CRM "Tuần rồi" block (no `mcp` scope; MCP grants use `crm.mcp.sales_week_summary`).
export const crmSalesWeekSummary = defineQuery({
  name: 'crm.sales_week.summary',
  input: zSalesWeekSummaryInput,
  access: ALL,
  handler: async (ctx, input): Promise<SalesWeekSummary> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    return loadSalesWeekSummary(ctx, input);
  },
});

// MCP read (`ludy_sales_week_summary`, scope `ludy.read`, R0): company grants and member-bound grants.
export const mcpSalesWeekSummary = defineQuery({
  name: 'crm.mcp.sales_week_summary',
  input: zSalesWeekSummaryInput,
  access: ALL,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<SalesWeekSummary> => {
    if (ctx.actor.type !== 'user' || !ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được truy vấn này');
    }
    return loadSalesWeekSummary(ctx, input);
  },
});

export const salesWeekQueries = [crmSalesWeekSummary, mcpSalesWeekSummary];
