// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C): Meetings side of attaching published interview or 1:1 meeting
// minutes to an HR candidate or employee record. Copies only published summary, decisions,
// and action items (never transcript, chapters, audio, video, or draft), stores an id-only
// marker visible solely to the recorder, owners, and admins (M6), and leaves the HR copy
// untouched when a meeting is deleted or redacted.
import type { MemberRole } from '@ludy/db';
import { readHrMinutesAttach } from '@ludy/kernel';
import {
  HR_MINUTES_APPROVED_NOTICE_VERSIONS,
  zMeetingsAttachHrInput,
  zMeetingsAttachHrResult,
  zMeetingsDetachHrInput,
  zMeetingsDetachHrResult,
  zMeetingsHrLinksInput,
  zMeetingsHrLinksResult,
  zMeetingsHrStatusInput,
  zMeetingsHrStatusResult,
  type HrMinutesCopyActionItem,
  type HrMinutesCopyCreateResult,
  type HrMinutesCopyFeature,
  type HrMinutesCopyLanguage,
  type HrMinutesCopySourceStatus,
  type MeetingsAttachHrResult,
  type MeetingsDetachHrResult,
  type MeetingsHrLinksResult,
  type MeetingsHrStatusResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, sha256Hex, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockMeeting, openMeeting, userOf } from './transcript.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
type Trx = QueryContext['trx'];

function normalizeFeature(feature: string): HrMinutesCopyFeature {
  if (feature === 'manual' || feature === 'meetings.summary' || feature === 'meetings.live_notes') {
    return feature;
  }
  return 'meetings.summary';
}

function normalizeLanguage(language: string): HrMinutesCopyLanguage {
  return language === 'en' ? 'en' : 'vi';
}

function normalizeDecisions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .slice(0, 50)
    .map((item) => item.slice(0, 1000));
}

interface PublishedMinutesSnapshot {
  language: HrMinutesCopyLanguage;
  summary: string;
  decisions: string[];
  actionItems: HrMinutesCopyActionItem[];
  feature: HrMinutesCopyFeature;
  minutesKey: string;
}

export function computeHrMinutesKey(payload: {
  language: HrMinutesCopyLanguage;
  summary: string;
  decisions: readonly string[];
  actionItems: readonly HrMinutesCopyActionItem[];
  feature: HrMinutesCopyFeature;
}): string {
  return sha256Hex(
    JSON.stringify([
      'hr_minutes_copy',
      payload.language,
      payload.summary,
      payload.decisions,
      payload.actionItems,
      payload.feature,
    ]),
  );
}

async function readPublishedSnapshot(
  trx: Trx,
  orgId: string,
  meetingId: string,
  meetingLanguage: string,
): Promise<PublishedMinutesSnapshot | null> {
  const result = await trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['summary', 'decisions', 'feature'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .executeTakeFirst();

  if (!result || result.summary.trim() === '') return null;

  const items = await trx
    .selectFrom('ludy_meetings.action_item')
    .select(['title', 'who_drafted', 'when_drafted'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .execute();

  const language = normalizeLanguage(meetingLanguage);
  const summary = result.summary.trim().slice(0, 8000);
  const decisions = normalizeDecisions(result.decisions);
  const actionItems: HrMinutesCopyActionItem[] = items.slice(0, 200).map((item) => ({
    title: item.title.slice(0, 300),
    who: (item.who_drafted ?? '').slice(0, 200),
    when: (item.when_drafted ?? '').slice(0, 200),
  }));
  const feature = normalizeFeature(result.feature);
  const minutesKey = computeHrMinutesKey({ language, summary, decisions, actionItems, feature });
  return { language, summary, decisions, actionItems, feature, minutesKey };
}

async function readPublishedSnapshotsBatch(
  trx: Trx,
  orgId: string,
  meetings: ReadonlyArray<{ id: string; language: string }>,
): Promise<Map<string, PublishedMinutesSnapshot | null>> {
  const map = new Map<string, PublishedMinutesSnapshot | null>();
  if (meetings.length === 0) return map;
  const ids = meetings.map((m) => m.id);
  const [results, items] = await Promise.all([
    trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'summary', 'decisions', 'feature'])
      .where('org_id', '=', orgId)
      .where('meeting_id', 'in', ids)
      .where('stage', '=', 'published')
      .execute(),
    trx
      .selectFrom('ludy_meetings.action_item')
      .select(['meeting_id', 'title', 'who_drafted', 'when_drafted'])
      .where('org_id', '=', orgId)
      .where('meeting_id', 'in', ids)
      .where('stage', '=', 'published')
      .orderBy('transcript_seconds')
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  ]);

  const resultByMeeting = new Map(results.map((r) => [r.meeting_id, r]));
  const itemsByMeeting = new Map<string, Array<{ title: string; who_drafted: string | null; when_drafted: string | null }>>();
  for (const item of items) {
    let bucket = itemsByMeeting.get(item.meeting_id);
    if (!bucket) {
      bucket = [];
      itemsByMeeting.set(item.meeting_id, bucket);
    }
    if (bucket.length < 200) bucket.push(item);
  }

  for (const m of meetings) {
    const result = resultByMeeting.get(m.id);
    if (!result || result.summary.trim() === '') {
      map.set(m.id, null);
      continue;
    }
    const language = normalizeLanguage(m.language);
    const summary = result.summary.trim().slice(0, 8000);
    const decisions = normalizeDecisions(result.decisions);
    const actionItems: HrMinutesCopyActionItem[] = (itemsByMeeting.get(m.id) ?? []).map((item) => ({
      title: item.title.slice(0, 300),
      who: (item.who_drafted ?? '').slice(0, 200),
      when: (item.when_drafted ?? '').slice(0, 200),
    }));
    const feature = normalizeFeature(result.feature);
    const minutesKey = computeHrMinutesKey({ language, summary, decisions, actionItems, feature });
    map.set(m.id, { language, summary, decisions, actionItems, feature, minutesKey });
  }
  return map;
}

async function memberRole(trx: Trx, orgId: string, userId: string): Promise<MemberRole | null> {
  const row = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', orgId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return row?.role ?? null;
}

/**
 * Builds Meetings HR-attach commands. Production callers always pass the frozen `HR_MINUTES_APPROVED_NOTICE_VERSIONS`.
 */
export function buildMeetingsHrAttachCommands(
  approvedNoticeVersions: readonly string[] = HR_MINUTES_APPROVED_NOTICE_VERSIONS,
) {
  const attachHr = defineCommand({
    name: 'meetings.minutes.attach_hr',
    input: zMeetingsAttachHrInput,
    risk: 'R2',
    sideEffect: 'internal',
    access: WRITERS,
    target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
    handler: async (ctx: CommandContext, input): Promise<MeetingsAttachHrResult> => {
      const userId = userOf(ctx.actor);

      if (!(await readHrMinutesAttach(ctx.trx, ctx.orgId))) {
        throw new DomainError('HR_MINUTES_OFF', 409, 'Tổ chức chưa bật gắn biên bản vào hồ sơ nhân sự');
      }
      if (!approvedNoticeVersions.includes(input.consentNoticeVersion)) {
        throw new DomainError(
          'HR_MINUTES_LEGAL_SIGNOFF_MISSING',
          409,
          'Phiên bản thông báo đồng ý chưa được phê duyệt pháp lý PDPL',
        );
      }

      const role = await memberRole(ctx.trx, ctx.orgId, userId);
      if (role !== 'owner' && role !== 'admin') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ sở hữu hoặc quản trị viên mới gắn được biên bản vào hồ sơ nhân sự',
        );
      }

      const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
      if (meeting.recorder_user_id !== userId) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới gắn được biên bản vào hồ sơ nhân sự');
      }

      await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
      const mtgRow = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['visibility', 'language'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirstOrThrow();

      if (mtgRow.visibility !== 'attendees') {
        throw new DomainError(
          'HR_MINUTES_MEETING_VISIBILITY',
          422,
          'Chỉ gắn được biên bản của cuộc họp giới hạn cho người tham dự',
        );
      }

      if (!ctx.installed('hr')) {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Nhân sự chưa được cài đặt trong hệ thống');
      }

      const published = await readPublishedSnapshot(ctx.trx, ctx.orgId, input.meetingId, mtgRow.language);
      if (!published) {
        throw new DomainError(
          'MINUTES_NOT_PUBLISHED',
          409,
          'Cuộc họp này chưa có biên bản đã công bố để gắn vào hồ sơ nhân sự',
        );
      }

      const created = await ctx.run<HrMinutesCopyCreateResult>('hr.minutes_copy.create', {
        kind: input.kind,
        targetId: input.targetId,
        meetingId: input.meetingId,
        language: published.language,
        minutesKey: published.minutesKey,
        summary: published.summary,
        decisions: published.decisions,
        actionItems: published.actionItems,
        feature: published.feature,
        consentMethod: input.consentMethod,
        consentConfirmedAt: ctx.now.toISOString(),
        consentNoticeVersion: input.consentNoticeVersion,
        consentSubjectName: input.consentSubjectName,
        ...(input.confirmRepeat ? { confirmRepeat: true } : {}),
      });

      if (created.replacedCopyId) {
        await ctx.trx
          .deleteFrom('ludy_meetings.minutes_hr_link')
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .where('copy_id', '=', created.replacedCopyId)
          .execute();
      }

      const link = await ctx.trx
        .insertInto('ludy_meetings.minutes_hr_link')
        .values({
          org_id: ctx.orgId,
          meeting_id: input.meetingId,
          copy_id: created.copyId,
          created_by: userId,
          created_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      ctx.audit({
        meetingId: input.meetingId,
        copyId: created.copyId,
        linkId: link.id,
        kind: input.kind,
        language: published.language,
        consentMethod: input.consentMethod,
        consentNoticeVersion: input.consentNoticeVersion,
        replaced: created.replaced,
      });

      return zMeetingsAttachHrResult.parse({
        copyId: created.copyId,
        linkId: link.id,
        meetingId: input.meetingId,
        kind: input.kind,
        targetId: input.targetId,
        minutesKey: published.minutesKey,
        replaced: created.replaced,
      });
    },
  });

  const detachHr = defineCommand({
    name: 'meetings.minutes.detach_hr',
    runsWhenOff: 'Detaches an attached HR copy of meeting minutes while Teamwork is off (#5914)',
    input: zMeetingsDetachHrInput,
    risk: 'R2',
    sideEffect: 'internal',
    access: WRITERS,
    target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
    handler: async (ctx: CommandContext, input): Promise<MeetingsDetachHrResult> => {
      const userId = userOf(ctx.actor);
      const [meeting, role] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_meetings.meeting')
          .select(['recorder_user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.meetingId)
          .executeTakeFirst(),
        memberRole(ctx.trx, ctx.orgId, userId),
      ]);

      const isManager = role === 'owner' || role === 'admin';
      const isRecorder = meeting?.recorder_user_id === userId;
      if (!isManager && !isRecorder) {
        if (!meeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp này');
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ người ghi cuộc họp, chủ sở hữu hoặc quản trị viên mới gỡ được liên kết hồ sơ nhân sự',
        );
      }

      const deleted = await ctx.trx
        .deleteFrom('ludy_meetings.minutes_hr_link')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('copy_id', '=', input.copyId)
        .returning('id')
        .executeTakeFirst();

      if (!deleted) {
        throw new DomainError('HR_MINUTES_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết hồ sơ nhân sự này');
      }

      ctx.audit({
        meetingId: input.meetingId,
        copyId: input.copyId,
        linkId: deleted.id,
      });

      if (ctx.installed('hr')) {
        await ctx.tryRun(
          'hr.minutes_copy.delete',
          { copyId: input.copyId },
          {
            recover: (refusal) =>
              refusal.code === 'HR_MINUTES_COPY_NOT_FOUND' ||
              refusal.code === 'COMMAND_NOT_FOUND' ||
              refusal.code === 'MODULE_OFF',
          },
        );
      }

      return zMeetingsDetachHrResult.parse({
        meetingId: input.meetingId,
        copyId: input.copyId,
        detached: true,
      });
    },
  });

  return [attachHr, detachHr];
}

/**
 * Builds Meetings HR-attach queries. Production callers always pass the frozen `HR_MINUTES_APPROVED_NOTICE_VERSIONS`.
 */
export function buildMeetingsHrAttachQueries(
  approvedNoticeVersions: readonly string[] = HR_MINUTES_APPROVED_NOTICE_VERSIONS,
) {
  const legalSignOffReady = approvedNoticeVersions.some((v) => v.trim() !== '');

  const hrLinks = defineQuery({
    name: 'meetings.minutes.hr_links',
    input: zMeetingsHrLinksInput,
    access: WRITERS,
    handler: async (ctx, input): Promise<MeetingsHrLinksResult> => {
      const userId = userOf(ctx.actor);
      const [meeting, role] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_meetings.meeting')
          .select(['recorder_user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.meetingId)
          .executeTakeFirst(),
        memberRole(ctx.trx, ctx.orgId, userId),
      ]);

      const isManager = role === 'owner' || role === 'admin';
      const isRecorder = meeting?.recorder_user_id === userId;
      if (!isManager && !isRecorder) {
        if (!meeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp này');
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ người ghi cuộc họp, chủ sở hữu hoặc quản trị viên mới xem được trạng thái gắn hồ sơ nhân sự',
        );
      }

      const [enabled, rows] = await Promise.all([
        readHrMinutesAttach(ctx.trx, ctx.orgId),
        ctx.trx
          .selectFrom('ludy_meetings.minutes_hr_link')
          .select(['id', 'copy_id', 'created_at'])
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(50)
          .execute(),
      ]);

      return zMeetingsHrLinksResult.parse({
        enabled,
        legalSignOffReady,
        items: rows.map((r) => ({
          id: r.id,
          copyId: r.copy_id,
          createdAt: new Date(r.created_at).toISOString(),
        })),
      });
    },
  });

  // Metadata-only source status check (current, republished, redacted, erased) without returning any meeting text.
  const hrStatus = defineQuery({
    name: 'meetings.minutes.hr_status',
    input: zMeetingsHrStatusInput,
    access: MANAGERS,
    handler: async (ctx, input): Promise<MeetingsHrStatusResult> => {
      const userId = userOf(ctx.actor);
      const role = await memberRole(ctx.trx, ctx.orgId, userId);
      if (role !== 'owner' && role !== 'admin') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được trạng thái biên bản');
      }
      if (input.items.length === 0) return { items: [] };

      const copyIds = [...new Set(input.items.map((item) => item.copyId))];
      const meetingIds = [...new Set(input.items.map((item) => item.meetingId))];

      const [linkRows, auditRows, readableMeetings] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_meetings.minutes_hr_link')
          .select(['copy_id', 'meeting_id'])
          .where('org_id', '=', ctx.orgId)
          .where('copy_id', 'in', copyIds)
          .execute(),
        ctx.trx
          .selectFrom('ludy_kernel.audit_event')
          .select(['target_id', 'command', 'occurred_at'])
          .where('org_id', '=', ctx.orgId)
          .where('target_type', '=', 'meetings.meeting')
          .where('target_id', 'in', meetingIds)
          .where('outcome', '=', 'ok')
          .where('command', 'in', ['meetings.transcript.redact', 'meetings.result.publish'])
          .execute(),
        ctx.trx
          .selectFrom('ludy_meetings.meeting')
          .select(['id', 'language'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', meetingIds)
          .execute(),
      ]);

      const liveCopySet = new Set(linkRows.map((r) => r.copy_id));
      const readableLanguageByMeeting = new Map(readableMeetings.map((m) => [m.id, m.language]));
      const snapshotByMeeting = await readPublishedSnapshotsBatch(ctx.trx, ctx.orgId, readableMeetings);

      const eventsByMeeting = new Map<string, { latestRedactMs: number; latestPublishMs: number }>();
      for (const ev of auditRows) {
        if (!ev.target_id) continue;
        const ms = new Date(ev.occurred_at).getTime();
        const cur = eventsByMeeting.get(ev.target_id) ?? { latestRedactMs: -1, latestPublishMs: -1 };
        if (ev.command === 'meetings.transcript.redact' && ms > cur.latestRedactMs) {
          cur.latestRedactMs = ms;
        } else if (ev.command === 'meetings.result.publish' && ms > cur.latestPublishMs) {
          cur.latestPublishMs = ms;
        }
        eventsByMeeting.set(ev.target_id, cur);
      }

      const items = input.items.map((item) => {
        let status: HrMinutesCopySourceStatus = 'current';
        if (!liveCopySet.has(item.copyId)) {
          status = 'erased';
        } else {
          const attachedMs = new Date(item.attachedAt).getTime();
          const evs = eventsByMeeting.get(item.meetingId);
          const hasRedactAfter = evs ? evs.latestRedactMs > attachedMs : false;
          const hasPublishAfter = evs ? evs.latestPublishMs > attachedMs : false;
          const redactedAfterPublish =
            hasRedactAfter && (!hasPublishAfter || (evs?.latestRedactMs ?? -1) >= (evs?.latestPublishMs ?? -1));

          if (readableLanguageByMeeting.has(item.meetingId)) {
            const snap = snapshotByMeeting.get(item.meetingId) ?? null;
            if (snap && snap.minutesKey === item.minutesKey) {
              status = 'current';
            } else if (redactedAfterPublish || !snap) {
              status = 'redacted';
            } else if (hasPublishAfter) {
              status = 'republished';
            } else {
              status = 'redacted';
            }
          } else if (redactedAfterPublish) {
            status = 'redacted';
          } else if (hasPublishAfter) {
            status = 'republished';
          } else {
            status = 'current';
          }
        }
        return { copyId: item.copyId, status };
      });

      return zMeetingsHrStatusResult.parse({ items });
    },
  });

  return [hrLinks, hrStatus];
}

export const meetingsHrAttachCommands = buildMeetingsHrAttachCommands();
export const meetingsHrAttachQueries = buildMeetingsHrAttachQueries();
