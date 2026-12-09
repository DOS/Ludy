// SPDX-License-Identifier: AGPL-3.0-only
// Importing a transcript FILE the recorder already has (Meetings #6177): a WebVTT, SubRip or plain text file from a Zoom, Meet or Teams host or from a phone tool.
//
// - One command, meetings.import.transcript_file, does what meetings.meeting.create and meetings.import.take_transcript do for the other paths: it makes the meeting with its consent record (the upload's own
//   step: a live recording method and the notice text the screen showed, confirmed by the person) through the same core, parses the file's text with the contract's parser (code, no AI, no network) and writes
//   the lines as the recorder's draft, ending the meeting.
// - The file itself is never stored and never read as anything but text: only the lines are kept, born tainted with source `file` (a migration adds the value), so the recorder reads them before anything is
//   published and the summary run reads them through the same nonce-wrapped block as any transcript. No AI call is made here, so no budget is used; with AI off the transcript still stands.
// - A person runs it: an agent or an MCP grant acting for one is refused, as the platform import is, because the importer confirms what everyone was told.
// - The audit row holds ids, the format, counts and the consent choice; never a line, a label or a title.
import { CONSENT_NOTICE_VERSION } from './manifest.ts';
import { TranscriptFileError, parseTranscriptFile, zMeetingTranscriptAttach, zMeetingTranscriptFileImport, type MeetingLanguage, type ParsedTranscriptFile, type TranscriptFileErrorCode } from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { lockMeetingMedia, meetingImportState } from './media-record.ts';
import { createMeetingRow } from './meeting-core.ts';
import { TRANSCRIBE_FEATURE } from './transcribe-run.ts';
import { ROLES, lockMeeting, openMeeting, replaceDraft } from './transcript.ts';

const UNTITLED: Record<MeetingLanguage, string> = { vi: 'Cuộc họp từ tệp chép lời', en: 'Meeting from a transcript file' };
const DEFAULT_SPEAKER: Record<MeetingLanguage, string> = { vi: 'Người nói', en: 'Speaker' };

// What the person reads for each way a file is refused: the code is TRANSCRIPT_FILE_INVALID for all of them, the reason (and the file's line, never its text) is in the details. The app parses the file with the same parser
// before it sends it and words each reason itself; these are the server's own words for a caller that did not.
const REFUSAL: Record<TranscriptFileErrorCode, string> = {
  EMPTY: 'Tệp trống',
  TOO_LARGE: 'Tệp quá lớn (tối đa khoảng 800 KB), hãy tách thành các phần nhỏ hơn',
  TOO_MANY_LINES: 'Tệp có quá nhiều dòng',
  LINE_TOO_LONG: 'Một dòng của tệp quá dài',
  NOT_TEXT: 'Tệp không phải văn bản UTF-8 hợp lệ',
  MARKUP: 'Tệp có thẻ định dạng lạ (như HTML) nên không nhập được',
  NO_HEADER: 'Tệp .vtt phải bắt đầu bằng dòng WEBVTT',
  TIMING: 'Một mốc thời gian trong tệp không hợp lệ',
  TOO_LONG: 'Có mốc thời gian vượt quá 24 giờ',
  TOO_MANY_SEGMENTS: 'Tệp có hơn 5000 lượt nói, hãy tách thành các phần nhỏ hơn',
  NO_CUES: 'Không tìm thấy dòng chép lời nào trong tệp',
};

// The parser's refusals, worded for the person: the code is TRANSCRIPT_FILE_INVALID for all of them, the reason and the file's line (never its text) in the details.
function parseOrRefuse(format: Parameters<typeof parseTranscriptFile>[0], text: string, language: MeetingLanguage): ParsedTranscriptFile {
  try {
    return parseTranscriptFile(format, text, { defaultSpeaker: DEFAULT_SPEAKER[language] });
  } catch (error) {
    if (error instanceof TranscriptFileError) throw new DomainError('TRANSCRIPT_FILE_INVALID', 422, REFUSAL[error.reason], error.line === null ? { reason: error.reason } : { reason: error.reason, line: error.line });
    throw error;
  }
}

const TEN_YEARS_MS = 10 * 366 * 24 * 3600 * 1000;

export const meetingImportTranscriptFile = defineCommand({
  name: 'meetings.import.transcript_file',
  // Not busy work (ADR-0053): the meeting and its lines are made and finished in this one transaction, so nothing is left running that a switch-off could cut short.
  input: zMeetingTranscriptFileImport,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới nhập được tệp chép lời');
    const userId = ctx.actor.userId;
    const parsed = parseOrRefuse(input.format, input.text, input.language);
    // When the caller gives no start time (such as the new-meeting form), the call just finished now and began `seconds` ago so its length is kept without ending in the future.
    const seconds = Math.ceil(Math.max(...parsed.segments.map((s) => s.endSeconds)));
    const startedAt = input.startedAt === undefined ? new Date(ctx.now.getTime() - seconds * 1000) : new Date(input.startedAt);
    if (startedAt.getTime() > ctx.now.getTime() + 5 * 60 * 1000 || startedAt.getTime() < ctx.now.getTime() - TEN_YEARS_MS) {
      throw new DomainError('TRANSCRIPT_FILE_DATE', 422, 'Ngày của cuộc họp không được ở tương lai hoặc quá 10 năm trước');
    }
    const title = (input.title ?? UNTITLED[input.language]).slice(0, 200);
    const consentNoticeVersion = input.consentNoticeVersion ?? CONSENT_NOTICE_VERSION;
    const meetingId = await createMeetingRow(ctx, {
      userId,
      title,
      language: input.language,
      visibility: input.visibility,
      startedAt,
      // The periods of keeping the text are counted from now, as for every import.
      retentionFrom: ctx.now,
      lengthSeconds: null,
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: input.summaryTemplate,
      consentMethod: input.consentMethod,
      consentNoticeVersion,
      readerUserIds: input.readerUserIds,
      extensionTokenId: null,
    });
    // The same lock as every writer of a meeting's media, and the same replacement as a platform transcript: the lines are the recorder's draft, tainted, `source` file (nothing updates it).
    await lockMeetingMedia(ctx, meetingId);
    await replaceDraft(ctx, meetingId, parsed.segments, { tainted: true, source: 'file' });
    await sql`
      UPDATE ludy_meetings.meeting
      SET ended_at = GREATEST(started_at, LEAST(started_at + (${seconds}::int * interval '1 second'), ${ctx.now}::timestamptz)), updated_at = ${ctx.now}::timestamptz
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${meetingId}::uuid AND ended_at IS NULL AND started_at IS NOT NULL`.execute(ctx.trx);
    ctx.audit({
      meetingId,
      format: parsed.format,
      stored: parsed.segments.length,
      labelled: parsed.labelled,
      estimatedTimes: parsed.estimatedTimes,
      consentMethod: input.consentMethod,
      consentNoticeVersion,
      visibility: input.visibility,
      summaryTemplate: input.summaryTemplate,
    });
    return { meetingId, stored: parsed.segments.length, labelled: parsed.labelled, estimatedTimes: parsed.estimatedTimes };
  },
});

// A transcript file attached to a meeting that already exists (Meetings #7678, the remainder of #6177 "a transcript for a meeting that already exists"): a recording made in the app or with the extension has no
// text until transcription is switched on, and its recorder may have the host's .vtt, .srt or .txt. The same parser and limits as the import; the lines are the same rows through the same replacement (the recorder's draft,
// tainted, `source` `file`), so the retention of the text, the personal-data erasure, the redaction and the meeting's delete reach them as they reach every line. The meeting keeps its own consent record, language,
// visibility and retention dates (the import counts the text from now because it makes a new meeting; here the text expires with the meeting's own text period, and a meeting whose text period ended is not found).
// It never replaces text: a meeting that already has a line (draft or published) refuses, so a redo is a decision of its own. No AI call is made and no budget is used.
export const meetingTranscriptAttachFile = defineCommand({
  name: 'meetings.transcript.attach_file',
  input: zMeetingTranscriptAttach,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    // A person, as the import is: an agent or an MCP grant acting for one is refused.
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thêm được tệp chép lời');
    const userId = ctx.actor.userId;
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới thêm được tệp chép lời cho nó');
    const row = await ctx.trx.selectFrom('ludy_meetings.meeting').select('language').where('org_id', '=', ctx.orgId).where('id', '=', input.meetingId).executeTakeFirst();
    if (!row) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    const parsed = parseOrRefuse(input.format, input.text, row.language as MeetingLanguage);
    // The same lock as every writer of a meeting's media, taken before the checks below: a transcription start or a late upload that races with this either commits first and is seen here, or waits for it.
    await lockMeetingMedia(ctx, input.meetingId);
    // The meeting row next (the order of a publish, a chapters save and the personal-data erasure); `replaceDraft` takes it again, which is the same lock.
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const lines = await ctx.trx.selectFrom('ludy_meetings.transcript_segment').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).limit(1).executeTakeFirst();
    if (lines) throw new DomainError('TRANSCRIPT_EXISTS', 409, 'Cuộc họp này đã có bản chép lời; tệp không thay thế nó');
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: TRANSCRIBE_FEATURE, subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is already being transcribed');
    const claimed = await ctx.trx
      .selectFrom('ludy_kernel.meeting_platform_recording')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('status', 'in', ['importing', 'staged', 'claimed'])
      .limit(1)
      .executeTakeFirst();
    if (claimed) throw new DomainError('IMPORT_PENDING', 409, 'Cuộc họp này đang chờ nhập bản chép lời từ nền tảng');
    // A meeting made by importing a platform recording holds only that import (#7691): the consent on record covers that recording alone, so a file is refused here as an upload is (IMPORT_ONLY), by the same reading as
    // `recordSealedMedia`. A recording still importing, staged or claimed was refused above (its transcript is the next write), so this is a failed, dismissed or finished import, or a platform-notice meeting.
    if ((await meetingImportState(ctx, input.meetingId, userId)).imported) {
      throw new DomainError('IMPORT_ONLY', 403, 'This meeting holds only the recording imported from its meeting platform');
    }
    // A capture still being heard from (the heartbeat is every 30 seconds, and the capture is over after 90 without one) is a recording in progress: its own text is not replaced by a file.
    const capturing = await sql<{ one: number }>`
      SELECT 1 AS one FROM ludy_meetings.capture_session
       WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid AND ended_at IS NULL AND last_seen_at >= pg_catalog.now() - interval '90 seconds'
       LIMIT 1`.execute(ctx.trx);
    if (capturing.rows.length > 0) throw new DomainError('MEETING_IN_PROGRESS', 409, 'Cuộc họp này đang được ghi; hãy thêm tệp sau khi ghi xong');
    await replaceDraft(ctx, input.meetingId, parsed.segments, { tainted: true, source: 'file' });
    ctx.audit({ meetingId: input.meetingId, format: parsed.format, stored: parsed.segments.length, labelled: parsed.labelled, estimatedTimes: parsed.estimatedTimes });
    return { meetingId: input.meetingId, stored: parsed.segments.length, labelled: parsed.labelled, estimatedTimes: parsed.estimatedTimes };
  },
});
