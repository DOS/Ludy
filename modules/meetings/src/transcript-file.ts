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
import { TranscriptFileError, parseTranscriptFile, zMeetingTranscriptFileImport, type MeetingLanguage, type ParsedTranscriptFile, type TranscriptFileErrorCode } from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { lockMeetingMedia } from './media-record.ts';
import { createMeetingRow } from './meeting-core.ts';
import { ROLES, replaceDraft } from './transcript.ts';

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
    let parsed: ParsedTranscriptFile;
    try {
      parsed = parseTranscriptFile(input.format, input.text, { defaultSpeaker: DEFAULT_SPEAKER[input.language] });
    } catch (error) {
      if (error instanceof TranscriptFileError) throw new DomainError('TRANSCRIPT_FILE_INVALID', 422, REFUSAL[error.reason], error.line === null ? { reason: error.reason } : { reason: error.reason, line: error.line });
      throw error;
    }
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
