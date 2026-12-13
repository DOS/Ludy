// SPDX-License-Identifier: AGPL-3.0-only
// Reads a meeting's published summary (or the recorder's non-empty draft) through the audited sensitive-query path
// and saves it as a note linked to the meeting (#1679, step N10): shared with the org when the meeting is open to the org, the author's private note when it is for attendees only (#6108).
import {
  formatMeetingSummaryNote,
  type Chapters,
  type MeetingDetail,
  type MeetingResults,
  type Note,
  type NoteFromMeetingSummaryInput,
  type NoteRefreshFromMeetingSummaryInput,
  type NoteWritten,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';

const MEETINGS_OFF = () => new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');

async function queryMeetingOrUnavailable<T>(
  runtime: Runtime,
  name: string,
  input: Record<string, unknown>,
  as: { actor: UserActor; orgId: string },
): Promise<T> {
  try {
    return await runtime.query<T>(name, input, as);
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      throw MEETINGS_OFF();
    }
    throw error;
  }
}

async function resolveFormattedMeetingSummary(
  runtime: Runtime,
  as: { actor: UserActor; orgId: string },
  meetingId: string,
  options: { overrideTitle?: string | undefined; includeHeldAt: boolean },
): Promise<{ title: string; body: string }> {
  const meeting = await queryMeetingOrUnavailable<MeetingDetail>(runtime, 'meetings.meeting.get', { meetingId }, as);
  const results = await queryMeetingOrUnavailable<MeetingResults>(runtime, 'meetings.result.get', { meetingId }, as);

  const hasContent = (r: { summary: string; decisions: readonly string[] } | null) =>
    r !== null && (r.summary.trim() !== '' || r.decisions.some((d) => d.trim() !== ''));

  const published = hasContent(results.published) ? results.published : null;
  let source = published;
  if (!source && results.isRecorder && hasContent(results.draft)) {
    if (results.draft?.tainted) {
      throw new DomainError('DRAFT_NOT_REVIEWED', 409, 'Hãy rà soát bản nháp của Vy trước khi lưu thành ghi chú');
    }
    source = results.draft;
  }
  if (!source) {
    throw new DomainError('MEETING_SUMMARY_EMPTY', 409, 'Cuộc họp chưa có tóm tắt để lưu thành ghi chú');
  }

  const eligibleItems = results.items.filter((item) =>
    published !== null ? item.stage === 'published' : item.stage === 'published' || (results.isRecorder && !item.tainted),
  );

  let chapters: Array<{ title: string; startMs: number | null }> = [];
  if (published !== null) {
    try {
      const chaptersRes = await runtime.query<Chapters>('meetings.chapters.get', { meetingId }, as);
      chapters = chaptersRes.published.map((chapter) => ({
        title: chapter.title,
        startMs: typeof chapter.startSeconds === 'number' ? chapter.startSeconds * 1000 : null,
      }));
    } catch {
      // Chapters are optional; omit gracefully when unavailable.
    }
  }

  const formatted = formatMeetingSummaryNote({
    meetingTitle: meeting.title,
    summary: source.summary,
    decisions: source.decisions,
    overrideTitle: options.overrideTitle,
    ...(options.includeHeldAt ? { heldAt: meeting.startedAt ?? meeting.createdAt } : {}),
    actionItems: eligibleItems.map((item) => ({
      title: item.title,
      dueOn: item.whenDate,
      ownerName: item.who.trim() || null,
    })),
    ...(chapters.length > 0 ? { chapters } : {}),
  });
  if (!formatted) {
    throw new DomainError('MEETING_SUMMARY_EMPTY', 409, 'Cuộc họp chưa có tóm tắt để lưu thành ghi chú');
  }
  return formatted;
}

export async function saveMeetingSummaryAsNote(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  input: NoteFromMeetingSummaryInput,
): Promise<NoteWritten> {
  const as = { actor, orgId };
  // Fail before issuing any sensitive read when Notes is disabled for the org or Meetings is absent/disabled.
  await runtime.query('notes.note.list', { view: 'mine', limit: 1 }, as);
  if (!runtime.installed('meetings')) {
    throw MEETINGS_OFF();
  }

  const formatted = await resolveFormattedMeetingSummary(runtime, as, input.meetingId, {
    overrideTitle: input.title,
    includeHeldAt: input.includeHeldAt === true,
  });

  return runtime.execute<NoteWritten>(
    'notes.note.from_meeting_summary',
    {
      meetingId: input.meetingId,
      title: formatted.title,
      body: formatted.body,
      ...(input.notebookId !== undefined ? { notebookId: input.notebookId } : {}),
      ...(input.asSop !== undefined ? { asSop: input.asSop } : {}),
      ...(input.reviewDueOn !== undefined ? { reviewDueOn: input.reviewDueOn } : {}),
    },
    as,
  );
}

export async function refreshMeetingSummaryNote(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  input: NoteRefreshFromMeetingSummaryInput,
): Promise<NoteWritten> {
  const as = { actor, orgId };
  if (!runtime.installed('meetings')) {
    throw MEETINGS_OFF();
  }
  const note = await runtime.query<Note>('notes.note.get', { noteId: input.noteId }, as);
  if (!note.mine) {
    throw new DomainError('NOTE_AUTHOR_ONLY', 403, 'Chỉ người viết ghi chú mới làm được việc này');
  }
  if (note.deletedAt !== null) {
    throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
  }
  if (!note.sourceMeetingId || note.sourceKind !== 'summary') {
    throw new DomainError('NOTE_NOT_MEETING_SUMMARY', 409, 'Ghi chú này không phải là ghi chú tóm tắt từ cuộc họp');
  }

  const formatted = await resolveFormattedMeetingSummary(runtime, as, note.sourceMeetingId, {
    includeHeldAt: true,
  });

  return runtime.execute<NoteWritten>(
    'notes.note.refresh_from_meeting_summary',
    {
      noteId: input.noteId,
      meetingId: note.sourceMeetingId,
      title: formatted.title,
      body: formatted.body,
    },
    as,
  );
}
