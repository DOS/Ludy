// SPDX-License-Identifier: AGPL-3.0-only
// Module-boundary source and caller-visibility queries for wake-driven Dy pre-meeting brief drafts (#9751, ADR-0031, ADR-0047).
// Preserves strict schema isolation (`modules/crm` never queries `ludy_meetings.*`) and meeting visibility boundaries
// (`visibility = 'org'` for org-wide worker discovery; caller RLS for browser reads/decisions).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zPreMeetingBriefUpcomingInput,
  zPreMeetingBriefUpcomingMeeting,
  zPreMeetingBriefVisibleInput,
  zPreMeetingBriefVisibleOutput,
  type PreMeetingBriefUpcomingMeeting,
  type PreMeetingBriefVisibleOutput,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { canonicalUuid, canonicalizeUuidList, parseValidDate, toSafeIsoTimestamp } from './dy-bundle-source.ts';
import { vnDay } from './retention.ts';
import { clockNow } from './transcript.ts';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DEFAULT_UPCOMING_LIMIT = 20;
const MIN_UPCOMING_LIMIT = 1;
const MAX_UPCOMING_LIMIT = 100;
const MAX_VISIBLE_MEETING_IDS = 100;

function clampUpcomingLimit(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_UPCOMING_LIMIT;
  return Math.min(MAX_UPCOMING_LIMIT, Math.max(MIN_UPCOMING_LIMIT, Math.trunc(raw)));
}

// System-only worker query: lists upcoming org-visible CRM-linked meetings via metadata-scalar definer (zero text, zero private meetings).
export const preMeetingBriefUpcomingQuery = defineQuery({
  name: 'meetings.pre_meeting_brief.upcoming',
  input: zPreMeetingBriefUpcomingInput,
  access: 'system',
  handler: async (ctx, input): Promise<PreMeetingBriefUpcomingMeeting[]> => {
    if (ctx.actor.type !== 'system') return [];
    const fromDate = parseValidDate(input.from);
    const toDate = parseValidDate(input.to);
    if (!fromDate || !toDate || fromDate.getTime() > toDate.getTime()) {
      return [];
    }
    const limit = clampUpcomingLimit(input.limit);
    const { rows } = await sql<{
      meeting_id: string;
      party_id: string | null;
      deal_id: string | null;
      starts_at: Date | string | null;
    }>`
      SELECT meeting_id, party_id, deal_id, starts_at
      FROM ludy_meetings.pre_meeting_brief_upcoming(
        ${ctx.orgId}::uuid,
        ${fromDate.toISOString()}::timestamptz,
        ${toDate.toISOString()}::timestamptz,
        ${limit}::int
      )`.execute(ctx.trx);

    const out: PreMeetingBriefUpcomingMeeting[] = [];
    for (const r of rows) {
      const startsAt = toSafeIsoTimestamp(r.starts_at);
      if (!startsAt) continue;
      out.push(
        zPreMeetingBriefUpcomingMeeting.parse({
          meetingId: canonicalUuid(r.meeting_id),
          partyId: r.party_id === null ? null : canonicalUuid(r.party_id),
          dealId: r.deal_id === null ? null : canonicalUuid(r.deal_id),
          startsAt,
        }),
      );
    }
    return out;
  },
});

// User-only query: filters candidate meeting IDs through caller RLS on ludy_meetings.meeting so downgraded/private, null-start, or expired meetings never leak.
export const preMeetingBriefVisibleForUserQuery = defineQuery({
  name: 'meetings.pre_meeting_brief.visible_for_user',
  input: zPreMeetingBriefVisibleInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<PreMeetingBriefVisibleOutput> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined || input.meetingIds.length === 0) {
      return { visible: [] };
    }
    const userId = canonicalUuid(ctx.actor.userId);
    const uniqueIds = canonicalizeUuidList(input.meetingIds, MAX_VISIBLE_MEETING_IDS);
    if (uniqueIds.length === 0) return { visible: [] };
    const todayVn = vnDay(clockNow(ctx));
    // Enforced by PostgreSQL RESTRICTIVE RLS `meeting_read` on `ludy_meetings.meeting` under caller's sealed user context,
    // plus explicit defense-in-depth visibility/reader, non-null start, and text-retention checks mirroring `meeting_read`.
    const { rows } = await sql<{ id: string; starts_at: Date | string | null }>`
      SELECT m.id, m.started_at AS starts_at
      FROM ludy_meetings.meeting m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.id = ANY(${uniqueIds}::uuid[])
        AND m.ended_at IS NULL
        AND m.started_at IS NOT NULL
        AND (m.text_retention_date IS NULL OR m.text_retention_date > ${todayVn}::date)
        AND (
          m.visibility = 'org'
          OR m.recorder_user_id = ${userId}::uuid
          OR EXISTS (
            SELECT 1
            FROM ludy_meetings.meeting_reader r
            WHERE r.org_id = m.org_id
              AND r.meeting_id = m.id
              AND r.user_id = ${userId}::uuid
          )
        )`.execute(ctx.trx);
    const seen = new Set<string>();
    const visible: PreMeetingBriefVisibleOutput['visible'] = [];
    for (const r of rows) {
      const startsAt = toSafeIsoTimestamp(r.starts_at);
      if (!startsAt) continue;
      const id = canonicalUuid(r.id);
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      visible.push({ id, startsAt });
    }
    return zPreMeetingBriefVisibleOutput.parse({ visible });
  },
});

export const preMeetingBriefSourceQueries = [preMeetingBriefUpcomingQuery, preMeetingBriefVisibleForUserQuery];
