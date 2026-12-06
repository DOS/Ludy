// SPDX-License-Identifier: AGPL-3.0-only
// Quiet past customer rule (`crm.customer_quiet`, #6831; epic #3857; ADR-0051 decision 13):
// Deterministic, zero-AI rule identifying past customers who:
//   1. have at least one won deal (`pipeline_stage.kind = 'won'`, `closed_at IS NOT NULL`),
//   2. have had no contact for at least QUIET_CUSTOMER_DAYS (60 days) across all conversations and their latest won deal,
//   3. have at least one active Email or Telegram direct thread (non-erased identity, non-expired reply window),
//   4. have not opted out (no live `mail_suppression` of scope `all`/`marketing` and no `ludy_email.subscription` with status `unsubscribed`).
// One row per canonical customer (`COALESCE(party.duplicate_of, party.id)`): never bulk, never duplicates.
// Shared between `crm.wake.facts` (ids, channel, day only for Dy's `engage.customer_quiet` wake) and `crm.quiet_customers.list`
// (for the CRM screen, which works with AI off).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  ENGAGE_WAKE_ROWS_MAX,
  QUIET_CUSTOMER_DAYS,
  vietnamDayOf,
  zQuietCustomersList,
  type QuietCustomerChannel,
  type QuietCustomersList,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DAY_MS = 86_400_000;

export interface QuietCustomerRow {
  partyId: string;
  partyName: string;
  dealId: string;
  dealTitle: string;
  dealAmount: string;
  dealCurrency: string;
  wonOn: string;
  conversationId: string;
  channel: QuietCustomerChannel;
  lastContactOn: string;
  daysQuiet: number;
}

interface RawQuietRow {
  party_id: string;
  party_name: string;
  deal_id: string;
  deal_title: string;
  deal_amount: string;
  deal_currency: string;
  won_at: Date | string;
  conversation_id: string;
  channel: QuietCustomerChannel;
  last_contact_at: Date | string;
}

export async function queryQuietCustomers(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  opts: { limit?: number; offset?: number; now?: Date } = {},
): Promise<QuietCustomerRow[]> {
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - QUIET_CUSTOMER_DAYS * DAY_MS);
  const limit = Math.min(Math.max(1, opts.limit ?? ENGAGE_WAKE_ROWS_MAX), ENGAGE_WAKE_ROWS_MAX);
  const offset = Math.max(0, opts.offset ?? 0);

  const { rows } = await sql<RawQuietRow>`
    WITH won_deals AS (
      SELECT DISTINCT ON (kp.id)
        kp.id AS party_id,
        kp.name AS party_name,
        d.id AS deal_id,
        d.title AS deal_title,
        d.amount::text AS deal_amount,
        d.currency AS deal_currency,
        d.closed_at AS won_at
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s
        ON s.org_id = d.org_id AND s.id = d.stage_id
      JOIN ludy_kernel.party p
        ON p.org_id = d.org_id AND p.id = d.party_id
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id AND kp.id = COALESCE(p.duplicate_of, p.id) AND kp.duplicate_of IS NULL
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND s.kind = 'won'
        AND d.closed_at IS NOT NULL
      ORDER BY kp.id, d.closed_at DESC, d.id DESC
    ),
    party_members AS (
      SELECT
        wd.party_id AS canonical_party_id,
        p.id AS member_party_id,
        p.email AS member_email
      FROM won_deals wd
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid
       AND (
         COALESCE(p.duplicate_of, p.id) = wd.party_id
         OR p.company_id = wd.party_id
       )
    ),
    party_conversations AS (
      SELECT
        pm.canonical_party_id AS party_id,
        c.id AS conversation_id,
        c.kind,
        c.reply_window_until,
        cc.provider,
        cc.status AS connection_status,
        COALESCE(c.last_message_at, c.last_inbound_at, c.opened_at) AS thread_last_at,
        ci.erased_at AS identity_erased_at,
        ci.external_user_id AS identity_external_user_id
      FROM party_members pm
      JOIN ludy_kernel.conversation c
        ON c.org_id = ${ctx.orgId}::uuid
       AND c.party_id = pm.member_party_id
      JOIN ludy_kernel.channel_connection cc
        ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
      LEFT JOIN ludy_kernel.conversation_identity ci
        ON ci.org_id = c.org_id AND ci.id = c.identity_id
    ),
    last_contact AS (
      SELECT
        wd.party_id,
        GREATEST(
          wd.won_at,
          COALESCE(MAX(pc.thread_last_at), wd.won_at)
        ) AS last_contact_at
      FROM won_deals wd
      LEFT JOIN party_conversations pc ON pc.party_id = wd.party_id
      GROUP BY wd.party_id, wd.won_at
    ),
    eligible_thread AS (
      SELECT DISTINCT ON (pc.party_id)
        pc.party_id,
        pc.conversation_id,
        CASE
          WHEN pc.kind = 'email' AND pc.provider = 'email' THEN 'email'
          ELSE 'telegram'
        END AS channel,
        pc.identity_external_user_id
      FROM party_conversations pc
      WHERE pc.connection_status = 'active'
        AND pc.identity_erased_at IS NULL
        AND (pc.reply_window_until IS NULL OR pc.reply_window_until > ${now}::timestamptz)
        AND (
          (pc.kind = 'email' AND pc.provider = 'email')
          OR (pc.kind = 'direct' AND pc.provider = 'telegram')
        )
      ORDER BY
        pc.party_id,
        CASE WHEN pc.kind = 'email' THEN 0 ELSE 1 END ASC,
        pc.thread_last_at DESC NULLS LAST,
        pc.conversation_id DESC
    )
    SELECT
      wd.party_id,
      wd.party_name,
      wd.deal_id,
      wd.deal_title,
      wd.deal_amount,
      wd.deal_currency,
      wd.won_at,
      et.conversation_id,
      et.channel,
      lc.last_contact_at
    FROM won_deals wd
    JOIN last_contact lc ON lc.party_id = wd.party_id
    JOIN eligible_thread et ON et.party_id = wd.party_id
    WHERE lc.last_contact_at <= ${cutoff}::timestamptz
      AND NOT EXISTS (
        SELECT 1
        FROM party_members pm
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'marketing')
         AND pm.member_email IS NOT NULL
         AND pg_catalog.btrim(pm.member_email) <> ''
         AND ms.to_hash = ludy_kernel.mail_address_hash(pm.member_email)
        WHERE pm.canonical_party_id = wd.party_id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM party_members pm
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = ${ctx.orgId}::uuid
         AND cp.party_id = pm.member_party_id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
         AND cp.value_norm IS NOT NULL
         AND pg_catalog.btrim(cp.value_norm) <> ''
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'marketing')
         AND ms.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
        WHERE pm.canonical_party_id = wd.party_id
      )
      AND NOT (
        et.channel = 'email'
        AND et.identity_external_user_id IS NOT NULL
        AND pg_catalog.btrim(et.identity_external_user_id) <> ''
        AND EXISTS (
          SELECT 1
          FROM ludy_kernel.mail_suppression ms
          WHERE ms.org_id = ${ctx.orgId}::uuid
            AND ms.lifted_at IS NULL
            AND ms.scope IN ('all', 'marketing')
            AND ms.to_hash = ludy_kernel.mail_address_hash(et.identity_external_user_id)
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM party_members pm
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = ${ctx.orgId}::uuid
         AND cp.party_id = pm.member_party_id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
        JOIN ludy_email.subscription sub
          ON sub.org_id = ${ctx.orgId}::uuid
         AND sub.contact_point_id = cp.id
         AND sub.status = 'unsubscribed'
        WHERE pm.canonical_party_id = wd.party_id
      )
    ORDER BY lc.last_contact_at DESC, wd.party_id ASC
    LIMIT ${limit} OFFSET ${offset}`.execute(ctx.trx);

  return rows.map((r) => {
    const wonAt = r.won_at instanceof Date ? r.won_at : new Date(r.won_at);
    const lastContactAt = r.last_contact_at instanceof Date ? r.last_contact_at : new Date(r.last_contact_at);
    const daysQuiet = Math.max(QUIET_CUSTOMER_DAYS, Math.floor((now.getTime() - lastContactAt.getTime()) / DAY_MS));
    return {
      partyId: r.party_id,
      partyName: r.party_name,
      dealId: r.deal_id,
      dealTitle: r.deal_title,
      dealAmount: r.deal_amount,
      dealCurrency: r.deal_currency,
      wonOn: vietnamDayOf(wonAt),
      conversationId: r.conversation_id,
      channel: r.channel,
      lastContactOn: vietnamDayOf(lastContactAt),
      daysQuiet,
    };
  });
}

// Browser/member query for the CRM Deals -> Next Steps screen (#6831): works with AI off.
export const crmQuietCustomersList = defineQuery({
  name: 'crm.quiet_customers.list',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<QuietCustomersList> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    }
    const items = await queryQuietCustomers(ctx, { limit: ENGAGE_WAKE_ROWS_MAX, offset: 0 });
    return zQuietCustomersList.parse({ items, thresholdDays: QUIET_CUSTOMER_DAYS });
  },
});

export const quietCustomerQueries = [crmQuietCustomersList];
