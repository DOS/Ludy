// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy summarizing a meeting, the parts that never read a private result row (#2580, M6 part B; #2941): the start, the status and the recorder's review
// of a draft. The copy of a finished result into the draft, which does, is in summary.ts. A feature that must not cut off a paid transcription asks the kernel
// (kernel.member_vy.run.live) instead of reading the private rows itself.
import { sql } from 'kysely';
import {
  TRANSCRIPT_SEGMENTS_MAX,
  zDraftReview,
  zDraftReviewed,
  zSummaryRef,
  zSummaryStart,
  zSummaryStarted,
  zSummaryStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, clockNow, draftLineState, openMeeting, userOf } from './transcript.ts';

export const SUMMARY_FEATURE = 'meetings.summary';
const FEATURE = SUMMARY_FEATURE;
export const DRAFT_REVIEW_BATCH = 500;

/**
 * Acquires FOR NO KEY UPDATE on the meeting row and re-verifies active text retention against `vnDay(now)`
 * and recorder ownership under the lock (#11210). When `meeting_update` RLS returns 0 rows, re-reads unlocked
 * `openMeeting(..., now)` to distinguish a concurrent recorder transfer on a readable unexpired meeting (403)
 * from concurrent deletion or text-retention expiry (404).
 */
export async function lockRecorderMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
  onNotRecorder: () => DomainError,
): Promise<{ id: string; recorder_user_id: string; text_day: string | null }> {
  const held = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!held) {
    const readable = await openMeeting(trx, orgId, meetingId, now);
    if (readable.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw onNotRecorder();
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  if (held.text_day !== null && dayText(held.text_day) <= vnDay(now)) {
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  if (held.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw onNotRecorder();
  return held;
}

// Whether this deployment lets the recorder's Vy summarize (MEETINGS_SUMMARY=on), set at start-up from the config: false until set.
let summaryEnabled = false;
export function setSummaryEnabled(enabled: boolean): void {
  summaryEnabled = enabled;
}
export function isSummaryEnabled(): boolean {
  return summaryEnabled;
}

// Starts the recorder's own Vy run for this meeting's summary: the recorder only, with the deployment's switch on and a transcript to read. The kernel's
// run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and the budget, makes the member's Vy and this run, and binds the
// run's subject to this meeting; nothing is read or sent here. The route that calls the model (apps/kernel) runs this first and reads the transcript after.
export const summaryStart = defineCommand({
  name: 'meetings.summary.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (!summaryEnabled) throw new DomainError('SUMMARY_OFF', 422, 'Summaries by Vy are not turned on here; type the summary by hand');
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to summarize it');
    }
    // The meeting's media lock, as a recording takes it (#3187): the stamp below is then ordered against a replacement of a joined recording.
    await lockMeetingMedia(ctx, input.meetingId);
    // Hold the meeting row FOR NO KEY UPDATE and re-verify active retention and recorder ownership so a concurrent erase, expiry, or recorder transfer cannot race a metered Vy run (#11210).
    await lockRecorderMeeting(
      ctx.trx,
      ctx.orgId,
      input.meetingId,
      userId,
      now,
      () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to summarize it'),
    );
    // A summary no longer supersedes a transcription (one live Vy run per feature, ADR-0049 decision 1, #3029): one of another meeting goes on. This meeting's own
    // transcription still blocks it, because a summary of a half-written transcript is wrong.
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    const any = await ctx.trx.selectFrom('ludy_meetings.transcript_segment').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).limit(1).executeTakeFirst();
    if (!any) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to summarize yet');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    // A summary rests on the transcript of the recording: it is in use from here on (#3187), under the media lock a replacement takes.
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

// Whether this deployment lets the recorder's Vy summarize, and the latest private summary run state (#13450).
export const summaryStatus = defineQuery({
  name: 'meetings.summary.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const reason = !summaryEnabled ? ('off' as const) : meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase() ? ('not_recorder' as const) : null;
    if (reason !== null) {
      return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: false, reason, state: 'none', runId: null, errorCode: null, copied: false });
    }
    // Expose only run state and ids from the kernel (never reading private result body rows here).
    const latest = await ctx.query<{ runId: string; state: 'running' | 'ready' | 'failed'; errorCode: string | null; expiresAt?: unknown } | null>('kernel.member_vy.run.latest', {
      feature: FEATURE,
      subjectType: 'meeting',
      subjectId: input.meetingId,
    });
    if (latest.status !== 'ok' || latest.value === null) {
      return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: true, reason: null, state: 'none', runId: null, errorCode: null, copied: false });
    }
    let copied = false;
    if (latest.value.state === 'ready') {
      const expiresMs = typeof latest.value.expiresAt === 'string' ? Date.parse(latest.value.expiresAt) : Number.NaN;
      const nowMs = now.getTime();
      if (!Number.isFinite(expiresMs) || !Number.isFinite(nowMs) || expiresMs <= nowMs) {
        return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: true, reason: null, state: 'none', runId: null, errorCode: null, copied: false });
      }
      const alreadyCopied = await ctx.trx
        .selectFrom('ludy_meetings.meeting_result')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('source_run_id', '=', latest.value.runId)
        .limit(1)
        .executeTakeFirst();
      copied = alreadyCopied !== undefined;
    }
    return zSummaryStatus.parse({
      meetingId: input.meetingId,
      enabled: true,
      reason: null,
      state: latest.value.state,
      runId: latest.value.runId,
      errorCode: latest.value.errorCode,
      copied,
    });
  },
});

// The recorder's explicit "I read this": the draft rows of their meeting lose the mark that says the model wrote them, so they can be shared. The database
// function checks again that the caller is the recorder, in a user context.
export const draftReview = defineCommand({
  name: 'meetings.draft.review',
  input: zDraftReview,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can review its draft');
    }
    // Always hold the meeting row FOR NO KEY UPDATE and re-verify active retention and recorder ownership before reviewing draft rows (#11210).
    await lockRecorderMeeting(
      ctx.trx,
      ctx.orgId,
      input.meetingId,
      userId,
      now,
      () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can review its draft'),
    );
    // The draft transcript lines a machine wrote (#4899) are read in the same click, but only the ones the screen showed: they are too many to name one by one, so the screen sends the key of the set it
    // showed (a digest of their ids), and with the meeting held the lines are found here and read only when they are still exactly that set. A line another tab copied or imported after this screen loaded
    // changes the key, and the review is refused (STALE_TRANSCRIPT_REVIEW) instead of reading what nobody looked at.
    let lines: string[] = [];
    if (input.transcript !== undefined) {
      const draftState = await draftLineState(ctx.trx, ctx.orgId, input.meetingId);
      if (draftState.unread === 0 || draftState.key !== input.transcript) {
        throw new DomainError('STALE_TRANSCRIPT_REVIEW', 409, 'Bản ghi lời nói đã thay đổi từ lúc bạn mở màn hình này; hãy mở lại để xem các dòng mới trước khi xác nhận');
      }
      if (draftState.unread > TRANSCRIPT_SEGMENTS_MAX) {
        throw new DomainError('TRANSCRIPT_TOO_LONG', 422, 'The draft transcript has more unread segments than can be reviewed at once');
      }
      lines = (
        await ctx.trx
          .selectFrom('ludy_meetings.transcript_segment')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .where('stage', '=', 'draft')
          .where('tainted', '=', true)
          .orderBy('id')
          .limit(TRANSCRIPT_SEGMENTS_MAX)
          .execute()
      ).map((r) => r.id);
    }
    const ids = [...new Set([...input.ids, ...lines].map((id) => id.toLowerCase()))];
    let cleared = 0;
    if (ids.length > 0) {
      for (let i = 0; i < ids.length; i += DRAFT_REVIEW_BATCH) {
        const batch = ids.slice(i, i + DRAFT_REVIEW_BATCH);
        const { rows } = await sql<{ n: number }>`SELECT ludy_meetings.draft_review(${ctx.orgId}::uuid, ${input.meetingId}::uuid, ${sql.val(batch)}::uuid[]) AS n`.execute(ctx.trx);
        cleared += Number(rows[0]?.n ?? 0);
      }
    }
    ctx.audit({ meetingId: input.meetingId, count: cleared });
    return zDraftReviewed.parse({ meetingId: input.meetingId, cleared });
  },
});

export const summaryRunCommands = [draftReview, summaryStart];
export const summaryRunQueries = [summaryStatus];
