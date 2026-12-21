// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy writing the table of contents of a meeting, the parts that never read a private result row (#3844): the start and the status. The copy of a finished result into the draft, which
// does, is in summary.ts (the one consumer file of the Vy results). The same switch as the summary (MEETINGS_SUMMARY), the same guards, its own feature key so it never cuts off a transcription,
// a summary, a translation or live notes (#3029).
import { zSummaryRef, zSummaryStart, zSummaryStarted, zSummaryStatus } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { readingStage } from './reading-stage.ts';
import { dayText, vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

export const CHAPTERS_FEATURE = 'meetings.chapters';

const TRIM_WHITESPACE_CHARS = ' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for its chapters');
const summaryOff = () => new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the chapters by hand');

/** Maps a non-null `vyReason(ctx)` refusal to the chapters DomainError code and HTTP status (fail closed). */
export function assertChaptersVyReason(vy: string | null): void {
  if (vy === null) return;
  switch (vy) {
    case 'forbidden':
      throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    case 'paused':
    case 'budget':
      throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
    case 'off':
    default:
      throw summaryOff();
  }
}

// Re-reads the meeting without a row lock when a recorder-scoped FOR SHARE returns 0 rows under meeting_update RLS,
// distinguishing a non-recorder or concurrent recorder transfer on a still-readable unexpired meeting (403 FORBIDDEN)
// from an unreadable, deleted, or expired meeting (404 MEETING_NOT_FOUND).
async function failClosedMissingMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
): Promise<never> {
  const readable = await openMeeting(trx, orgId, meetingId, now);
  if (readable.recorder_user_id !== userId) throw recorderOnly();
  throw notFound();
}

// Checks once whether the active reading stage ('draft' while any draft line exists, else 'published') holds at least one non-blank segment.
// Never uses FOR SHARE because transcript_segment_update RLS rejects FOR SHARE on stage = 'published' rows.
async function hasNonBlankTranscript(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<boolean> {
  const stage = await readingStage(trx, orgId, meetingId);
  const any = await trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('id')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .where(sql<boolean>`pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''`)
    .limit(1)
    .executeTakeFirst();
  return any !== undefined;
}

// Starts the recorder's own Vy run for this meeting's chapters: the recorder only, with the deployment's switch on, Vy allowed and a non-blank transcript to read, not while this meeting is being transcribed or already has a live chapters run. The kernel's
// run.start then checks vy.use, the kill switches, the global ai switch and the budget, makes the member's Vy and this run, and binds the run's subject to this meeting. Nothing is read or sent here.
export const chaptersStart = defineCommand({
  name: 'meetings.chapters.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (!isSummaryEnabled()) throw summaryOff();
    const preMeeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (preMeeting.recorder_user_id !== userId) throw recorderOnly();
    assertChaptersVyReason(await vyReason(ctx));
    // The meeting's media lock and a FOR SHARE hold on the meeting, as the summary's start takes them (#3187).
    await lockMeetingMedia(ctx, input.meetingId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forShare()
      .executeTakeFirst();
    if (!locked) {
      return await failClosedMissingMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now);
    }
    if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now)) {
      throw notFound();
    }
    if (locked.recorder_user_id !== userId) {
      throw recorderOnly();
    }
    const liveTranscribe = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (liveTranscribe.status !== 'ok' || liveTranscribe.value.live) {
      throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    }
    const liveChapters = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: CHAPTERS_FEATURE, subjectId: input.meetingId });
    if (liveChapters.status !== 'ok' || liveChapters.value.live) {
      throw new DomainError('VY_RUN_BUSY', 409, 'Vy is already writing chapters for this meeting; wait for it to finish');
    }
    const hasTranscript = await hasNonBlankTranscript(ctx.trx, ctx.orgId, input.meetingId);
    if (!hasTranscript) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to write chapters from yet');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: CHAPTERS_FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    // The chapters rest on the transcript of the recording: it is in use from here on (#3187), under the media lock a replacement takes.
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

// Whether this deployment lets the recorder's Vy write chapters, for the button.
export const chaptersStatus = defineQuery({
  name: 'meetings.chapters.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const reason = meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

export const chaptersRunCommands = [chaptersStart];
export const chaptersRunQueries = [chaptersStatus];
