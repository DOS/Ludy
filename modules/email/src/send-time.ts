// SPDX-License-Identifier: AGPL-3.0-only
// Read-only bounded send-time suggestion query (#9835, docs/plan/crm.md section 10.4):
// aggregates the org's own delivered, click, and reply history over the last 90 days in Asia/Ho_Chi_Minh.
// Strictly excludes open-pixel / open_count data and never creates or mutates any rows.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  EMAIL_SEND_TIME_WINDOW_DAYS,
  zEmailCampaignSendTimeQueryInput,
  type EmailCampaignSendTimeSuggestion,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { loadAudienceRow, resolveAudienceContactSample } from './audiences.ts';
import { computeBestSendTimeSuggestion, type SendTimeBucket } from './domain/send-time.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MS_PER_DAY = 86_400_000;
const MAX_HISTORY_CAMPAIGNS = 100;
const MAX_AUDIENCE_CONTACTS = 500;
const MAX_DELIVERED_SCAN = 5_000;
const MAX_CLICK_LINK_SCAN = 2_000;
const MAX_REPLY_THREADS = 500;
const MAX_REPLY_SCAN = 2_000;

interface BucketCountRow {
  weekday: number;
  hour: number;
  cnt: string;
}

function addBucketCount(
  buckets: Map<string, SendTimeBucket>,
  weekday: number,
  hour: number,
  field: 'deliveredCount' | 'clickCount' | 'replyCount',
  count: number,
): void {
  if (!Number.isFinite(count) || count <= 0) return;
  if (!Number.isFinite(weekday) || !Number.isFinite(hour)) return;
  const w = Math.trunc(weekday);
  const h = Math.trunc(hour);
  if (w < 1 || w > 7 || h < 0 || h > 23) return;
  const key = `${w}:${h}`;
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { weekday: w, hour: h, deliveredCount: 0, clickCount: 0, replyCount: 0 };
    buckets.set(key, bucket);
  }
  bucket[field] += Math.trunc(count);
}

async function querySendTimeBuckets(
  ctx: QueryContext,
  audienceId: string,
  excludeCampaignId: string | undefined,
  cutoff: Date,
): Promise<SendTimeBucket[]> {
  const audience = await loadAudienceRow(ctx, audienceId);
  const recipientPrefilterCutoff = new Date(cutoff.getTime() - MS_PER_DAY);

  // 1. Bounded recent campaigns for this audience (uses campaign_audience_idx (org_id, audience_id)).
  const { rows: campaignRows } = await sql<{ id: string }>`
    SELECT c.id
      FROM ludy_email.campaign c
     WHERE c.org_id = ${ctx.orgId}::uuid
       AND c.audience_id = ${audience.id}::uuid
       AND c.status IN ('sent', 'sending', 'paused')
       AND COALESCE(c.sent_at, c.started_at, c.scheduled_at, c.updated_at) >= ${cutoff}
       ${excludeCampaignId ? sql`AND c.id <> ${excludeCampaignId}::uuid` : sql``}
     ORDER BY COALESCE(c.sent_at, c.started_at, c.scheduled_at, c.updated_at) DESC
     LIMIT ${MAX_HISTORY_CAMPAIGNS}`.execute(ctx.trx);

  const campaignIds = campaignRows.map((r) => r.id);

  // 2. Bounded sample of audience contact points and party IDs for reply lookup and new-audience fallback.
  const audienceSample = await resolveAudienceContactSample(ctx, audience, MAX_AUDIENCE_CONTACTS);
  const contactPointIds = new Set<string>(audienceSample.map((s) => s.contactPointId));
  const partyIds = new Set<string>(audienceSample.map((s) => s.partyId));

  // Include parties from past recipients of this audience's recent campaigns if we still have budget under the cap.
  if (campaignIds.length > 0 && partyIds.size < MAX_AUDIENCE_CONTACTS) {
    const remaining = MAX_AUDIENCE_CONTACTS - partyIds.size;
    const { rows: recipientPartyRows } = await sql<{ party_id: string }>`
      SELECT DISTINCT cp.party_id
        FROM ludy_email.campaign_recipient r
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = r.org_id
         AND cp.id = r.contact_point_id
       WHERE r.org_id = ${ctx.orgId}::uuid
         AND r.campaign_id = ANY(${campaignIds}::uuid[])
         AND cp.erased_at IS NULL
       LIMIT ${remaining}`.execute(ctx.trx);
    for (const row of recipientPartyRows) {
      partyIds.add(row.party_id);
    }
  }

  const buckets = new Map<string, SendTimeBucket>();

  // 3. Delivered events (bounded; uses campaign_recipient_pending_idx or campaign_recipient_cp_idx,
  //    mail_message PK, and mail_event_message_idx). Never reads open_count.
  if (campaignIds.length > 0) {
    const { rows: deliveredRows } = await sql<BucketCountRow>`
      WITH bounded_recipients AS (
        SELECT r.id, r.mail_message_id, r.status, r.sent_at, r.queued_at, r.updated_at
          FROM ludy_email.campaign_recipient r
         WHERE r.org_id = ${ctx.orgId}::uuid
           AND r.campaign_id = ANY(${campaignIds}::uuid[])
           AND r.status IN ('queued', 'sent', 'delivered')
           AND (r.mail_message_id IS NOT NULL OR r.status = 'delivered')
           AND COALESCE(r.sent_at, r.queued_at, r.updated_at) >= ${recipientPrefilterCutoff}
         ORDER BY COALESCE(r.sent_at, r.queued_at, r.updated_at) DESC
         LIMIT ${MAX_DELIVERED_SCAN}
      ),
      recipient_deliveries AS (
        SELECT r.id AS recipient_id,
               COALESCE(pg_catalog.min(e.occurred_at), r.sent_at, m.sent_at, r.updated_at) AS delivered_at
          FROM bounded_recipients r
          LEFT JOIN ludy_kernel.mail_message m
            ON m.org_id = ${ctx.orgId}::uuid
           AND m.id = r.mail_message_id
          LEFT JOIN ludy_kernel.mail_event e
            ON e.org_id = ${ctx.orgId}::uuid
           AND e.message_id = m.id
           AND e.kind = 'delivered'
         WHERE e.id IS NOT NULL
            OR m.status = 'delivered'
            OR r.status = 'delivered'
         GROUP BY r.id, r.sent_at, m.sent_at, r.updated_at
        HAVING COALESCE(pg_catalog.min(e.occurred_at), r.sent_at, m.sent_at, r.updated_at) >= ${cutoff}
      )
      SELECT pg_catalog.extract(ISODOW FROM (delivered_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))::int AS weekday,
             pg_catalog.extract(HOUR FROM (delivered_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))::int AS hour,
             pg_catalog.count(*)::text AS cnt
        FROM recipient_deliveries
       GROUP BY 1, 2`.execute(ctx.trx);

    for (const row of deliveredRows) {
      addBucketCount(buckets, Number(row.weekday), Number(row.hour), 'deliveredCount', Number(row.cnt ?? '0'));
    }
  } else if (contactPointIds.size > 0) {
    // When a newly created list/segment has no direct campaigns yet, fall back to its members'
    // recent delivered campaign_recipient rows via campaign_recipient_cp_idx.
    const cpList = [...contactPointIds];
    const { rows: deliveredRows } = await sql<BucketCountRow>`
      WITH bounded_recipients AS (
        SELECT r.id, r.mail_message_id, r.status, r.sent_at, r.queued_at, r.updated_at
          FROM ludy_email.campaign_recipient r
         WHERE r.org_id = ${ctx.orgId}::uuid
           AND r.contact_point_id = ANY(${cpList}::uuid[])
           AND r.status IN ('queued', 'sent', 'delivered')
           AND (r.mail_message_id IS NOT NULL OR r.status = 'delivered')
           AND COALESCE(r.sent_at, r.queued_at, r.updated_at) >= ${recipientPrefilterCutoff}
         ORDER BY COALESCE(r.sent_at, r.queued_at, r.updated_at) DESC
         LIMIT ${MAX_DELIVERED_SCAN}
      ),
      recipient_deliveries AS (
        SELECT r.id AS recipient_id,
               COALESCE(pg_catalog.min(e.occurred_at), r.sent_at, m.sent_at, r.updated_at) AS delivered_at
          FROM bounded_recipients r
          LEFT JOIN ludy_kernel.mail_message m
            ON m.org_id = ${ctx.orgId}::uuid
           AND m.id = r.mail_message_id
          LEFT JOIN ludy_kernel.mail_event e
            ON e.org_id = ${ctx.orgId}::uuid
           AND e.message_id = m.id
           AND e.kind = 'delivered'
         WHERE e.id IS NOT NULL
            OR m.status = 'delivered'
            OR r.status = 'delivered'
         GROUP BY r.id, r.sent_at, m.sent_at, r.updated_at
        HAVING COALESCE(pg_catalog.min(e.occurred_at), r.sent_at, m.sent_at, r.updated_at) >= ${cutoff}
      )
      SELECT pg_catalog.extract(ISODOW FROM (delivered_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))::int AS weekday,
             pg_catalog.extract(HOUR FROM (delivered_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))::int AS hour,
             pg_catalog.count(*)::text AS cnt
        FROM recipient_deliveries
       GROUP BY 1, 2`.execute(ctx.trx);

    for (const row of deliveredRows) {
      addBucketCount(buckets, Number(row.weekday), Number(row.hour), 'deliveredCount', Number(row.cnt ?? '0'));
    }
  }

  // 4. Opt-in click events from campaign_link for this audience's recent campaigns
  //    (uses campaign_link_campaign_idx (org_id, campaign_id, revision, click_count DESC)).
  //    Note: campaign_link is intentionally a zero-PII aggregate table (click_count + last_clicked_at)
  //    with no per-click event rows, so each link's aggregate clicks bucket to last_clicked_at.
  if (campaignIds.length > 0) {
    const { rows: clickRows } = await sql<BucketCountRow>`
      WITH bounded_links AS (
        SELECT l.click_count,
               COALESCE(l.last_clicked_at, c.sent_at, c.started_at, c.scheduled_at, l.updated_at) AS clicked_at
          FROM ludy_email.campaign_link l
          JOIN ludy_email.campaign c
            ON c.org_id = l.org_id
           AND c.id = l.campaign_id
         WHERE l.org_id = ${ctx.orgId}::uuid
           AND l.campaign_id = ANY(${campaignIds}::uuid[])
           AND l.click_count > 0
           AND COALESCE(l.last_clicked_at, c.sent_at, c.started_at, c.scheduled_at, l.updated_at) >= ${cutoff}
         ORDER BY COALESCE(l.last_clicked_at, c.sent_at, c.started_at, c.scheduled_at, l.updated_at) DESC
         LIMIT ${MAX_CLICK_LINK_SCAN}
      )
      SELECT pg_catalog.extract(ISODOW FROM (clicked_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))::int AS weekday,
             pg_catalog.extract(HOUR FROM (clicked_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))::int AS hour,
             COALESCE(pg_catalog.sum(click_count), 0)::text AS cnt
        FROM bounded_links
       GROUP BY 1, 2`.execute(ctx.trx);

    for (const row of clickRows) {
      addBucketCount(buckets, Number(row.weekday), Number(row.hour), 'clickCount', Number(row.cnt ?? '0'));
    }
  }

  // 5. Email reply events from inbound email conversations of audience parties
  //    (uses conversation_party_idx (org_id, party_id) and conversation_message_recent_idx).
  //    Measures when contacts in this audience actively reply over email in general; runs under
  //    normal caller RLS, so private/inaccessible inbox threads simply contribute 0 rows.
  if (partyIds.size > 0) {
    const partyList = [...partyIds];
    const { rows: replyRows } = await sql<BucketCountRow>`
      WITH audience_threads AS (
        SELECT conv.id
          FROM ludy_kernel.conversation conv
         WHERE conv.org_id = ${ctx.orgId}::uuid
           AND conv.kind = 'email'
           AND conv.party_id = ANY(${partyList}::uuid[])
           AND COALESCE(conv.last_inbound_at, conv.last_message_at, conv.updated_at) >= ${cutoff}
         ORDER BY COALESCE(conv.last_inbound_at, conv.last_message_at, conv.updated_at) DESC
         LIMIT ${MAX_REPLY_THREADS}
      ),
      bounded_replies AS (
        SELECT cm.sent_at
          FROM audience_threads t
          JOIN ludy_kernel.conversation_message cm
            ON cm.org_id = ${ctx.orgId}::uuid
           AND cm.conversation_id = t.id
         WHERE cm.direction = 'in'
           AND cm.platform_removed_at IS NULL
           AND cm.sent_at >= ${cutoff}
         ORDER BY cm.sent_at DESC
         LIMIT ${MAX_REPLY_SCAN}
      )
      SELECT pg_catalog.extract(ISODOW FROM (sent_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))::int AS weekday,
             pg_catalog.extract(HOUR FROM (sent_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))::int AS hour,
             pg_catalog.count(*)::text AS cnt
        FROM bounded_replies
       GROUP BY 1, 2`.execute(ctx.trx);

    for (const row of replyRows) {
      addBucketCount(buckets, Number(row.weekday), Number(row.hour), 'replyCount', Number(row.cnt ?? '0'));
    }
  }

  return [...buckets.values()];
}

export const emailCampaignSendTimeSuggest = defineQuery({
  name: 'email.campaign.send_time_suggest',
  input: zEmailCampaignSendTimeQueryInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailCampaignSendTimeSuggestion> => {
    const now = new Date();
    const cutoff = new Date(now.getTime() - EMAIL_SEND_TIME_WINDOW_DAYS * MS_PER_DAY);
    const buckets = await querySendTimeBuckets(ctx, input.audienceId, input.campaignId, cutoff);
    return computeBestSendTimeSuggestion({
      audienceId: input.audienceId,
      buckets,
      language: input.language,
      now,
    });
  },
});

export const sendTimeQueries = [emailCampaignSendTimeSuggest];
