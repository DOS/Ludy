// SPDX-License-Identifier: AGPL-3.0-only
// External Email API v1 observability read query (#10559):
// Returns today's UTC send counter (ludy_email.api_daily_usage_today()), configured api_daily_send_cap,
// 30-day delivery status counts, and a bounded paginated list of recent source = 'email.api_v1' messages
// with server-side masked recipients (never raw email, subject, or payload).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  EMAIL_API_USAGE_DEFAULT_CAP,
  EMAIL_API_USAGE_WINDOW_DAYS,
  zEmailApiUsageOverviewInput,
  type EmailApiUsageCounts,
  type EmailApiUsageMessageItem,
  type EmailApiUsageOverviewResult,
  type EmailMessageStatus,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

/**
 * Deterministic server-side email masking matching modules/sign/src/sealing.ts:
 * preserves the first character (and last character when local part has 3+ code points)
 * and masks the rest with `***`, or returns null when empty/purged/malformed.
 */
export function maskApiRecipientEmail(email: string | null): string | null {
  if (!email) return null;
  const trimmed = email.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const at = trimmed.indexOf('@');
  if (at <= 0 || at === trimmed.length - 1 || trimmed.indexOf('@', at + 1) !== -1) return null;
  const localChars = Array.from(trimmed.slice(0, at));
  const domain = trimmed.slice(at + 1);
  let maskedLocal: string;
  if (localChars.length === 1) maskedLocal = `${localChars[0]}***`;
  else if (localChars.length === 2) maskedLocal = `${localChars[0]}***`;
  else maskedLocal = `${localChars[0]}***${localChars[localChars.length - 1]}`;
  return `${maskedLocal}@${domain}`.slice(0, 200);
}

interface TodayUsageRow {
  cnt: number | string | null;
  utc_day: string;
}

interface CountsRow {
  total: number | string | null;
  queued: number | string | null;
  scheduled: number | string | null;
  sending: number | string | null;
  sent: number | string | null;
  delivered: number | string | null;
  bounced: number | string | null;
  complained: number | string | null;
  failed: number | string | null;
  suppressed: number | string | null;
  ambiguous: number | string | null;
  cancelled: number | string | null;
}

interface ApiMessageRow {
  id: string;
  status: EmailMessageStatus;
  template_key: string;
  to_address: string | null;
  error_code: string | null;
  attempts: number;
  created_at: Date;
  sent_at: Date | null;
  updated_at: Date;
}

const toIso = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

// Matches PostgreSQL's UTC day used by ludy_email.api_daily_usage_today() without wall-clock toISOString().slice(0, 10).
const formatUtcDate = (value: Date): string =>
  `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(value.getUTCDate()).padStart(2, '0')}`;

export const emailApiUsageOverview = defineQuery({
  name: 'email.api_usage.overview',
  input: zEmailApiUsageOverviewInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<EmailApiUsageOverviewResult> => {
    const { rows: todayRows } = await sql<TodayUsageRow>`
      SELECT
        ludy_email.api_daily_usage_today() AS cnt,
        pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS utc_day
    `.execute(ctx.trx);
    const todaySentCount = Math.max(0, Number(todayRows[0]?.cnt ?? 0));
    const utcDay = todayRows[0]?.utc_day ?? formatUtcDate(new Date());

    const setting = await ctx.trx
      .selectFrom('ludy_email.marketing_setting')
      .select(['api_daily_send_cap'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const dailySendCap = setting?.api_daily_send_cap ?? EMAIL_API_USAGE_DEFAULT_CAP;

    // Hard-code source = 'email.api_v1' as a SQL literal so PostgreSQL uses mail_message_api_v1_created_idx
    // and never reads internal system/HR/eSign/Finance/campaign/DOI rows.
    const { rows: countRows } = await sql<CountsRow>`
      SELECT
        pg_catalog.count(*)::integer AS total,
        pg_catalog.count(*) FILTER (WHERE m.status = 'queued')::integer AS queued,
        pg_catalog.count(*) FILTER (WHERE m.status = 'scheduled')::integer AS scheduled,
        pg_catalog.count(*) FILTER (WHERE m.status = 'sending')::integer AS sending,
        pg_catalog.count(*) FILTER (WHERE m.status = 'sent')::integer AS sent,
        pg_catalog.count(*) FILTER (WHERE m.status = 'delivered')::integer AS delivered,
        pg_catalog.count(*) FILTER (WHERE m.status = 'bounced')::integer AS bounced,
        pg_catalog.count(*) FILTER (WHERE m.status = 'complained')::integer AS complained,
        pg_catalog.count(*) FILTER (WHERE m.status = 'failed')::integer AS failed,
        pg_catalog.count(*) FILTER (WHERE m.status = 'suppressed')::integer AS suppressed,
        pg_catalog.count(*) FILTER (WHERE m.status = 'ambiguous')::integer AS ambiguous,
        pg_catalog.count(*) FILTER (WHERE m.status = 'cancelled')::integer AS cancelled
      FROM ludy_kernel.mail_message m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.source = 'email.api_v1'
        AND m.created_at >= (pg_catalog.now() - interval '30 days')
    `.execute(ctx.trx);

    const rawCounts = countRows[0];
    const counts: EmailApiUsageCounts = {
      total: Number(rawCounts?.total ?? 0),
      queued: Number(rawCounts?.queued ?? 0),
      scheduled: Number(rawCounts?.scheduled ?? 0),
      sending: Number(rawCounts?.sending ?? 0),
      sent: Number(rawCounts?.sent ?? 0),
      delivered: Number(rawCounts?.delivered ?? 0),
      bounced: Number(rawCounts?.bounced ?? 0),
      complained: Number(rawCounts?.complained ?? 0),
      failed: Number(rawCounts?.failed ?? 0),
      suppressed: Number(rawCounts?.suppressed ?? 0),
      ambiguous: Number(rawCounts?.ambiguous ?? 0),
      cancelled: Number(rawCounts?.cancelled ?? 0),
    };

    const statusPredicate = input.status ? sql`AND m.status = ${input.status}` : sql``;
    const { rows: messageRows } = await sql<ApiMessageRow>`
      SELECT
        m.id,
        m.status,
        m.template_key,
        m.to_address,
        m.error_code,
        m.attempts,
        m.created_at,
        m.sent_at,
        m.updated_at
      FROM ludy_kernel.mail_message m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.source = 'email.api_v1'
        AND m.created_at >= (pg_catalog.now() - interval '30 days')
        ${statusPredicate}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT ${input.limit}
      OFFSET ${input.offset}
    `.execute(ctx.trx);

    const messages: EmailApiUsageMessageItem[] = messageRows.map((row) => ({
      id: row.id,
      status: row.status,
      templateKey: row.template_key,
      recipientMasked: maskApiRecipientEmail(row.to_address),
      errorCode: row.error_code ?? null,
      attempts: Number(row.attempts ?? 0),
      createdAt: toIso(row.created_at),
      sentAt: row.sent_at === null ? null : toIso(row.sent_at),
      updatedAt: toIso(row.updated_at),
    }));

    return {
      utcDay,
      todaySentCount,
      dailySendCap,
      windowDays: EMAIL_API_USAGE_WINDOW_DAYS,
      counts,
      filteredTotal: input.status ? counts[input.status] : counts.total,
      messages,
    };
  },
});

export const apiUsageQueries = [emailApiUsageOverview];
