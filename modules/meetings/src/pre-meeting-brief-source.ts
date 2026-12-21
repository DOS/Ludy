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

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// System-only worker query: lists upcoming org-visible CRM-linked meetings via metadata-scalar definer (zero text, zero private meetings).
export const preMeetingBriefUpcomingQuery = defineQuery({
  name: 'meetings.pre_meeting_brief.upcoming',
  input: zPreMeetingBriefUpcomingInput,
  access: 'system',
  handler: async (ctx, input): Promise<PreMeetingBriefUpcomingMeeting[]> => {
    if (ctx.actor.type !== 'system') return [];
    const limit = input.limit ?? 20;
    const { rows } = await sql<{
      meeting_id: string;
      party_id: string | null;
      deal_id: string | null;
      starts_at: Date | string;
    }>`
      SELECT meeting_id, party_id, deal_id, starts_at
      FROM ludy_meetings.pre_meeting_brief_upcoming(
        ${ctx.orgId}::uuid,
        ${input.from}::timestamptz,
        ${input.to}::timestamptz,
        ${limit}::int
      )`.execute(ctx.trx);

    return rows.map((r) =>
      zPreMeetingBriefUpcomingMeeting.parse({
        meetingId: r.meeting_id,
        partyId: r.party_id,
        dealId: r.deal_id,
        startsAt: (r.starts_at instanceof Date ? r.starts_at : new Date(r.starts_at)).toISOString(),
      }),
    );
  },
});

// User-only query: filters candidate meeting IDs through caller RLS on ludy_meetings.meeting so downgraded/private or deleted meetings never leak.
export const preMeetingBriefVisibleForUserQuery = defineQuery({
  name: 'meetings.pre_meeting_brief.visible_for_user',
  input: zPreMeetingBriefVisibleInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<PreMeetingBriefVisibleOutput> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined || input.meetingIds.length === 0) {
      return { visible: [] };
    }
    const userId = ctx.actor.userId;
    const uniqueIds = [...new Set(input.meetingIds)];
    // Enforced by PostgreSQL RESTRICTIVE RLS `meeting_read` on `ludy_meetings.meeting` under caller's sealed user context,
    // plus explicit defense-in-depth visibility/reader check mirroring `meeting_read`.
    const { rows } = await sql<{ id: string; starts_at: Date | string }>`
      SELECT m.id, m.started_at AS starts_at
      FROM ludy_meetings.meeting m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.id = ANY(${uniqueIds}::uuid[])
        AND m.ended_at IS NULL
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
    return zPreMeetingBriefVisibleOutput.parse({
      visible: rows.map((r) => ({
        id: r.id,
        startsAt: (r.starts_at instanceof Date ? r.starts_at : new Date(r.starts_at)).toISOString(),
      })),
    });
  },
});

export const preMeetingBriefSourceQueries = [preMeetingBriefUpcomingQuery, preMeetingBriefVisibleForUserQuery];
