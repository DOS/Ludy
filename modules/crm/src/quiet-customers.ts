// SPDX-License-Identifier: AGPL-3.0-only
// Quiet past customer rule (`crm.customer_quiet`, #6831; epic #3857; ADR-0051 decision 13):
// Deterministic, zero-AI rule identifying past customers who:
//   1. have at least one won deal (`pipeline_stage.kind = 'won'`, `closed_at IS NOT NULL`) and are not PDPL-erased,
//   2. have had no contact for at least QUIET_CUSTOMER_DAYS (60 days) across all conversations and their latest won deal,
//   3. have at least one active, verified, repliable Email or Telegram direct thread (non-erased identity, non-expired
//      reply window, Telegram chat_state = 'on' and not a 24h Business thread),
//   4. have not opted out (no live `ludy_kernel.mail_suppression` of scope `all`/`marketing` across any party email,
//      email contact point, or email conversation identity, and no unsubscribed email subscription when Email is installed).
// One row per canonical customer (`COALESCE(party.duplicate_of, party.id)`): never bulk, never duplicates.
// Shared between `crm.wake.facts` (ids, channel, day only for Dy's `engage.customer_quiet` wake) and `crm.quiet_customers.list`
// (for owners and admins on the CRM screen, which works with AI off).
import { sql } from 'kysely';
import { z } from 'zod';
import { notUnsubscribedEmailSql } from '@ludy/kernel';
import {
  ENGAGE_WAKE_PAGES_MAX,
  ENGAGE_WAKE_ROWS_MAX,
  QUIET_CUSTOMER_DAYS,
  QUIET_CUSTOMER_DAYS_DEFAULT,
  QUIET_CUSTOMER_DAYS_MAX,
  QUIET_CUSTOMER_DAYS_MIN,
  vietnamDayOf,
  zQuietCustomerSetting,
  zQuietCustomerSettingSet,
  zQuietCustomersList,
  type QuietCustomerChannel,
  type QuietCustomerSetting,
  type QuietCustomersList,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

// Owners and admins bypass per-channel access restrictions so `last_contact` always sees every conversation of a party
// and never reports a false-positive quiet customer due to hidden channels.
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
export const QUIET_CUSTOMERS_MAX = ENGAGE_WAKE_ROWS_MAX * ENGAGE_WAKE_PAGES_MAX;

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

export interface RawQuietRow {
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

export interface QuietCustomersQueryOptions {
  limit?: number | undefined;
  offset?: number | undefined;
  now?: Date | undefined;
  includeMailSuppression?: boolean | undefined;
  thresholdDays?: number | undefined;
}

function clampQuietDays(days: number | null | undefined): number {
  if (typeof days !== 'number' || !Number.isInteger(days)) return QUIET_CUSTOMER_DAYS_DEFAULT;
  return Math.min(QUIET_CUSTOMER_DAYS_MAX, Math.max(QUIET_CUSTOMER_DAYS_MIN, days));
}

// Reads the org's configured quiet-customer threshold (7..90 days, defaulting to 60 with zero setup; #9751).
export async function quietCustomerDays(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<QuietCustomerSetting> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.deal_setting')
    .select('quiet_customer_days')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const days = clampQuietDays(row?.quiet_customer_days);
  return { quietCustomerDays: days, isDefault: days === QUIET_CUSTOMER_DAYS_DEFAULT };
}

// Builds the single-pass quiet-customers SQL query (exported for EXPLAIN plan verification in DB tests, #8203).
// `party_members` splits the canonical/duplicate/company lookup into index-backed UNION ALL branches
// (`party_duplicate_of_idx`, `party_company_idx`) and applies `notUnsubscribedEmailSql` inside SQL before LIMIT/OFFSET.
export function quietCustomersSql(
  ctx: Pick<QueryContext, 'orgId' | 'installed'>,
  opts: QuietCustomersQueryOptions = {},
) {
  const now = opts.now ?? new Date();
  const thresholdDays = clampQuietDays(opts.thresholdDays ?? QUIET_CUSTOMER_DAYS);
  const cutoff = new Date(now.getTime() - thresholdDays * DAY_MS);
  const limit = Math.min(Math.max(1, opts.limit ?? ENGAGE_WAKE_ROWS_MAX), QUIET_CUSTOMERS_MAX);
  const offset = Math.max(0, opts.offset ?? 0);
  const includeMailSuppression = opts.includeMailSuppression !== false;

  const mailSuppressionSql = includeMailSuppression
    ? sql`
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
        AND NOT EXISTS (
          SELECT 1
          FROM party_conversations pc
          INNER JOIN ludy_kernel.conversation_identity ci
            ON ci.org_id = ${ctx.orgId}::uuid
           AND ci.id = pc.identity_id
           AND ci.provider = 'email'
           AND ci.external_user_id IS NOT NULL
           AND pg_catalog.btrim(ci.external_user_id) <> ''
          JOIN ludy_kernel.mail_suppression ms
            ON ms.org_id = ${ctx.orgId}::uuid
           AND ms.lifted_at IS NULL
           AND ms.scope IN ('all', 'marketing')
           AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
          WHERE pc.party_id = wd.party_id
        )`
    : sql``;

  const emailUnsubSql = notUnsubscribedEmailSql(ctx, sql.raw('wd.party_id'));

  return sql<RawQuietRow>`
    WITH won_deals AS (
      SELECT DISTINCT ON (kp.id)
        kp.id AS party_id,
        kp.name AS party_name,
        kp.email AS party_email,
        d.id AS deal_id,
        d.title AS deal_title,
        d.amount::text AS deal_amount,
        d.currency AS deal_currency,
        d.closed_at AS won_at
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s
        ON s.org_id = d.org_id AND s.id = d.stage_id
      JOIN ludy_kernel.party p
        ON p.org_id = d.org_id AND p.id = d.party_id AND p.erased_at IS NULL
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id
       AND kp.id = COALESCE(p.duplicate_of, p.id)
       AND kp.duplicate_of IS NULL
       AND kp.erased_at IS NULL
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND s.kind = 'won'
        AND d.closed_at IS NOT NULL
      ORDER BY kp.id, d.closed_at DESC, d.id DESC
    ),
    party_members AS (
      SELECT
        wd.party_id AS canonical_party_id,
        wd.party_id AS member_party_id,
        wd.party_email AS member_email
      FROM won_deals wd
      UNION ALL
      SELECT
        wd.party_id AS canonical_party_id,
        p.id AS member_party_id,
        p.email AS member_email
      FROM won_deals wd
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid
       AND p.duplicate_of = wd.party_id
       AND p.duplicate_of IS NOT NULL
       AND p.erased_at IS NULL
      UNION ALL
      SELECT
        wd.party_id AS canonical_party_id,
        p.id AS member_party_id,
        p.email AS member_email
      FROM won_deals wd
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid
       AND p.company_id = wd.party_id
       AND p.company_id IS NOT NULL
       AND p.erased_at IS NULL
       AND p.id <> wd.party_id
       AND p.duplicate_of IS DISTINCT FROM wd.party_id
    ),
    -- All conversations of the customer (any channel) for computing true recency of last contact.
    party_conversations AS (
      SELECT
        pm.canonical_party_id AS party_id,
        c.id AS conversation_id,
        c.kind,
        c.external_thread_id,
        c.identity_id,
        c.sender_unverified,
        c.reply_window_until,
        cc.provider,
        cc.status AS connection_status,
        cc.chat_state,
        COALESCE(c.last_message_at, c.last_inbound_at, c.opened_at) AS thread_last_at
      FROM party_members pm
      JOIN ludy_kernel.conversation c
        ON c.org_id = ${ctx.orgId}::uuid
       AND c.party_id = pm.member_party_id
      JOIN ludy_kernel.channel_connection cc
        ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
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
    -- Check mail_suppression and Email unsubscriptions across ALL party emails, email contact points, and email
    -- conversation identities BEFORE selecting a thread so an opted-out email identity excludes the customer across all channels.
    unsuppressed_quiet AS (
      SELECT
        wd.party_id,
        wd.party_name,
        wd.deal_id,
        wd.deal_title,
        wd.deal_amount,
        wd.deal_currency,
        wd.won_at,
        lc.last_contact_at
      FROM won_deals wd
      JOIN last_contact lc ON lc.party_id = wd.party_id
      WHERE lc.last_contact_at <= ${cutoff}::timestamptz
        ${mailSuppressionSql}
        ${emailUnsubSql}
    ),
    -- Repliable Email or Telegram direct thread with a live (non-erased) conversation_identity.
    eligible_thread AS (
      SELECT DISTINCT ON (pc.party_id)
        pc.party_id,
        pc.conversation_id,
        CASE
          WHEN pc.kind = 'email' AND pc.provider = 'email' THEN 'email'
          ELSE 'telegram'
        END AS channel
      FROM party_conversations pc
      JOIN unsuppressed_quiet uq ON uq.party_id = pc.party_id
      INNER JOIN ludy_kernel.conversation_identity ci
        ON ci.org_id = ${ctx.orgId}::uuid
       AND ci.id = pc.identity_id
       AND ci.erased_at IS NULL
      WHERE pc.connection_status = 'active'
        AND pc.sender_unverified = false
        AND (pc.reply_window_until IS NULL OR pc.reply_window_until > ${now}::timestamptz)
        AND (
          (pc.kind = 'email' AND pc.provider = 'email')
          OR (
            pc.kind = 'direct'
            AND pc.provider = 'telegram'
            AND pc.chat_state = 'on'
            AND pc.external_thread_id NOT LIKE 'b:%'
          )
        )
      ORDER BY
        pc.party_id,
        CASE WHEN pc.kind = 'email' THEN 0 ELSE 1 END ASC,
        pc.thread_last_at DESC NULLS LAST,
        pc.conversation_id DESC
    )
    SELECT
      uq.party_id,
      uq.party_name,
      uq.deal_id,
      uq.deal_title,
      uq.deal_amount,
      uq.deal_currency,
      uq.won_at,
      et.conversation_id,
      et.channel,
      uq.last_contact_at
    FROM unsuppressed_quiet uq
    JOIN eligible_thread et ON et.party_id = uq.party_id
    ORDER BY uq.last_contact_at DESC, uq.party_id ASC
    LIMIT ${limit} OFFSET ${offset}`;
}

export async function queryQuietCustomers(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed'>,
  opts: QuietCustomersQueryOptions = {},
): Promise<QuietCustomerRow[]> {
  const now = opts.now ?? new Date();
  const thresholdDays = clampQuietDays(opts.thresholdDays ?? QUIET_CUSTOMER_DAYS);
  const { rows } = await quietCustomersSql(ctx, { ...opts, now, thresholdDays }).execute(ctx.trx);

  return rows.map((r) => {
    const wonAt = r.won_at instanceof Date ? r.won_at : new Date(r.won_at);
    const lastContactAt = r.last_contact_at instanceof Date ? r.last_contact_at : new Date(r.last_contact_at);
    const daysQuiet = Math.max(thresholdDays, Math.floor((now.getTime() - lastContactAt.getTime()) / DAY_MS));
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

// Browser query for owners and admins on the CRM Deals -> Next Steps screen (#6831, configurable in #9751): works with AI off.
export const crmQuietCustomersList = defineQuery({
  name: 'crm.quiet_customers.list',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<QuietCustomersList> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới dùng được truy vấn này');
    }
    const { quietCustomerDays: thresholdDays } = await quietCustomerDays(ctx);
    const items = await queryQuietCustomers(ctx, { limit: ENGAGE_WAKE_ROWS_MAX, offset: 0, thresholdDays });
    return zQuietCustomersList.parse({ items, thresholdDays });
  },
});

// Reads the org's quiet-customer threshold (7..90 days, default 60 with zero setup; #9751).
export const crmQuietCustomerSettingGet = defineQuery({
  name: 'crm.quiet_customer_setting.get',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<QuietCustomerSetting> => zQuietCustomerSetting.parse(await quietCustomerDays(ctx)),
});

// Owners and admins configure the org's quiet-customer reminder threshold (7..90 days, #9751).
export const crmQuietCustomerSettingSet = defineCommand({
  name: 'crm.quiet_customer_setting.set',
  input: zQuietCustomerSettingSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<QuietCustomerSetting> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    }
    const userId = ctx.actor.userId;
    await ctx.trx
      .insertInto('ludy_crm.deal_setting')
      .values({
        org_id: ctx.orgId,
        quiet_customer_days: input.quietCustomerDays,
        set_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          quiet_customer_days: input.quietCustomerDays,
          set_by: userId,
          updated_at: ctx.now,
        }),
      )
      .execute();
    ctx.audit({ quietCustomerDays: input.quietCustomerDays });
    return zQuietCustomerSetting.parse({
      quietCustomerDays: input.quietCustomerDays,
      isDefault: input.quietCustomerDays === QUIET_CUSTOMER_DAYS_DEFAULT,
    });
  },
});

export const quietCustomerCommands = [crmQuietCustomerSettingSet];
export const quietCustomerQueries = [crmQuietCustomersList, crmQuietCustomerSettingGet];
