// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub Slice 1 commands (Epic #13354, Refs #13369, plan docs/plan/meetings-integrations.md section 12):
// - meetings.hub.schedule: schedules a meeting on Unified Calendar with optional provider link / manual fallback /
//   Google Calendar conference write-back, and optional AI Minutes auto-attach via ludy_meetings.meeting_link.
// - meetings.hub.start_instant: starts an instant meeting card + calendar event + optional AI Minutes record.
// - meetings.hub.join_by_link: validates and normalizes a Meet/Zoom/Teams URL, attaches to an existing or new
//   calendar event and optional AI Minutes session.
// Safety boundary (Owner Decision A2): safe internal linkage and AI Minutes attachment run automatically when
// enabled by the member; outbound invites/messages are never sent automatically (outboundInvitesSent: false).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  captureCallOf,
  joinServiceFromUrl,
  zMeetingHubJoinByLinkInput,
  zMeetingHubScheduleInput,
  zMeetingHubStartInstantInput,
  type CalendarEventView,
  type CaptureCall,
  type CapturePlatform,
  type MeetingHubJoinByLinkResult,
  type MeetingHubProvider,
  type MeetingHubScheduleResult,
  type MeetingHubStartInstantResult,
  type MeetingPlatform,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { createMeetingRow } from './meeting-core.ts';
import { clockNow, openMeeting } from './transcript.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const TWO_HOURS_MS = 2 * 60 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const JOIN_EVENT_SCAN_LIMIT = 100;

function userOf(actor: CommandContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  return actor.userId;
}

function normalizeId(id: string): string {
  return id.trim().toLowerCase();
}

function providerForJoinService(service: MeetingPlatform): CapturePlatform {
  switch (service) {
    case 'meet':
      return 'google_meet';
    case 'zoom':
      return 'zoom';
    case 'teams':
      return 'microsoft_teams';
  }
}

function assertProviderMatchesJoinUrl(provider: MeetingHubProvider, joinUrl: string | null): void {
  if (joinUrl === null || provider === 'manual') return;
  const service = joinServiceFromUrl(joinUrl);
  if (provider === 'sandbox') {
    if (service === null) {
      throw new DomainError('JOIN_URL_PROVIDER_MISMATCH', 422, 'Liên kết tham gia không khớp với nhà cung cấp cuộc họp đã chọn');
    }
    return;
  }
  if (service === null || providerForJoinService(service) !== provider) {
    throw new DomainError('JOIN_URL_PROVIDER_MISMATCH', 422, 'Liên kết tham gia không khớp với nhà cung cấp cuộc họp đã chọn');
  }
}

function defaultJoinTitle(service: MeetingPlatform): string {
  switch (service) {
    case 'meet':
      return 'Cuộc họp Google Meet';
    case 'zoom':
      return 'Cuộc họp Zoom';
    case 'teams':
      return 'Cuộc họp Microsoft Teams';
  }
}

function sameCaptureCall(a: CaptureCall | null, b: CaptureCall | null): boolean {
  return a !== null && b !== null && a.platform === b.platform && a.id === b.id;
}

function sameJoinTarget(existingUrl: string, incomingUrl: string, incomingCall: CaptureCall | null): boolean {
  if (existingUrl === incomingUrl) return true;
  if (incomingCall === null) return false;
  return sameCaptureCall(incomingCall, captureCallOf(existingUrl));
}

async function stampHubMeetingFields(
  ctx: CommandContext,
  meetingId: string,
  fields: {
    meetingProvider: MeetingHubProvider;
    externalMeetingId: string | null;
    autoAttachMinutes: boolean;
  },
): Promise<void> {
  await ctx.trx
    .updateTable('ludy_meetings.meeting')
    .set({
      meeting_provider: fields.meetingProvider,
      external_meeting_id: fields.externalMeetingId,
      auto_attach_minutes: fields.autoAttachMinutes,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .execute();
}

async function linkMeetingToCalendarEvent(
  ctx: CommandContext,
  meetingId: string,
  calendarEventId: string,
  userId: string,
): Promise<void> {
  await ctx.trx
    .insertInto('ludy_meetings.meeting_link')
    .values({
      org_id: ctx.orgId,
      id: randomUUID(),
      meeting_id: meetingId,
      party_id: null,
      deal_id: null,
      project_id: null,
      calendar_event_id: calendarEventId,
      created_by: userId,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
}

export const meetingsHubSchedule = defineCommand({
  name: 'meetings.hub.schedule',
  input: zMeetingHubScheduleInput,
  // Delegates calendar creation to kernel.calendar.event.add (R2/external).
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  handler: async (ctx, input): Promise<MeetingHubScheduleResult> => {
    const userId = userOf(ctx.actor);
    const resolvedJoinUrl = input.joinUrl ?? null;
    assertProviderMatchesJoinUrl(input.provider, resolvedJoinUrl);
    const hasJoinLink = (input.joinUrl?.length ?? 0) > 0;
    const conferencePending = Boolean(input.requestCalendarConference && !hasJoinLink);
    const syncExternal = Boolean(input.syncExternal || conferencePending);

    const calendarEvent = await ctx.run<CalendarEventView>('kernel.calendar.event.add', {
      kind: 'manual',
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      timeZone: input.timeZone,
      title: input.title,
      joinUrl: resolvedJoinUrl,
      syncExternal,
      ...(conferencePending ? { conference: true } : {}),
      ...(input.attendeeUserIds !== undefined ? { attendeeUserIds: input.attendeeUserIds } : {}),
    });

    const externalMeetingId = input.externalMeetingId ?? null;
    let meetingId: string | null = null;
    if (input.autoAttachMinutes) {
      const scheduledStart = new Date(input.startsAt);
      // Anchor retention to max(now, scheduledStart) so a meeting scheduled >30 days ahead does not expire before it begins.
      const retentionFrom = scheduledStart.getTime() > ctx.now.getTime() ? scheduledStart : ctx.now;
      meetingId = await createMeetingRow(ctx, {
        userId,
        title: input.title,
        language: input.language,
        visibility: input.visibility,
        startedAt: scheduledStart,
        retentionFrom,
        lengthSeconds: null,
        keepVideo: false,
        liveNotes: false,
        summaryTemplate: input.summaryTemplate,
        consentMethod: input.consentMethod,
        consentNoticeVersion: input.consentNoticeVersion,
        readerUserIds: input.visibility === 'attendees' ? input.attendeeUserIds : undefined,
        extensionTokenId: null,
      });
      await stampHubMeetingFields(ctx, meetingId, {
        meetingProvider: input.provider,
        externalMeetingId,
        autoAttachMinutes: true,
      });
      await linkMeetingToCalendarEvent(ctx, meetingId, calendarEvent.id, userId);
    }

    const joinService = resolvedJoinUrl ? joinServiceFromUrl(resolvedJoinUrl) : null;
    const fallbackMode: MeetingHubScheduleResult['fallbackMode'] =
      input.provider !== 'manual' && hasJoinLink
        ? 'provider'
        : conferencePending
          ? 'calendar_conference'
          : hasJoinLink
            ? 'manual_link'
            : 'ludy_card';

    // Audit IDs and modes only: never log title, joinUrl, externalMeetingId, or attendee PII.
    ctx.audit({
      calendarEventId: calendarEvent.id,
      meetingId,
      meetingProvider: input.provider,
      autoAttachMinutes: input.autoAttachMinutes,
      conferencePending,
      fallbackMode,
      outboundInvitesSent: false,
    });

    return {
      calendarEvent,
      meetingId,
      meetingProvider: input.provider,
      externalMeetingId,
      joinUrl: resolvedJoinUrl,
      joinService,
      autoAttachMinutes: input.autoAttachMinutes,
      conferencePending,
      fallbackMode,
      outboundInvitesSent: false,
    };
  },
});

export const meetingsHubStartInstant = defineCommand({
  name: 'meetings.hub.start_instant',
  input: zMeetingHubStartInstantInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  handler: async (ctx, input): Promise<MeetingHubStartInstantResult> => {
    const userId = userOf(ctx.actor);
    const title = input.title?.trim() || 'Cuộc họp nhanh';
    const startsAt = ctx.now.toISOString();
    const endsAt = new Date(ctx.now.getTime() + input.durationMinutes * 60_000).toISOString();
    const resolvedJoinUrl = input.joinUrl ?? null;
    assertProviderMatchesJoinUrl(input.provider, resolvedJoinUrl);
    const externalMeetingId = input.externalMeetingId ?? null;

    const calendarEvent = await ctx.run<CalendarEventView>('kernel.calendar.event.add', {
      kind: 'manual',
      startsAt,
      endsAt,
      timeZone: input.timeZone,
      title,
      joinUrl: resolvedJoinUrl,
      syncExternal: false,
      ...(input.attendeeUserIds !== undefined ? { attendeeUserIds: input.attendeeUserIds } : {}),
    });

    let meetingId: string | null = null;
    if (input.autoAttachMinutes) {
      meetingId = await createMeetingRow(ctx, {
        userId,
        title,
        language: input.language,
        visibility: input.visibility,
        startedAt: ctx.now,
        retentionFrom: ctx.now,
        lengthSeconds: null,
        keepVideo: false,
        liveNotes: false,
        summaryTemplate: input.summaryTemplate,
        consentMethod: input.consentMethod,
        consentNoticeVersion: input.consentNoticeVersion,
        readerUserIds: input.visibility === 'attendees' ? input.attendeeUserIds : undefined,
        extensionTokenId: null,
      });
      await stampHubMeetingFields(ctx, meetingId, {
        meetingProvider: input.provider,
        externalMeetingId,
        autoAttachMinutes: true,
      });
      await linkMeetingToCalendarEvent(ctx, meetingId, calendarEvent.id, userId);
    }

    const joinService = resolvedJoinUrl ? joinServiceFromUrl(resolvedJoinUrl) : null;
    const fallbackMode: MeetingHubStartInstantResult['fallbackMode'] =
      input.provider !== 'manual' && resolvedJoinUrl !== null
        ? 'provider'
        : resolvedJoinUrl !== null
          ? 'manual_link'
          : 'ludy_card';

    ctx.audit({
      calendarEventId: calendarEvent.id,
      meetingId,
      meetingProvider: input.provider,
      autoAttachMinutes: input.autoAttachMinutes,
      fallbackMode,
      outboundInvitesSent: false,
    });

    return {
      calendarEvent,
      meetingId,
      meetingProvider: input.provider,
      externalMeetingId,
      joinUrl: resolvedJoinUrl,
      joinService,
      autoAttachMinutes: input.autoAttachMinutes,
      fallbackMode,
      outboundInvitesSent: false,
    };
  },
});

export const meetingsHubJoinByLink = defineCommand({
  name: 'meetings.hub.join_by_link',
  input: zMeetingHubJoinByLinkInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  handler: async (ctx, input): Promise<MeetingHubJoinByLinkResult> => {
    const userId = userOf(ctx.actor);
    const joinService = joinServiceFromUrl(input.joinUrl);
    if (joinService === null) {
      throw new DomainError('INVALID_JOIN_URL', 422, 'Liên kết tham gia cuộc họp phải là URL hợp lệ của Google Meet, Zoom hoặc Microsoft Teams');
    }
    const call = captureCallOf(input.joinUrl);
    const meetingProvider: CapturePlatform = call?.platform ?? providerForJoinService(joinService);

    let calendarEventId: string;
    let createdEvent = false;
    let eventTitle: string | null = null;

    if (input.calendarEventId !== undefined) {
      const requestedEventId = normalizeId(input.calendarEventId);
      const found = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event')
        .select(['id', 'kind', 'title', 'join_url'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', requestedEventId)
        .where('user_id', '=', userId)
        .where('status', '=', 'active')
        .where('kind', 'in', ['manual', 'booking'])
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('CALENDAR_EVENT_NOT_FOUND', 404, 'Không tìm thấy sự kiện lịch để gắn liên kết cuộc họp');
      }
      if (found.join_url !== null && !sameJoinTarget(found.join_url, input.joinUrl, call)) {
        throw new DomainError(
          'CALENDAR_EVENT_JOIN_URL_MISMATCH',
          409,
          'Sự kiện lịch này đã có liên kết phòng họp khác; hãy chọn đúng sự kiện hoặc cập nhật liên kết trước khi tham gia',
        );
      }
      if (found.join_url === null && found.kind === 'manual') {
        await ctx.run<CalendarEventView>('kernel.calendar.event.update', {
          eventId: found.id,
          joinUrl: input.joinUrl,
        });
      }
      calendarEventId = found.id;
      eventTitle = found.title;
    } else {
      // Serialize concurrent join_by_link clicks for the same member + meeting link so at most one event is created.
      const joinTargetKey = call ? `${call.platform}:${call.id}` : input.joinUrl;
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.meetings_hub_join_url:${ctx.orgId}:${userId}:${joinTargetKey}`}, 0))`.execute(ctx.trx);
      const nowMs = ctx.now.getTime();
      const windowStart = new Date(nowMs - TWO_HOURS_MS);
      const windowEnd = new Date(nowMs + TWO_HOURS_MS);
      const candidates = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event')
        .select(['id', 'title', 'join_url', 'starts_at', 'ends_at'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .where('status', '=', 'active')
        .where('kind', 'in', ['manual', 'booking'])
        .where('starts_at', '<', windowEnd)
        .where('ends_at', '>', windowStart)
        .where('join_url', 'is not', null)
        .orderBy('starts_at', 'asc')
        .orderBy('id', 'asc')
        .limit(JOIN_EVENT_SCAN_LIMIT)
        .execute();
      const matches = candidates.filter(
        (c) => c.join_url !== null && sameJoinTarget(c.join_url, input.joinUrl, call),
      );
      let matched = matches.length === 1 ? matches[0] : undefined;
      if (matches.length > 1) {
        // When recurring or back-to-back events share one room link, prefer a uniquely ongoing event; otherwise require explicit calendarEventId.
        const ongoing = matches.filter(
          (c) => new Date(c.starts_at).getTime() <= nowMs && new Date(c.ends_at).getTime() >= nowMs,
        );
        if (ongoing.length === 1) {
          matched = ongoing[0];
        } else {
          throw new DomainError(
            'MEETING_HUB_AMBIGUOUS_EVENT',
            409,
            'Có nhiều sự kiện dùng chung liên kết phòng họp trong khung giờ này; hãy chọn cụ thể sự kiện cần gắn',
          );
        }
      }
      if (matched) {
        calendarEventId = matched.id;
        eventTitle = matched.title;
      } else {
        const title = input.title?.trim() || defaultJoinTitle(joinService);
        const created = await ctx.run<CalendarEventView>('kernel.calendar.event.add', {
          kind: 'manual',
          startsAt: ctx.now.toISOString(),
          endsAt: new Date(nowMs + ONE_HOUR_MS).toISOString(),
          timeZone: input.timeZone,
          title,
          joinUrl: input.joinUrl,
          syncExternal: false,
        });
        calendarEventId = created.id;
        createdEvent = true;
        eventTitle = created.title;
      }
    }

    // Serialize meeting linkage per (org, member, calendarEventId) to prevent duplicate AI Minutes rows on double-click.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.meetings_hub_join:${ctx.orgId}:${userId}:${calendarEventId}`}, 0))`.execute(ctx.trx);

    let meetingId: string | null = null;
    let createdMeeting = false;
    let effectiveAutoAttach = input.autoAttachMinutes;

    if (input.meetingId !== undefined) {
      const requestedMeetingId = normalizeId(input.meetingId);
      const existing = await openMeeting(ctx.trx, ctx.orgId, requestedMeetingId, clockNow(ctx));
      if (normalizeId(existing.recorder_user_id) !== normalizeId(userId)) {
        throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can attach a join link to this meeting');
      }
      meetingId = existing.id;
      await ctx.trx
        .updateTable('ludy_meetings.meeting')
        .set({
          meeting_provider: meetingProvider,
          ...(call?.id ? { external_meeting_id: call.id } : {}),
          auto_attach_minutes: input.autoAttachMinutes,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', meetingId)
        .execute();
      await linkMeetingToCalendarEvent(ctx, meetingId, calendarEventId, userId);
    } else {
      const linked = await ctx.trx
        .selectFrom('ludy_meetings.meeting_link as l')
        .innerJoin('ludy_meetings.meeting as m', (join) =>
          join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'),
        )
        .select(['m.id', 'm.meeting_provider', 'm.external_meeting_id', 'm.auto_attach_minutes'])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.calendar_event_id', '=', calendarEventId)
        .where('m.recorder_user_id', '=', userId)
        .orderBy('m.created_at', 'desc')
        .orderBy('m.id', 'desc')
        .limit(1)
        .executeTakeFirst();

      let reusedId: string | null = null;
      if (linked) {
        try {
          await openMeeting(ctx.trx, ctx.orgId, linked.id, clockNow(ctx));
          reusedId = linked.id;
        } catch (error: unknown) {
          if (!(error instanceof DomainError && error.code === 'MEETING_NOT_FOUND')) {
            throw error;
          }
        }
      }

      if (reusedId !== null) {
        meetingId = reusedId;
        effectiveAutoAttach = linked!.auto_attach_minutes || input.autoAttachMinutes;
        await ctx.trx
          .updateTable('ludy_meetings.meeting')
          .set({
            meeting_provider: linked!.meeting_provider ?? meetingProvider,
            external_meeting_id: linked!.external_meeting_id ?? call?.id ?? null,
            auto_attach_minutes: effectiveAutoAttach,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', meetingId)
          .execute();
      } else if (input.autoAttachMinutes) {
        const title = input.title?.trim() || eventTitle || defaultJoinTitle(joinService);
        meetingId = await createMeetingRow(ctx, {
          userId,
          title,
          language: input.language,
          visibility: input.visibility,
          startedAt: ctx.now,
          retentionFrom: ctx.now,
          lengthSeconds: null,
          keepVideo: false,
          liveNotes: false,
          summaryTemplate: input.summaryTemplate,
          consentMethod: input.consentMethod,
          consentNoticeVersion: input.consentNoticeVersion,
          readerUserIds: undefined,
          extensionTokenId: null,
        });
        await stampHubMeetingFields(ctx, meetingId, {
          meetingProvider,
          externalMeetingId: call?.id ?? null,
          autoAttachMinutes: true,
        });
        await linkMeetingToCalendarEvent(ctx, meetingId, calendarEventId, userId);
        createdMeeting = true;
      }
    }

    ctx.audit({
      calendarEventId,
      meetingId,
      createdEvent,
      createdMeeting,
      meetingProvider,
      autoAttachMinutes: effectiveAutoAttach,
    });

    return {
      calendarEventId,
      meetingId,
      createdMeeting,
      createdEvent,
      joinUrl: input.joinUrl,
      joinService,
      meetingProvider,
      call: call ? { platform: call.platform, id: call.id } : null,
      autoAttachMinutes: effectiveAutoAttach,
    };
  },
});

export const hubCommands = [meetingsHubSchedule, meetingsHubStartInstant, meetingsHubJoinByLink];
