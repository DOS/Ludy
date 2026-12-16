// SPDX-License-Identifier: AGPL-3.0-only
// Source and visibility queries for event-driven Dy Action Bundles on published deal-linked meetings (#9313).
// Preserves ADR-0031 module isolation (`modules/crm` never queries `ludy_meetings.*`) and ADR-0047 point 7
// (`visibility = 'org'`, unexpired `text_retention_date`, published summary/decisions, outward-safe action items,
// and caller-RLS visibility + deal-link checks).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  holdsContactDetail,
  MINUTES_PUBLISHED_EVENT,
  zDyBundleMeetingSourceInput,
  zDyBundleMeetingVisibleForUserInput,
  zMinutesPublishedEvent,
  type DyBundleMeetingSource,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { lockDyBundleMeeting } from './followup-erase.ts';
import { vnDay } from './retention.ts';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const cut = (value: string, max: number): string => Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, max).join('');

export const dyBundleMeetingSourceQuery = defineQuery({
  name: 'meetings.dy_bundle.source',
  input: zDyBundleMeetingSourceInput,
  access: 'system',
  handler: async (ctx, input): Promise<DyBundleMeetingSource | null> => {
    if (ctx.actor.type !== 'system') return null;
    const now = new Date();
    let meetingId: string;
    let publishedAt: string;
    if ('eventId' in input) {
      const ev = await ctx.trx
        .selectFrom('ludy_kernel.outbox_event')
        .select(['type', 'payload'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.eventId)
        .executeTakeFirst();
      if (!ev || ev.type !== MINUTES_PUBLISHED_EVENT) return null;
      const parsed = zMinutesPublishedEvent.safeParse(ev.payload);
      if (!parsed.success) return null;
      meetingId = parsed.data.meetingId;
      publishedAt = parsed.data.publishedAt;
    } else {
      meetingId = input.meetingId;
      publishedAt = now.toISOString();
    }

    const { rows } = await sql<{
      minutes: {
        meetingId: string;
        title: string;
        startedAt: string | null;
        createdAt: string;
        summary: string;
        decisions: unknown;
        dealIds: unknown;
        actionItemTitles: unknown;
        snapshotStamp?: unknown;
      };
    }>`
      SELECT minutes
      FROM ludy_meetings.dy_bundle_meeting_source(${ctx.orgId}::uuid, ${meetingId}::uuid)`.execute(ctx.trx);

    const row = rows[0]?.minutes;
    if (!row || typeof row !== 'object') return null;
    const rawDealIds = Array.isArray(row.dealIds) ? row.dealIds : [];
    const dealIds = [...new Set(rawDealIds.filter((id): id is string => typeof id === 'string'))];
    if (dealIds.length === 0) return null;

    const decisions = Array.isArray(row.decisions)
      ? row.decisions
          .filter((d): d is string => typeof d === 'string')
          .map((d) => cut(d, 200))
          .filter((d) => d !== '' && !holdsContactDetail(d))
          .slice(0, 5)
      : [];

    const rawTitles = Array.isArray(row.actionItemTitles) ? row.actionItemTitles : [];
    const actionItems = rawTitles
      .filter((t): t is string => typeof t === 'string')
      .map((t) => cut(t, 200))
      .filter((t) => t !== '' && !holdsContactDetail(t))
      .slice(0, 5);

    const heldDate = new Date(row.startedAt ?? row.createdAt);
    const title = cut(row.title, 160);
    const heldOn = vnDay(heldDate);
    const summary = cut(row.summary, 600);
    const sourceVersion = createHash('sha256')
      .update(
        JSON.stringify({
          meetingId: row.meetingId,
          title,
          heldOn,
          summary,
          decisions,
          actionItems,
          dealIds,
          snapshotStamp: row.snapshotStamp ?? null,
        }),
      )
      .digest('hex');
    return {
      meetingId: row.meetingId,
      title,
      heldOn,
      publishedAt,
      dealIds,
      summary,
      decisions,
      actionItems,
      sourceVersion,
    };
  },
});

/**
 * Caller-RLS check used by CRM dy_bundle commands/queries: returns `${meetingId}:${dealId}` keys
 * for meetings the caller can currently read, that have published minutes within text retention,
 * and (when required) remain linked to that deal, plus `restrictedKeys` when visibility is not 'org'.
 */
export const dyBundleMeetingsVisibleForUserQuery = defineQuery({
  name: 'meetings.dy_bundle.visible_for_user',
  input: zDyBundleMeetingVisibleForUserInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<{ visibleKeys: string[]; restrictedKeys: string[] }> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới kiểm tra quyền xem cuộc họp');
    }
    if (input.checks.length === 0) return { visibleKeys: [], restrictedKeys: [] };
    const meetingIds = [...new Set(input.checks.map((c) => c.meetingId))];
    const sortedMeetingIds = [...meetingIds].sort();
    const dealIds = [...new Set(input.checks.map((c) => c.dealId))];
    const todayVn = vnDay(new Date());

    let useLockShare = false;
    if (input.lockShare === true) {
      const roRes = await sql<{ ro: string | null }>`
        SELECT pg_catalog.current_setting('transaction_read_only', true) AS ro`.execute(ctx.trx);
      useLockShare = roRes.rows[0]?.ro !== 'on';
    }
    if (useLockShare) {
      // Check reader visibility under SELECT RLS first so unauthorized callers never hold locks, then take
      // transaction-scoped SHARED advisory locks (avoiding FOR SHARE UPDATE RLS rejection on meeting/meeting_result).
      const { rows: readableMeetings } = await sql<{ id: string }>`
        SELECT m.id
        FROM ludy_meetings.meeting m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.id = ANY(${sortedMeetingIds}::uuid[])
          AND (m.text_retention_date IS NULL OR m.text_retention_date > ${todayVn}::date)
        ORDER BY m.id`.execute(ctx.trx);
      for (const rm of readableMeetings) {
        await lockDyBundleMeeting(ctx.trx, ctx.orgId, rm.id, 'read');
      }
    }

    const { rows } = await sql<{ meeting_id: string; visibility: string }>`
      SELECT m.id AS meeting_id, m.visibility
      FROM ludy_meetings.meeting m
      JOIN ludy_meetings.meeting_result r
        ON r.org_id = m.org_id AND r.meeting_id = m.id AND r.stage = 'published'
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.id = ANY(${sortedMeetingIds}::uuid[])
        AND (m.text_retention_date IS NULL OR m.text_retention_date > ${todayVn}::date)
      ORDER BY m.id`.execute(ctx.trx);

    const visibilityByMeeting = new Map(rows.map((r) => [r.meeting_id, r.visibility]));
    const needsLink = input.checks.filter((c) => c.requireDealLink !== false && visibilityByMeeting.has(c.meetingId));
    const linkedSet = new Set<string>();
    if (needsLink.length > 0) {
      const linkRows = await sql<{ meeting_id: string; deal_id: string }>`
        SELECT ml.meeting_id, ml.deal_id
        FROM ludy_meetings.meeting_link ml
        WHERE ml.org_id = ${ctx.orgId}::uuid
          AND ml.meeting_id = ANY(${[...new Set(needsLink.map((c) => c.meetingId))]}::uuid[])
          AND ml.deal_id = ANY(${dealIds}::uuid[])`.execute(ctx.trx);
      for (const r of linkRows.rows) linkedSet.add(`${r.meeting_id}:${r.deal_id}`);
    }

    const visibleKeys: string[] = [];
    const restrictedKeys: string[] = [];
    for (const check of input.checks) {
      const vis = visibilityByMeeting.get(check.meetingId);
      if (!vis) continue;
      const key = `${check.meetingId}:${check.dealId}`;
      if (check.requireDealLink !== false && !linkedSet.has(key)) continue;
      visibleKeys.push(key);
      if (vis !== 'org') restrictedKeys.push(key);
    }
    return {
      visibleKeys: [...new Set(visibleKeys)],
      restrictedKeys: [...new Set(restrictedKeys)],
    };
  },
});

/** Returns published, org-visible, in-retention meeting IDs from `meetingIds`, preserving order (#4493, #9313). */
export async function filterOrgPublishedMeetingIds(
  trx: QueryContext['trx'],
  orgId: string,
  meetingIds: readonly string[],
): Promise<string[]> {
  if (meetingIds.length === 0) return [];
  const uniqueIds = [...new Set(meetingIds)];
  const { rows } = await sql<{ id: string }>`
    SELECT u.id
    FROM pg_catalog.unnest(${uniqueIds}::uuid[]) WITH ORDINALITY AS u(id, ord)
    WHERE ludy_meetings.is_org_minutes_meeting(${orgId}::uuid, u.id)
    ORDER BY u.ord`.execute(trx);
  return rows.map((r) => r.id);
}

export const dyBundleSourceQueries = [dyBundleMeetingSourceQuery, dyBundleMeetingsVisibleForUserQuery];
