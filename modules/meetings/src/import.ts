// SPDX-License-Identifier: AGPL-3.0-only
// Importing a recording a meeting platform finished (meetings integrations C1, issue #3173, plan docs/plan/meetings-integrations.md section 6.1).
//
// - The member presses "Nhập" on a suggestion. meetings.import.start is the one command behind it: it creates the meeting with its consent record (by default `platform_notice` when the org's
//   consent policy is standard, or a written method `in_invite` / `in_writing` confirmed by the importer under strict or standard policy, #3289) through the same core as meetings.meeting.create,
//   then links the recording and queues the download (ludy_kernel.meeting_platform_recording_begin).
//   A retry of a failed recording first removes the meeting its earlier try made, when that meeting is the importer's own, was never edited since the import made it, and nothing of Meetings' own
//   hangs off it (#3288, #10422): no audio, video, transcript, minutes, items, note, link, calendar link, live line or chunk, label, highlight, chapter, capture, chat post or next-meeting
//   block (a translation needs a transcript or minutes, so it is covered). One that holds anything, or was
//   edited (a title, readers, a series), is kept. The meeting row is locked first, so a note or a link another tab adds meanwhile waits for the retry and is seen, never lost to the delete's cascade.
//   A note of the Notes module or a task of Projects that points at the meeting has no foreign key to it and survives the delete (the meeting is gone, its pointer stays).
// - It does no network I/O itself. The queued download is made by the worker's import job, which is why the command declares an external effect, like meetings.hook.set: the job
//   (`kernel-meeting-import-sweep handler`, apps/kernel/test/invariant/job-egress.test.ts) is justified by this command.
// - The bytes then wait in staging; the member's own request claims, seals and records them through POST /api/meetings/:id/media, so the sealing code is the one an upload uses.
// - No AI part: the transcript and minutes of the imported meeting are the ordinary ones, started by the member. Audit rows hold ids and the provider, never a title or a platform text.
import { INVISIBLE_PATTERN, MEETING_PLATFORM_TRANSCRIPT_PROVIDERS, meetingPlatformNeedsPick, zMeetingImportDiscarded, zMeetingImportDiscardEmpty, zMeetingImportStart, zMeetingTranscriptImport, type MeetingLanguage, type MeetingPlatformTranscriptProvider, type TranscriptionMaker } from '@ludy/kernel-contract';
import { DomainError, defineCommand, newStagingKey, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { createMeetingRow } from './meeting-core.ts';
import { lockDyBundleMeeting, lockFollowup } from './followup-erase.ts';
import { lockMeetingMedia } from './media-record.ts';
import { dayText, vnDay } from './retention.ts';
import { meetingImportTranscriptFile, meetingTranscriptAttachFile } from './transcript-file.ts';
import { ROLES, replaceDraft } from './transcript.ts';

// Whether this deployment can take the audio out of a platform's video file (C2a, #3306): crove-media is configured (MEDIA_URL). Set once at start by the kernel; off, a recording that has only a video file is refused at
// the click with the words it always had, before a meeting is made for it.
let videoImportOn = false;
export function setMeetingVideoImport(enabled: boolean): void {
  videoImportOn = enabled;
}

// What a recording without a title is called, until the member renames the meeting.
const UNTITLED: Record<MeetingLanguage, string> = { vi: 'Cuộc họp đã nhập', en: 'Imported meeting' };
export const IMPORT_TITLE_MAX_CODE_POINTS = 200;
// PostgreSQL signed 32-bit integer (int4) upper bound for `${seconds}::int * interval '1 second'`.
export const IMPORT_DURATION_MAX_SECONDS = 2_147_483_647;

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const INLINE_BREAK_WS_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const IMPORT_TITLE_INVISIBLE_RE = new RegExp(`(?:[\\p{Cc}\\p{Cf}]|${INVISIBLE_PATTERN})+`, 'gu');
const IMPORT_TITLE_VARIATION_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
const COMBINING_MARK_RE = /^\p{M}$/u;

const meetingNotFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const takeTranscriptRecorderOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới nhập được bản chép lời của nó');

function isValidClockDate(value: Date): boolean {
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

function finiteTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidClockDate(ctx.now) ? ctx.now : new Date();
}

/**
 * Validates `recording.started_at` before creating a meeting row, accepting a finite Date (or parseable timestamp string)
 * inside valid PostgreSQL/Vietnam calendar bounds and falling back to `fallbackNow` if non-finite.
 */
export function resolveRecordingStartedAt(rawStartedAt: unknown, fallbackNow: Date): Date {
  if (rawStartedAt instanceof Date) {
    return isValidClockDate(rawStartedAt) ? rawStartedAt : fallbackNow;
  }
  if (typeof rawStartedAt === 'string' && rawStartedAt.trim() !== '') {
    const parsed = new Date(rawStartedAt);
    return isValidClockDate(parsed) ? parsed : fallbackNow;
  }
  return fallbackNow;
}

/**
 * Computes a safe non-negative PostgreSQL `int4` duration in seconds from either `lengthSeconds` or an O(N) loop over
 * `segments` (no stack-unsafe spread). Handles empty arrays, ignores non-finite/negative values, and clamps to `[0, 2_147_483_647]`.
 */
export function boundedImportDurationSeconds(
  lengthSeconds: number | null | undefined,
  segments: ReadonlyArray<{ endSeconds: number }>,
): number {
  if (typeof lengthSeconds === 'number' && Number.isFinite(lengthSeconds) && lengthSeconds >= 0) {
    const rounded = Math.ceil(lengthSeconds);
    if (!Number.isFinite(rounded) || rounded <= 0) return 0;
    return rounded > IMPORT_DURATION_MAX_SECONDS ? IMPORT_DURATION_MAX_SECONDS : rounded;
  }
  let maxEnd = 0;
  for (const segment of segments) {
    const end = segment.endSeconds;
    if (typeof end !== 'number' || !Number.isFinite(end) || end <= 0) continue;
    if (end > maxEnd) maxEnd = end;
  }
  const rounded = Math.ceil(maxEnd);
  if (!Number.isFinite(rounded) || rounded <= 0) return 0;
  return rounded > IMPORT_DURATION_MAX_SECONDS ? IMPORT_DURATION_MAX_SECONDS : rounded;
}

/**
 * Clips an already-normalized string to at most `maxCodePoints` valid Unicode code points without splitting
 * surrogate pairs or detaching trailing combining marks (`\p{M}`) from their base character.
 */
export function clipTitleCodePoints(text: string, maxCodePoints = IMPORT_TITLE_MAX_CODE_POINTS): string {
  if (maxCodePoints <= 0 || text === '') return '';
  const points = Array.from(text);
  if (points.length <= maxCodePoints) return text;
  let end = maxCodePoints;
  const nextPoint = points[end];
  if (nextPoint !== undefined && COMBINING_MARK_RE.test(nextPoint)) {
    while (end > 0 && COMBINING_MARK_RE.test(points[end - 1] ?? '')) end -= 1;
    if (end > 0) end -= 1;
  }
  return points.slice(0, end).join('').trimEnd();
}

/**
 * Sanitizes an imported platform recording title: strips lone UTF-16 surrogates, invisible/control/format/bidi/tag
 * and variation-selector characters, composes Vietnamese NFD to NFC, clips to <= 200 Unicode code points without
 * splitting surrogate pairs or combining diacritics, and guards `UNTITLED[language]` with a safe `'vi'` fallback.
 */
export function cleanImportTitle(raw: string, language: MeetingLanguage): string {
  const fallback = language === 'en' ? UNTITLED.en : UNTITLED.vi;
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(INLINE_BREAK_WS_RE, ' ')
    .replace(IMPORT_TITLE_INVISIBLE_RE, '')
    .replace(IMPORT_TITLE_VARIATION_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  const bounded = clipTitleCodePoints(cleaned, IMPORT_TITLE_MAX_CODE_POINTS).trim();
  return bounded === '' ? fallback : bounded;
}

// The refusal of the second entry of one meeting (the definer's).
const PAIR_TAKEN_WORDS = 'Cuộc họp này đã được nhập (hoặc đang được nhập) từ mục còn lại của nó, nên không nhập thêm lần nữa';

// The definers' own words, as the member reads them.
function importError(error: unknown): never {
  const message = (error as { message?: unknown } | null)?.message;
  switch (message) {
    case 'MEETING_PLATFORM_NOT_FOUND':
      throw new DomainError('MEETING_PLATFORM_NOT_FOUND', 404, 'Không tìm thấy bản ghi này');
    case 'MEETING_PLATFORM_STATE':
      throw new DomainError('MEETING_PLATFORM_STATE', 409, 'Bản ghi này đã được nhập hoặc đang được nhập');
    case 'MEETING_PLATFORM_NO_AUDIO':
      throw new DomainError('MEETING_PLATFORM_NO_AUDIO', 422, 'Nền tảng không có tệp âm thanh hay video cho bản ghi này');
    case 'MEETING_PLATFORM_PAIR_TAKEN':
      throw new DomainError('MEETING_PLATFORM_PAIR_TAKEN', 409, PAIR_TAKEN_WORDS);
    case 'MEETING_PLATFORM_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Bạn không nhập được bản ghi trong tổ chức này');
    default:
      throw error;
  }
}

// Whose transcription a platform's transcript is, by the provider of the connection it came through (the sandbox is the offline test platform and labels like Google, as C2 did).
// Typed on the contract's list of providers with a transcript path, so a provider added there cannot be left without its label.
const TRANSCRIPT_SOURCE_OF: Record<MeetingPlatformTranscriptProvider, TranscriptionMaker> = { google_meet: 'google_meet', microsoft_teams: 'microsoft_teams', zoom: 'zoom', sandbox: 'google_meet' };
const hasTranscriptPath = (provider: string): provider is MeetingPlatformTranscriptProvider => (MEETING_PLATFORM_TRANSCRIPT_PROVIDERS as readonly string[]).includes(provider);

type Trx = CommandContext['trx'];

// Nothing of Meetings' own hangs off the meeting `m` (#3288, #10422). One list for both the retry's test and the batch pre-filter of discard_empty, so the two can never disagree.
const NOTHING_HANGS_OFF_M = sql<boolean>`(
  NOT EXISTS (SELECT 1 FROM ludy_meetings.audio_segment x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting_video x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.transcript_segment x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting_result x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.action_item x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting_note x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting_link x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.calendar_agenda x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.live_line x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.live_chunk x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting_label x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting_highlight x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting_chapter x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.capture_session x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.chat_post x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM ludy_meetings.next_meeting_block x WHERE x.org_id = m.org_id AND x.meeting_id = m.id)
)`;

async function readOwnRecording(trx: Trx, orgId: string, userId: string, recordingId: string) {
  return trx
    .selectFrom('ludy_kernel.meeting_platform_recording as r')
    .innerJoin('ludy_kernel.meeting_platform_connection as c', (join) => join.onRef('c.org_id', '=', 'r.org_id').onRef('c.id', '=', 'r.connection_id'))
    .select([
      'r.status',
      'r.title',
      'r.started_at',
      'r.meeting_id',
      'r.has_audio',
      'r.has_video',
      'r.has_transcript',
      'r.picked_file_id',
      'r.error_code',
      'c.provider',
    ])
    .where('r.org_id', '=', orgId)
    .where('r.id', '=', recordingId)
    .where('r.user_id', '=', userId)
    .executeTakeFirst();
}

async function readOpenImportMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  today: string,
): Promise<{ id: string; recorder_user_id: string }> {
  const meeting = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= today)) {
    throw meetingNotFound();
  }
  return { id: meeting.id, recorder_user_id: meeting.recorder_user_id };
}

// Acquires the meeting row FOR NO KEY UPDATE after lockMeetingMedia, verifying existence, active text retention
// against ctx.now (`today`), and recorder ownership under the lock so concurrent deletes, retention updates, and
// recorder changes cannot race with draft-line writes. When meeting_update RLS yields 0 rows, re-reads unlocked to
// distinguish a non-recorder on a readable active meeting (403 FORBIDDEN) from a missing/expired one (404).
async function lockImportMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  today: string,
): Promise<{ id: string; recorder_user_id: string }> {
  const locked = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!locked) {
    const readable = await readOpenImportMeeting(trx, orgId, meetingId, today);
    if (readable.recorder_user_id !== userId) throw takeTranscriptRecorderOnly();
    throw meetingNotFound();
  }
  if (locked.text_day !== null && dayText(locked.text_day) <= today) throw meetingNotFound();
  if (locked.recorder_user_id !== userId) throw takeTranscriptRecorderOnly();
  return { id: locked.id, recorder_user_id: locked.recorder_user_id };
}

// Whether a meeting is the importer's own, unedited and holds nothing yet: the empty meeting a failed try left behind. Read as the importer, so row security shows what they may see of it (they
// record it, so every row of it), and a meeting that is not theirs or not there is not "empty" for them. The row is locked for the rest of the transaction first: a child row (a note, a link, an
// agenda link) takes a key-share lock on it, so one added in another tab waits until this command ends instead of slipping in between the check and the delete.
async function isEmptyOwnMeeting(trx: Trx, orgId: string, userId: string, meetingId: string): Promise<boolean> {
  // Every lock of the delete that follows, in its order and before the row (followup-erase.ts), so a media writer, a send, a link or a redaction of the meeting cannot deadlock with this.
  await lockMeetingMedia({ trx, orgId }, meetingId);
  await lockFollowup({ trx, orgId }, meetingId);
  await lockDyBundleMeeting(trx, orgId, meetingId, 'write');
  const row = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['recorder_user_id', 'created_at', 'updated_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .forUpdate()
    .executeTakeFirst();
  // Made by the import and never changed since: the title, the readers, the visibility and the series are still what the import set, so nothing the member did to it is lost.
  if (!row || row.recorder_user_id !== userId) return false;
  const createdMs = finiteTimestampMs(row.created_at);
  const updatedMs = finiteTimestampMs(row.updated_at);
  if (createdMs === null || updatedMs === null || updatedMs !== createdMs) return false;
  const { rows } = await sql<{ empty: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_meetings.meeting m
      WHERE m.org_id = ${orgId}::uuid AND m.id = ${meetingId}::uuid AND m.recorder_user_id = ${userId}::uuid
        AND ${NOTHING_HANGS_OFF_M}
    ) AS empty`.execute(trx);
  return rows[0]?.empty === true;
}

export const meetingImportStart = defineCommand({
  name: 'meetings.import.start',
  // Opens an import the app's switch-off would cut short: it holds the tenant row, as the switch does (ADR-0053).
  opensBusyWork: true,
  input: zMeetingImportStart,
  risk: 'R2',
  // The command itself makes no call. It queues the download of a recording from the platform the member connected, which the worker makes.
  sideEffect: 'external',
  access: ROLES,
  target: (input) => ({ type: 'kernel.meeting_platform_recording', id: input.recordingId }),
  handler: async (ctx, input) => {
    // The importer confirms what everyone was told: a person does, never an agent acting for one.
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới nhập được bản ghi');
    const userId = ctx.actor.userId;
    const now = clockNow(ctx);
    const recording = await readOwnRecording(ctx.trx, ctx.orgId, userId, input.recordingId);
    if (!recording) throw new DomainError('MEETING_PLATFORM_NOT_FOUND', 404, 'Không tìm thấy bản ghi này');
    if (recording.status !== 'suggested' && recording.status !== 'failed') {
      throw new DomainError('MEETING_PLATFORM_STATE', 409, 'Bản ghi này đã được nhập hoặc đang được nhập');
    }
    // One meeting offered as two suggestions (a video and a transcript, ADR-0055): once one is on its way or done, the other is refused with MEETING_PLATFORM_PAIR_TAKEN. The database function that begins the row
    // below takes the pair's lock and makes that check (#4943), so it holds for every caller; two members importing the same call each get their own meeting, as before.
    // No audio file, no way to take the audio out of a video file and no transcript the platform's provider can hand over (C2, #3174: a recording with only a transcript): refused here, before a meeting is made for it.
    const transcriptOnly = !recording.has_audio && !recording.has_video && recording.has_transcript && hasTranscriptPath(recording.provider);
    if (!recording.has_audio && !(recording.has_video && videoImportOn) && !transcriptOnly) throw new DomainError('MEETING_PLATFORM_NO_AUDIO', 422, 'Nền tảng không có tệp âm thanh hay video cho bản ghi này');
    // A Google Meet recording that is a video file only is the member's to pick in Google Picker first (#3174, ADR-0025 amendment): without a pick nothing is started, so no meeting is made and nothing is downloaded.
    // The worker's job compares the pick with the id Meet gave and fails the import (`pick_mismatch`) if it is another file; a try that failed that way needs a new pick (the pick clears that code) before it starts again.
    if (meetingPlatformNeedsPick(recording.provider, { hasAudio: recording.has_audio, hasVideo: recording.has_video, hasTranscript: recording.has_transcript })) {
      const hasValidPick =
        typeof recording.picked_file_id === 'string' &&
        recording.picked_file_id.length > 0 &&
        recording.error_code !== 'pick_missing' &&
        recording.error_code !== 'pick_mismatch';
      if (!hasValidPick) throw new DomainError('MEETING_PLATFORM_PICK_REQUIRED', 409, 'Hãy chọn tệp ghi hình trong Google Drive trước khi nhập bản ghi này');
    }
    const title = cleanImportTitle(input.title ?? recording.title, input.language);

    // A retry of a failed try: the empty meeting that try made goes, by the recorder's own delete path (it also shreds the meeting's keys), so the list does not keep one empty meeting for each failed click.
    let replaced: string | null = null;
    if (recording.status === 'failed' && recording.meeting_id !== null && (await isEmptyOwnMeeting(ctx.trx, ctx.orgId, userId, recording.meeting_id))) {
      await ctx.run('meetings.meeting.delete', { meetingId: recording.meeting_id });
      replaced = recording.meeting_id;
    }

    const startedAt = resolveRecordingStartedAt(recording.started_at, now);
    const meetingId = await createMeetingRow(ctx, {
      userId,
      title,
      language: input.language,
      visibility: input.visibility,
      // The call began when the platform says (falling back to now if non-finite); the periods of keeping the media and the text are counted from now, or an old call would be refused at once as past its period.
      startedAt,
      retentionFrom: now,
      lengthSeconds: null,
      // Audio only: the video of a platform's recording is never kept (C2a takes the audio out of it).
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: input.summaryTemplate,
      consentMethod: input.consentMethod,
      consentNoticeVersion: input.consentNoticeVersion,
      readerUserIds: input.readerUserIds,
      extensionTokenId: null,
    });

    await sql`SELECT ludy_kernel.meeting_platform_recording_begin(${input.recordingId}::uuid, ${meetingId}::uuid, ${newStagingKey()}::text)`.execute(ctx.trx).catch(importError);

    ctx.audit({
      recordingId: input.recordingId,
      meetingId,
      replacedMeetingId: replaced,
      provider: recording.provider,
      consentMethod: input.consentMethod,
      consentNoticeVersion: input.consentNoticeVersion,
      visibility: input.visibility,
      summaryTemplate: input.summaryTemplate,
    });
    return { meetingId };
  },
});

// The same clean-up as a retry, for the two paths that leave a failed try's empty meeting in the list for good (#3587): the member dismisses a failed recording, or disconnects the platform that listed
// it (its recording rows go with the connection, so the app asks first). The kernel commands cannot reach a meeting, so the app calls this one beside them. Only the member's own failed or dismissed
// recordings are looked at, and each meeting passes the retry's test (own, never edited, nothing hanging off it, the row locked first) before the recorder's own delete path removes it; a meeting that
// holds anything, was edited, is not theirs or is already gone is left alone, with no error. The recording row itself is the kernel's and is not touched here. Nothing here reads a platform or a title.
// Limits, by decision: the app calls it as a best-effort second step (a failure of it never undoes the dismissal or blocks the disconnect), so a failed call leaves the empty meeting, and the kernel's
// sweep drops a dismissed row after 14 days; it does not run while the Meetings app is off (unlike the delete it uses), which the app-gate invariant would have to list; and the app asks before a
// disconnect that a busy connection may still refuse, in which case the failed tries' empty meetings are already gone and their rows keep a pointer to nothing, which a retry treats as gone.
export const DISCARD_EMPTY_BATCH_MAX = 50;

export const meetingImportDiscardEmpty = defineCommand({
  name: 'meetings.import.discard_empty',
  input: zMeetingImportDiscardEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => (input.recordingId !== undefined ? { type: 'kernel.meeting_platform_recording', id: input.recordingId } : { type: 'kernel.meeting_platform_connection', id: input.connectionId as string }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới dọn được bản ghi đã nhập');
    const userId = ctx.actor.userId;
    let q = ctx.trx
      .selectFrom('ludy_kernel.meeting_platform_recording as r')
      .select(['r.id', 'r.meeting_id'])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.user_id', '=', userId)
      .where('r.status', 'in', ['failed', 'dismissed'])
      .where('r.meeting_id', 'is not', null)
      // Only meetings that can pass the retry's test count toward the batch (#10422): the member's own, never edited and with nothing hanging off them, so a run of kept meetings can never
      // fill the batch and starve the empty ones behind them. Each is still checked again under its row lock below.
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_meetings.meeting as m')
            .select('m.id')
            .whereRef('m.org_id', '=', 'r.org_id')
            .whereRef('m.id', '=', 'r.meeting_id')
            .where('m.recorder_user_id', '=', userId)
            .whereRef('m.updated_at', '=', 'm.created_at')
            .where(NOTHING_HANGS_OFF_M),
        ),
      )
      .orderBy('r.meeting_id')
      .orderBy('r.id');
    q =
      input.recordingId !== undefined
        ? q.where('r.id', '=', input.recordingId)
        : q.where('r.connection_id', '=', input.connectionId as string).limit(DISCARD_EMPTY_BATCH_MAX);
    const rows = await q.execute();
    if (input.recordingId !== undefined && rows.length === 0) {
      // A recording that is not theirs or not there is not found; one that is neither failed nor dismissed has nothing to clean.
      const own = await readOwnRecording(ctx.trx, ctx.orgId, userId, input.recordingId);
      if (!own) throw new DomainError('MEETING_PLATFORM_NOT_FOUND', 404, 'Không tìm thấy bản ghi này');
    }
    // Lock meetings in deterministic lexicographic order to avoid Postgres 40P01 deadlocks on overlapping discard/delete batches.
    const meetingIds = [...new Set(rows.flatMap((r) => (r.meeting_id === null ? [] : [r.meeting_id.toLowerCase()])))].sort();
    let removed = 0;
    for (const meetingId of meetingIds) {
      if (!(await isEmptyOwnMeeting(ctx.trx, ctx.orgId, userId, meetingId))) continue;
      await ctx.run('meetings.meeting.delete', { meetingId });
      removed += 1;
    }
    ctx.audit({ recordingId: input.recordingId ?? null, connectionId: input.connectionId ?? null, removed });
    return zMeetingImportDiscarded.parse({ removed });
  },
});

// The member's own step that finishes a TRANSCRIPT-ONLY import (C2, #3174): the worker's job staged the platform's transcript, the import route claimed it and read it again, and this command writes
// the lines as the recorder's draft. It is no RPC command (nothing in the contract names it): only the route runs it, with the lines it read from the staged file, so a member cannot call it
// with text of their own under the platform's name. It still refuses anything but the claimed transcript-only recording of this member for this meeting. The lines are the platform's
// transcription (Google Meet's, Microsoft Teams' or Zoom's, by the provider of the connection the recording came through; a provider with no transcript path is refused): born tainted, `source` the platform (nothing updates it), so the recorder reads them before anything is published, and no AI call or cost is involved. It also takes the recording to `imported`
// and ends the meeting, as recording a media does for an audio import. The audit row holds ids and a count, never a line.
export const meetingImportTakeTranscript = defineCommand({
  name: 'meetings.import.take_transcript',
  input: zMeetingTranscriptImport,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới nhập được bản chép lời');
    const userId = ctx.actor.userId;
    const now = clockNow(ctx);
    const today = vnDay(now);
    // The same lock as every writer of a meeting's media, taken BEFORE verifying meeting state, retention, and claim
    // so concurrent end/expire/mutation transactions cannot race between read and draft-line writes.
    await lockMeetingMedia(ctx, input.meetingId);
    await lockImportMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, today);
    // The recording with the connection it came through (an inner join: a recording whose connection is gone is no claim). Whose transcription the lines are follows that provider, never the caller's input.
    const row = await ctx.trx
      .selectFrom('ludy_kernel.meeting_platform_recording as r')
      .innerJoin('ludy_kernel.meeting_platform_connection as c', (join) => join.onRef('c.org_id', '=', 'r.org_id').onRef('c.id', '=', 'r.connection_id'))
      .select(['r.id', 'r.length_seconds', 'c.provider'])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.meeting_id', '=', input.meetingId)
      .where('r.user_id', '=', userId)
      .where('r.status', '=', 'claimed')
      .where('r.has_transcript', '=', true)
      .where('r.has_audio', '=', false)
      .where('r.has_video', '=', false)
      .executeTakeFirst();
    if (!row) throw new DomainError('IMPORT_NOT_CLAIMED', 403, 'Cuộc họp này không có bản chép lời nào đang chờ nhập');
    // Explicit, and nothing else: only a provider that has a transcript path is labelled, so a Zoom recording can never carry Google's label. A new provider adds its line here and in its migration.
    if (!hasTranscriptPath(row.provider)) throw new DomainError('IMPORT_NOT_CLAIMED', 403, 'Nền tảng này không có bản chép lời nào để nhập');
    const source = TRANSCRIPT_SOURCE_OF[row.provider];
    await replaceDraft(ctx, input.meetingId, input.segments, { tainted: true, source, platformCut: input.platformCut });
    await sql`SELECT ludy_kernel.meeting_platform_recording_imported(${input.meetingId}::uuid)`.execute(ctx.trx);
    // The definer does nothing for a row that is no longer claimed (the sweep may have failed a stale claim since the read above, and the row cannot be locked by this role): then the
    // lines and the end of the meeting go with the rolled-back transaction, and the member is told so, never left with a half-imported meeting and a retry that makes a second one.
    const done = await ctx.trx
      .selectFrom('ludy_kernel.meeting_platform_recording')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (done?.status !== 'imported') throw new DomainError('IMPORT_NOT_CLAIMED', 409, 'Bản chép lời này không còn chờ nhập nữa, hãy thử nhập lại');
    // The call ended when the platform says it did, else with its last line; bounded to Postgres int4 and never earlier than started_at under platform clock skew.
    const seconds = boundedImportDurationSeconds(row.length_seconds, input.segments);
    await sql`
      UPDATE ludy_meetings.meeting
      SET ended_at = GREATEST(started_at, LEAST(started_at + (${seconds}::int * interval '1 second'), ${now}::timestamptz)), updated_at = ${now}::timestamptz
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.meetingId}::uuid AND ended_at IS NULL AND started_at IS NOT NULL`.execute(ctx.trx);
    ctx.audit({ meetingId: input.meetingId, recordingId: row.id, stored: input.segments.length, source, cut: input.platformCut });
    return { meetingId: input.meetingId, stored: input.segments.length };
  },
});

export const importCommands = [meetingImportStart, meetingImportDiscardEmpty, meetingImportTakeTranscript, meetingImportTranscriptFile, meetingTranscriptAttachFile];
