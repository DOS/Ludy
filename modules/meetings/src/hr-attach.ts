// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C): Meetings side of attaching published interview or 1:1 meeting
// minutes to an HR candidate or employee record. Copies only published summary, decisions,
// and action items (never transcript, chapters, audio, video, or draft), stores an id-only
// marker visible solely to the recorder, owners, and admins (M6), and leaves the HR copy
// untouched when a meeting is deleted or redacted.
import { sql } from 'kysely';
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
import { dayText, vnDay } from './retention.ts';
import { clockNow, lockMeeting, openMeeting, stripUnsafeUnicode, userOf } from './transcript.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const MAX_ACTION_ITEMS = 200;
const HR_LINKS_LIMIT = 50;
const HR_STATUS_AUDIT_COMMANDS = ['meetings.transcript.redact', 'meetings.result.publish'] as const;
type Trx = QueryContext['trx'];

function sameUuid(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Converts a DB timestamp (`Date`, ISO string, or finite epoch ms) to ISO 8601 without throwing `RangeError`, falling back to empty string when invalid. */
export function safeIsoTimestamp(raw: unknown): string {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? raw.toISOString() : '';
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed.toISOString() : '';
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed.toISOString() : '';
  }
  return '';
}

function hasVisibleSummary(raw: string): boolean {
  return stripUnsafeUnicode(raw).length > 0;
}

function clipUtf16(value: string, max: number): string {
  if (max <= 0) return '';
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  return last >= 0xd800 && last <= 0xdbff ? value.slice(0, max - 1) : value.slice(0, max);
}

async function lockHrAttach(trx: Trx, orgId: string, meetingId: string): Promise<void> {
  const key = sql`pg_catalog.hashtextextended(${`meetings.hr_attach:${orgId.toLowerCase()}:${meetingId.toLowerCase()}`}, 0)`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(${key})`.execute(trx);
}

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
    .map((item) => clipUtf16(item, 1000));
}

interface PublishedResultRow {
  summary: string;
  decisions: unknown;
  feature: string;
}

interface PublishedActionItemRow {
  title: string;
  who_drafted: string | null;
  when_drafted: string | null;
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

function buildPublishedSnapshot(
  meetingLanguage: string,
  result: PublishedResultRow | undefined,
  items: readonly PublishedActionItemRow[],
): PublishedMinutesSnapshot | null {
  if (!result || !hasVisibleSummary(result.summary)) return null;
  const trimmedSummary = result.summary.trim();
  const language = normalizeLanguage(meetingLanguage);
  const summary = clipUtf16(trimmedSummary, 8000).trim();
  if (summary === '' || !hasVisibleSummary(summary)) return null;
  const decisions = normalizeDecisions(result.decisions);
  const actionItems: HrMinutesCopyActionItem[] = items.slice(0, MAX_ACTION_ITEMS).map((item) => ({
    title: clipUtf16(item.title, 300),
    who: clipUtf16(item.who_drafted ?? '', 200),
    when: clipUtf16(item.when_drafted ?? '', 200),
  }));
  const feature = normalizeFeature(result.feature);
  const minutesKey = computeHrMinutesKey({ language, summary, decisions, actionItems, feature });
  return { language, summary, decisions, actionItems, feature, minutesKey };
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

  if (!result || !hasVisibleSummary(result.summary)) return null;

  const items = await trx
    .selectFrom('ludy_meetings.action_item')
    .select(['title', 'who_drafted', 'when_drafted'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .limit(MAX_ACTION_ITEMS)
    .execute();

  return buildPublishedSnapshot(meetingLanguage, result, items);
}

async function readPublishedSnapshotsBatch(
  trx: Trx,
  orgId: string,
  meetings: ReadonlyArray<{ id: string; language: string }>,
): Promise<Map<string, PublishedMinutesSnapshot | null>> {
  const map = new Map<string, PublishedMinutesSnapshot | null>();
  if (meetings.length === 0) return map;
  const ids = [...new Set(meetings.map((m) => m.id.toLowerCase()))];

  const results = await trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['meeting_id', 'summary', 'decisions', 'feature'])
    .where('org_id', '=', orgId)
    .where('meeting_id', 'in', ids)
    .where('stage', '=', 'published')
    .limit(ids.length)
    .execute();

  const resultByMeeting = new Map(results.map((r) => [r.meeting_id.toLowerCase(), r]));
  const validMeetingIds = [
    ...new Set(results.filter((r) => hasVisibleSummary(r.summary)).map((r) => r.meeting_id.toLowerCase())),
  ];

  const itemsByMeeting = new Map<string, PublishedActionItemRow[]>();
  if (validMeetingIds.length > 0) {
    const maxActionRows = validMeetingIds.length * MAX_ACTION_ITEMS;
    const itemResult = await sql<{
      meeting_id: string;
      title: string;
      who_drafted: string | null;
      when_drafted: string | null;
    }>`
      SELECT x.meeting_id, x.title, x.who_drafted, x.when_drafted
        FROM (
          SELECT a.meeting_id, a.title, a.who_drafted, a.when_drafted,
                 row_number() OVER (
                   PARTITION BY a.meeting_id
                   ORDER BY a.transcript_seconds, a.created_at, a.id
                 ) AS rn
            FROM ludy_meetings.action_item a
           WHERE a.org_id = ${orgId}::uuid
             AND a.meeting_id = ANY(${validMeetingIds}::uuid[])
             AND a.stage = 'published'
        ) x
       WHERE x.rn <= ${MAX_ACTION_ITEMS}
       ORDER BY x.meeting_id, x.rn
       LIMIT ${maxActionRows}`.execute(trx);

    for (const item of itemResult.rows) {
      const key = item.meeting_id.toLowerCase();
      let bucket = itemsByMeeting.get(key);
      if (!bucket) {
        bucket = [];
        itemsByMeeting.set(key, bucket);
      }
      bucket.push(item);
    }
  }

  for (const m of meetings) {
    const key = m.id.toLowerCase();
    map.set(key, buildPublishedSnapshot(m.language, resultByMeeting.get(key), itemsByMeeting.get(key) ?? []));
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
      const now = clockNow(ctx);
      const userId = userOf(ctx.actor);

      if (!approvedNoticeVersions.includes(input.consentNoticeVersion)) {
        throw new DomainError(
          'HR_MINUTES_LEGAL_SIGNOFF_MISSING',
          409,
          'Phiên bản thông báo đồng ý chưa được phê duyệt pháp lý PDPL',
        );
      }
      if (!(await readHrMinutesAttach(ctx.trx, ctx.orgId))) {
        throw new DomainError('HR_MINUTES_OFF', 409, 'Tổ chức chưa bật gắn biên bản vào hồ sơ nhân sự');
      }

      const role = await memberRole(ctx.trx, ctx.orgId, userId);
      if (role !== 'owner' && role !== 'admin') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ sở hữu hoặc quản trị viên mới gắn được biên bản vào hồ sơ nhân sự',
        );
      }

      const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
      if (!sameUuid(meeting.recorder_user_id, userId)) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới gắn được biên bản vào hồ sơ nhân sự');
      }

      try {
        await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
      } catch (err) {
        if (err instanceof DomainError && err.code === 'MEETING_NOT_FOUND') {
          const readable = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
          if (!sameUuid(readable.recorder_user_id, userId)) {
            throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới gắn được biên bản vào hồ sơ nhân sự');
          }
        }
        throw err;
      }
      await lockHrAttach(ctx.trx, ctx.orgId, input.meetingId);

      // Post-lock TOCTOU re-checks: org toggle, manager role, meeting existence/retention, recorder ownership, visibility.
      if (!(await readHrMinutesAttach(ctx.trx, ctx.orgId))) {
        throw new DomainError('HR_MINUTES_OFF', 409, 'Tổ chức chưa bật gắn biên bản vào hồ sơ nhân sự');
      }

      const currentRole = await memberRole(ctx.trx, ctx.orgId, userId);
      if (currentRole !== 'owner' && currentRole !== 'admin') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ sở hữu hoặc quản trị viên mới gắn được biên bản vào hồ sơ nhân sự',
        );
      }

      const mtgRow = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select([
          'recorder_user_id',
          'visibility',
          'language',
          sql<string | null>`text_retention_date::text`.as('text_day'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirst();

      if (!mtgRow || (mtgRow.text_day !== null && dayText(mtgRow.text_day) <= vnDay(now))) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp này');
      }

      if (!sameUuid(mtgRow.recorder_user_id, userId)) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới gắn được biên bản vào hồ sơ nhân sự');
      }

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
        consentConfirmedAt: now.toISOString(),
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
          created_at: now,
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
      const meeting = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['recorder_user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirst();
      const role = await memberRole(ctx.trx, ctx.orgId, userId);

      const isManager = role === 'owner' || role === 'admin';
      const isRecorder = meeting !== undefined && sameUuid(meeting.recorder_user_id, userId);
      if (!isManager && !isRecorder) {
        if (!meeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp này');
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ người ghi cuộc họp, chủ sở hữu hoặc quản trị viên mới gỡ được liên kết hồ sơ nhân sự',
        );
      }

      // Lock the meeting row FOR UPDATE when present and updatable under RLS (without throwing if
      // the meeting was already erased or hidden from a non-attendee manager, preserving post-erasure
      // and ADR-0063 M6 manager detach), then take the per-meeting advisory lock so non-recorder
      // managers also serialize cleanly with concurrent attach_hr calls. Skip these locks when
      // invoked nested from hr.minutes_copy.delete (runtime-set ctx.parentCommand, after HR already
      // locked and deleted its copy row) to prevent an AB-BA deadlock with concurrent attach_hr.
      const nestedFromHrDelete = ctx.parentCommand === 'hr.minutes_copy.delete';
      if (!nestedFromHrDelete) {
        const lockedMeeting = await ctx.trx
          .selectFrom('ludy_meetings.meeting')
          .select(['recorder_user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.meetingId)
          .forUpdate()
          .executeTakeFirst();

        await lockHrAttach(ctx.trx, ctx.orgId, input.meetingId);

        const currentRole = await memberRole(ctx.trx, ctx.orgId, userId);
        const stillManager = currentRole === 'owner' || currentRole === 'admin';
        const stillRecorder = lockedMeeting !== undefined && sameUuid(lockedMeeting.recorder_user_id, userId);
        if (!stillManager && !stillRecorder) {
          if (!lockedMeeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp này');
          throw new DomainError(
            'FORBIDDEN',
            403,
            'Chỉ người ghi cuộc họp, chủ sở hữu hoặc quản trị viên mới gỡ được liên kết hồ sơ nhân sự',
          );
        }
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

      if (!nestedFromHrDelete && ctx.installed('hr')) {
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
      const meeting = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['recorder_user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirst();
      const role = await memberRole(ctx.trx, ctx.orgId, userId);

      const isManager = role === 'owner' || role === 'admin';
      const isRecorder = meeting !== undefined && sameUuid(meeting.recorder_user_id, userId);
      if (!isManager && !isRecorder) {
        if (!meeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp này');
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ người ghi cuộc họp, chủ sở hữu hoặc quản trị viên mới xem được trạng thái gắn hồ sơ nhân sự',
        );
      }

      const enabled = await readHrMinutesAttach(ctx.trx, ctx.orgId);
      const rows = await ctx.trx
        .selectFrom('ludy_meetings.minutes_hr_link')
        .select(['id', 'copy_id', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(HR_LINKS_LIMIT)
        .execute();

      return zMeetingsHrLinksResult.parse({
        enabled,
        legalSignOffReady,
        items: rows.map((r) => ({
          id: r.id,
          copyId: r.copy_id,
          createdAt: safeIsoTimestamp(r.created_at),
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

      const today = vnDay(clockNow(ctx));
      const copyIds = [...new Set(input.items.map((item) => item.copyId.toLowerCase()))];

      // Verify (copyId, meetingId) links first so forged pairs can never probe audit_event or meeting rows.
      const linkRows = await ctx.trx
        .selectFrom('ludy_meetings.minutes_hr_link')
        .select(['copy_id', 'meeting_id'])
        .where('org_id', '=', ctx.orgId)
        .where('copy_id', 'in', copyIds)
        .limit(copyIds.length)
        .execute();

      const liveMeetingByCopy = new Map<string, string>(
        linkRows.map((r) => [r.copy_id.toLowerCase(), r.meeting_id.toLowerCase()]),
      );
      const verifiedMeetingIds = [
        ...new Set(
          input.items
            .filter((item) => liveMeetingByCopy.get(item.copyId.toLowerCase()) === item.meetingId.toLowerCase())
            .map((item) => item.meetingId.toLowerCase()),
        ),
      ];

      if (verifiedMeetingIds.length === 0) {
        return zMeetingsHrStatusResult.parse({
          items: input.items.map((item) => ({ copyId: item.copyId, status: 'erased' as const })),
        });
      }

      const auditRows = await ctx.trx
        .selectFrom('ludy_kernel.audit_event')
        .select(['target_id', 'command', sql<Date | string>`max(occurred_at)`.as('latest_at')])
        .where('org_id', '=', ctx.orgId)
        .where('target_type', '=', 'meetings.meeting')
        .where('target_id', 'in', verifiedMeetingIds)
        .where('outcome', '=', 'ok')
        .where('command', 'in', [...HR_STATUS_AUDIT_COMMANDS])
        .groupBy(['target_id', 'command'])
        .limit(verifiedMeetingIds.length * HR_STATUS_AUDIT_COMMANDS.length)
        .execute();

      const readableMeetings = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['id', 'language'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', verifiedMeetingIds)
        .where((eb) => eb.or([eb('text_retention_date', 'is', null), eb('text_retention_date', '>', today)]))
        .limit(verifiedMeetingIds.length)
        .execute();

      const readableLanguageByMeeting = new Map(readableMeetings.map((m) => [m.id.toLowerCase(), m.language]));
      const snapshotByMeeting = await readPublishedSnapshotsBatch(ctx.trx, ctx.orgId, readableMeetings);

      const eventsByMeeting = new Map<string, { latestRedactMs: number | null; latestPublishMs: number | null }>();
      for (const ev of auditRows) {
        if (!ev.target_id || !ev.latest_at) continue;
        const ms = new Date(ev.latest_at).getTime();
        if (!Number.isFinite(ms)) continue;
        const targetKey = ev.target_id.toLowerCase();
        const cur = eventsByMeeting.get(targetKey) ?? { latestRedactMs: null, latestPublishMs: null };
        if (ev.command === 'meetings.transcript.redact' && (cur.latestRedactMs === null || ms > cur.latestRedactMs)) {
          cur.latestRedactMs = ms;
        } else if (
          ev.command === 'meetings.result.publish' &&
          (cur.latestPublishMs === null || ms > cur.latestPublishMs)
        ) {
          cur.latestPublishMs = ms;
        }
        eventsByMeeting.set(targetKey, cur);
      }

      const items = input.items.map((item) => {
        const copyKey = item.copyId.toLowerCase();
        const meetingKey = item.meetingId.toLowerCase();
        let status: HrMinutesCopySourceStatus = 'current';
        if (liveMeetingByCopy.get(copyKey) !== meetingKey) {
          status = 'erased';
        } else {
          const attachedMs = new Date(item.attachedAt).getTime();
          const attachedValid = Number.isFinite(attachedMs);
          const evs = eventsByMeeting.get(meetingKey);
          const hasRedactAfter =
            evs !== undefined && evs.latestRedactMs !== null && (!attachedValid || evs.latestRedactMs > attachedMs);
          const hasPublishAfter =
            evs !== undefined && evs.latestPublishMs !== null && (!attachedValid || evs.latestPublishMs > attachedMs);
          const redactedAfterPublish =
            hasRedactAfter &&
            (!hasPublishAfter ||
              (evs?.latestRedactMs ?? Number.NEGATIVE_INFINITY) >= (evs?.latestPublishMs ?? Number.NEGATIVE_INFINITY));

          if (readableLanguageByMeeting.has(meetingKey)) {
            const snap = snapshotByMeeting.get(meetingKey) ?? null;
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
