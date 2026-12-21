// SPDX-License-Identifier: AGPL-3.0-only
// The title of a meeting (#3947): the recorder's Vy suggests up to three candidates from the transcript (the start and the status here, the same guards as the chapters' run: a switch, the recorder, a
// transcript, not while it is being transcribed) and the recorder's own click sets one (the rename). Nothing about a suggestion is stored: the candidates go back to the recorder's browser and the run's result
// row holds counts only (apps/kernel member-vy-ports.ts). The rename is an ordinary command of the recorder, whatever the title came from: a pick or a title typed by hand.
import { MEETING_TITLE_MAX, cleanTemplateText, zMeetingRename, zMeetingRenamed, zSummaryRef, zSummaryStart, zSummaryStarted, zSummaryStatus } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { readingStage } from './reading-stage.ts';
import { dayText, vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, userOf } from './transcript.ts';

export const TITLE_FEATURE = 'meetings.title';

const TRIM_WHITESPACE_CHARS = ' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = (what: string) => new DomainError('FORBIDDEN', 403, `Only the meeting recorder can ${what}`);
const summaryOff = () => new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the title by hand');

function isValidDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidDate(ctx.now) ? ctx.now : new Date();
}

/** Returns true when `text` contains an unpaired UTF-16 high or low surrogate code unit. */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Maps a non-null `vyReason(ctx)` refusal to the title-suggestion DomainError code and HTTP status (fail closed). */
export function assertTitleVyReason(vy: string | null): void {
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

/**
 * Scrubs control, invisible, and bidi characters, normalizes Vietnamese text to NFC, rejects lone surrogates or blank titles,
 * and enforces MEETING_TITLE_MAX by Unicode code-point count (and UTF-16 output contract bound).
 */
export function normalizeMeetingTitle(raw: string): string {
  if (hasLoneSurrogate(raw)) {
    throw new DomainError('INVALID', 422, 'A meeting title cannot contain malformed Unicode characters');
  }
  const title = cleanTemplateText(raw).normalize('NFC');
  if (title === '') throw new DomainError('MEETING_TITLE_EMPTY', 422, 'A meeting needs a title');
  if (Array.from(title).length > MEETING_TITLE_MAX || title.length > MEETING_TITLE_MAX) {
    throw new DomainError('MEETING_TITLE_TOO_LONG', 422, 'A meeting title holds at most 200 characters');
  }
  return title;
}

export interface TitleMeetingRow {
  id: string;
  recorder_user_id: string;
}

/**
 * Loads meeting metadata (id, recorder_user_id, text_retention_date) under caller RLS without acquiring row locks,
 * failing closed with 404 MEETING_NOT_FOUND when unreadable, deleted, or past its text retention date relative to `now`.
 */
export async function readTitleMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  now: Date,
): Promise<TitleMeetingRow> {
  const meeting = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
  };
}

// Re-reads the meeting without a row lock when a recorder-scoped FOR SHARE, FOR NO KEY UPDATE, or UPDATE returns 0 rows
// under meeting_update RLS, distinguishing a non-recorder or concurrent recorder transfer on a still-readable unexpired
// meeting (403 FORBIDDEN) from an unreadable, deleted, or expired meeting (404 MEETING_NOT_FOUND).
async function failClosedMissingMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
  what: string,
): Promise<never> {
  const readable = await readTitleMeeting(trx, orgId, meetingId, now);
  if (readable.recorder_user_id !== userId) throw recorderOnly(what);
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

// Starts the recorder's own Vy run for this meeting's title suggestions: the recorder only, with the deployment's switch on, Vy allowed and a non-blank transcript to read, not while this meeting is being transcribed or already has a live title run. The
// kernel's run.start then checks vy.use, the kill switches, the global ai switch and the budget, makes the member's Vy and this run, and binds the run's subject to this meeting. Nothing is read or sent here.
export const titleStart = defineCommand({
  name: 'meetings.title.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (!isSummaryEnabled()) throw summaryOff();
    const preMeeting = await readTitleMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (preMeeting.recorder_user_id !== userId) throw recorderOnly('ask Vy for a title');
    assertTitleVyReason(await vyReason(ctx));
    // The meeting's media lock and a FOR SHARE hold on the meeting, as the summary's and the chapters' start take them (#3187).
    await lockMeetingMedia(ctx, input.meetingId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forShare()
      .executeTakeFirst();
    if (!locked) {
      return await failClosedMissingMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now, 'ask Vy for a title');
    }
    if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now)) {
      throw notFound();
    }
    if (locked.recorder_user_id !== userId) {
      throw recorderOnly('ask Vy for a title');
    }
    const liveTranscribe = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (liveTranscribe.status !== 'ok' || liveTranscribe.value.live) {
      throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    }
    const liveTitle = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: TITLE_FEATURE, subjectId: input.meetingId });
    if (liveTitle.status !== 'ok' || liveTitle.value.live) {
      throw new DomainError('VY_RUN_BUSY', 409, 'Vy is already suggesting a title for this meeting; wait for it to finish');
    }
    const hasTranscript = await hasNonBlankTranscript(ctx.trx, ctx.orgId, input.meetingId);
    if (!hasTranscript) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to suggest a title from yet');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: TITLE_FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    // The suggestions rest on the transcript of the recording: it is in use from here on (#3187), under the media lock a replacement takes.
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

// Whether the recorder's Vy may suggest a title now (the recorder, the deployment's switch, vy.use, kill switches and budget), for the button.
export const titleStatus = defineQuery({
  name: 'meetings.title.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await readTitleMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const reason = meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

// The recorder gives the meeting a new title: a pick from Vy's suggestions or one typed by hand. The recorder only. The title is the recorder's own text whatever it came from (#5925): it claims no
// provenance (no AI mark, no source key), the suggestions are never stored, and the recorder could type the same words, so a suggestion that went out of date in a tab (a name erased in another session) is
// not re-checked here: the rule is that the recorder owns the title. The same tab's redaction drops the suggestions on screen (the component remounts on `redactedEpoch`). The title is the recorder's own text, so it is cleaned (control, bidi, zero-width and
// separator characters out, spaces folded, one line, Vietnamese normalized to NFC) and kept to 1 to 200 characters, the bounds of a title at creation, but not held to the checks of a suggestion (a figure the transcript does not say is
// the recorder's to write). The audit row holds the meeting's id only: never the old or the new title.
export const meetingRename = defineCommand({
  name: 'meetings.meeting.rename',
  input: zMeetingRename,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!locked) {
      return await failClosedMissingMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now, 'rename it');
    }
    if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now)) {
      throw notFound();
    }
    if (locked.recorder_user_id !== userId) {
      throw recorderOnly('rename it');
    }
    const title = normalizeMeetingTitle(input.title);
    const updated = await ctx.trx
      .updateTable('ludy_meetings.meeting')
      .set({ title, updated_at: now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .where('recorder_user_id', '=', userId)
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      return await failClosedMissingMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now, 'rename it');
    }
    ctx.audit({ meetingId: input.meetingId });
    return zMeetingRenamed.parse({ meetingId: input.meetingId, title });
  },
});

export const titleCommands = [titleStart, meetingRename];
export const titleQueries = [titleStatus];
