// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { consentMethodAllowed, type ConsentMethod, type MeetingLanguage, type MeetingSummaryTemplate, type MeetingVisibility } from '@ludy/kernel-contract';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';
import { readConsentPolicy, readRetentionSettings, retentionDates } from './retention.ts';

// The one place a meeting row, its consent record and its readers are written. meetings.meeting.create (a recording, an upload, the extension) and meetings.import.start (a recording a
// meeting platform finished, C1 #3173) both call it, so the org's consent policy, the retention stamps and the reader check are the same for both. Each caller writes its own audit row.
export interface NewMeeting {
  userId: string;
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  // When the call began. A live recording and an upload start now; an import keeps the platform's start time.
  startedAt: Date;
  // The day the retention periods are counted from: always the moment the meeting is created here, so an imported old call is not already past its period.
  retentionFrom: Date;
  lengthSeconds: number | null;
  keepVideo: boolean;
  liveNotes: boolean;
  summaryTemplate: MeetingSummaryTemplate;
  consentMethod: ConsentMethod;
  consentNoticeVersion: string;
  readerUserIds: readonly string[] | undefined;
  extensionTokenId: string | null;
}

const PG_INT4_MAX = 2_147_483_647;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so retentionDates/vnDay never leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function normalizeUuid(raw: string, label: string): string {
  if (typeof raw !== 'string') {
    throw new DomainError('INVALID', 400, `${label} must be a valid UUID`);
  }
  const normalized = raw.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) {
    throw new DomainError('INVALID', 400, `${label} must be a valid UUID`);
  }
  return normalized;
}

function assertValidMeetingDate(value: Date, label: string): Date {
  if (!(value instanceof Date)) {
    throw new DomainError('INVALID', 400, `${label} must be a valid Date`);
  }
  const ms = value.getTime();
  if (!Number.isFinite(ms) || ms < MIN_VALID_DATE_MS || ms > MAX_VALID_DATE_MS) {
    throw new DomainError('INVALID', 400, `${label} must be a finite Date within valid calendar bounds`);
  }
  return value;
}

function assertValidLengthSeconds(value: number | null): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > PG_INT4_MAX) {
    throw new DomainError('INVALID', 400, 'Meeting length must be null or a finite non-negative integer');
  }
  return value;
}

/**
 * Normalizes reader UUIDs to trimmed lowercase, strips the recorder's own UUID (case-insensitively),
 * and deduplicates while preserving first-seen order.
 */
export function normalizeMeetingReaderIds(
  recorderUserId: string,
  readerUserIds: readonly string[] | undefined,
): string[] {
  const normalizedRecorder = normalizeUuid(recorderUserId, 'Recorder user id');
  if (!Array.isArray(readerUserIds) || readerUserIds.length === 0) return [];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const rawId of readerUserIds) {
    const readerId = normalizeUuid(rawId, 'Reader user id');
    if (readerId === normalizedRecorder || seen.has(readerId)) continue;
    seen.add(readerId);
    unique.push(readerId);
  }
  return unique;
}

export async function createMeetingRow(ctx: CommandContext, m: NewMeeting): Promise<string> {
  const recorderUserId = normalizeUuid(m.userId, 'Recorder user id');
  const startedAt = assertValidMeetingDate(m.startedAt, 'startedAt');
  const retentionFrom = assertValidMeetingDate(m.retentionFrom, 'retentionFrom');
  const lengthSeconds = assertValidLengthSeconds(m.lengthSeconds);
  const uniqueReaderIds = m.visibility === 'attendees' ? normalizeMeetingReaderIds(recorderUserId, m.readerUserIds) : [];

  // A strict org accepts only a written consent method (A2, #3160): the same refusal for an in-app recording, an extension recording and an
  // upload, since all three make their meeting here. Nothing is created and no audio can follow. A policy changed later does not touch this one.
  if (!consentMethodAllowed(await readConsentPolicy(ctx.trx, ctx.orgId), m.consentMethod)) {
    throw new DomainError('CONSENT_METHOD_NOT_ALLOWED', 422, 'This organization accepts only a written consent method');
  }
  const meetingId = randomUUID();
  // The periods the org's settings give today, stamped on the meeting so the period the participants were told stays true (plan section 9).
  const dates = retentionDates(retentionFrom, await readRetentionSettings(ctx.trx, ctx.orgId));

  await ctx.trx
    .insertInto('ludy_meetings.meeting')
    .values({
      org_id: ctx.orgId,
      id: meetingId,
      recorder_user_id: recorderUserId,
      visibility: m.visibility,
      title: m.title,
      language: m.language,
      status: 'ready',
      started_at: startedAt,
      ended_at: null,
      length_seconds: lengthSeconds,
      keep_video: m.keepVideo,
      live_notes: m.liveNotes,
      summary_template: m.summaryTemplate,
      consent_method: m.consentMethod,
      consent_confirmed_by: recorderUserId,
      consent_confirmed_at: retentionFrom,
      consent_notice_version: m.consentNoticeVersion,
      audio_retention_date: dates.audio,
      text_retention_date: dates.text,
      extension_token_id: m.extensionTokenId,
    })
    .execute();

  if (uniqueReaderIds.length > 0) {
    const validMembers = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', 'in', uniqueReaderIds)
      .where('role', 'in', ['owner', 'admin', 'member'])
      .execute();
    const validIds = new Set(validMembers.map((row) => row.user_id.trim().toLowerCase()));
    if (uniqueReaderIds.some((id) => !validIds.has(id))) {
      throw new DomainError('INVALID_READER', 400, 'All readers must be active non-viewer members of this organization');
    }
    await ctx.trx
      .insertInto('ludy_meetings.meeting_reader')
      .values(
        uniqueReaderIds.map((readerId) => ({
          org_id: ctx.orgId,
          id: randomUUID(),
          meeting_id: meetingId,
          user_id: readerId,
        })),
      )
      .onConflict((oc) => oc.columns(['org_id', 'meeting_id', 'user_id']).doNothing())
      .execute();
  }
  return meetingId;
}
