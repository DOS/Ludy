// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888): the recorder's Vy drafts a written procedure (a title and numbered steps, each citing the transcript lines it rests on) from the meeting's transcript, and the recorder may keep it as
// ONE private note. The start, the status and the facts are here; the recorder's save (meetings.procedure.save) is a copy of a finished Vy result and lives with the other copies in summary.ts.
// The run's subject is the meeting, and its private result (sealed to the recorder) holds the checked proposal and a fingerprint of the transcript lines it was written from (procedureTranscriptHash, over ALL the
// lines the proposal was written from, read by loadProcedureLines): a meeting's delete drops the result and cancels a run in flight, a redaction drops it through kernel.member_vy.subject_results.drop, and the save
// refuses a proposal whose lines changed since. The audit rows hold ids and counts, never text. Nothing here publishes anything or makes a task.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  zProcedureFacts,
  zSummaryRef,
  zSummaryStart,
  zSummaryStarted,
  zSummaryStatus,
  type ProcedureFacts,
  type ProcedureLine,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { readingStage } from './reading-stage.ts';
import { dayText, vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, userOf } from './transcript.ts';

export const PROCEDURE_FEATURE = 'meetings.procedure';
/** Maximum transcript lines loaded for a procedure draft or verification (matches zProcedureFacts cap). */
export const PROCEDURE_LINES_MAX = 100_000;
export const PROCEDURE_START_LOCK_PREFIX = 'meetings.procedure.start';

const TRIM_WHITESPACE_CHARS = ' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const TRIM_WHITESPACE_SET = new Set(TRIM_WHITESPACE_CHARS);

function hasNonBlankText(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (!TRIM_WHITESPACE_SET.has(text[i] as string)) return true;
  }
  return false;
}

export interface ProcedureMeeting {
  id: string;
  recorder_user_id: string;
  language: 'vi' | 'en';
}

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to write a procedure from the meeting');
const summaryOff = () => new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');

// CommandContext carries a deterministic ctx.now; QueryContext has no ctx.now on the runtime,
// so honor ctx.now whenever present and fall back to new Date() otherwise.
export function clockNow(ctx: { now?: Date }): Date {
  return 'now' in ctx && ctx.now instanceof Date && !Number.isNaN(ctx.now.getTime()) ? ctx.now : new Date();
}

/** Maps a non-null `vyReason(ctx)` refusal to the procedure DomainError code and HTTP status (fail closed). */
export function assertProcedureVyReason(vy: string | null): void {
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

/** Normalizes a transcript line's start second to a finite non-negative integer. */
export function normalizeProcedureSecond(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return 0;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(n)));
}

async function lockProcedureStart(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<void> {
  const key = `${PROCEDURE_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${meetingId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

// Loads meeting metadata needed by procedure handlers in one query (id, recorder_user_id, language, text_retention_date),
// failing closed with 404 MEETING_NOT_FOUND when unreadable, deleted, or past its text retention date relative to ctx.now.
export async function readProcedureMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date },
  meetingId: string,
): Promise<ProcedureMeeting> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', 'language', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(clockNow(ctx)))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
    language: meeting.language === 'en' ? 'en' : 'vi',
  };
}

// Starts the recorder's own Vy run for this meeting's procedure: the recorder only, with Notes installed, the deployment's switch on, Vy allowed, and a non-blank draft/published transcript to read,
// not while this meeting is being transcribed. The kernel's run.start then checks vy.use, the kill switches, the global ai switch and the budget, and makes the member's Vy and this run. Nothing is read or sent here.
export const procedureStart = defineCommand({
  name: 'meetings.procedure.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    if (!ctx.installed('notes') || !isSummaryEnabled()) throw summaryOff();
    const preMeeting = await readProcedureMeeting(ctx, input.meetingId);
    if (preMeeting.recorder_user_id !== userId) throw recorderOnly();
    // Lock order: media advisory lock -> procedure start advisory lock -> meeting FOR SHARE (#3187).
    // Revalidate existence, retention against ctx.now, recorder ownership, Vy gates, live transcription, and transcript content under lock.
    await lockMeetingMedia(ctx, input.meetingId);
    await lockProcedureStart(ctx.trx, ctx.orgId, input.meetingId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forShare()
      .executeTakeFirst();
    if (!locked) {
      // FOR SHARE evaluates both meeting_read and meeting_update RLS (which requires recorder_user_id = ctx_user_id()).
      // Distinguish a concurrent recorder transfer on a still-readable, unexpired meeting (403) from delete/expiry/unreadable (404).
      const readable = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirst();
      if (
        readable &&
        (readable.text_day === null || dayText(readable.text_day) > vnDay(clockNow(ctx))) &&
        readable.recorder_user_id !== userId
      ) {
        throw recorderOnly();
      }
      throw notFound();
    }
    if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(clockNow(ctx))) {
      throw notFound();
    }
    if (locked.recorder_user_id !== userId) {
      throw recorderOnly();
    }
    assertProcedureVyReason(await vyReason(ctx));
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    const stage = await readingStage(ctx.trx, ctx.orgId, input.meetingId);
    const any = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', stage)
      .where(sql<boolean>`pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''`)
      .limit(1)
      .executeTakeFirst();
    if (!any) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: PROCEDURE_FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    // The proposal rests on the transcript of the recording: it is in use from here on (#3187), under the media lock a replacement takes.
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

// Whether the recorder's Vy may write a procedure from the meeting now (Notes installed, the recorder, the deployment's switch, vy.use, kill switches and budget), for the button.
export const procedureStatus = defineQuery({
  name: 'meetings.procedure.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await readProcedureMeeting(ctx, input.meetingId);
    // The save writes a note through the Notes app: with Notes off for the org the recorder would pay for a model run and then fail to save, so the card is not offered.
    const reason = !ctx.installed('notes') ? ('off' as const) : meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

// The lines a proposal is written from and checked against: the recorder's own read of the meeting's active transcript stage via readingStage ('draft' while any draft line exists, else 'published'),
// strictly bounded by PROCEDURE_LINES_MAX, in the order the transcript page shows them. `share` holds the rows FOR SHARE (the save, which must not see lines the draft purge deletes meanwhile).
// An unattributed line has an empty speaker label.
export async function loadProcedureLines(ctx: { trx: QueryContext['trx']; orgId: string }, meetingId: string, share = false): Promise<ProcedureLine[]> {
  const stage = await readingStage(ctx.trx, ctx.orgId, meetingId);
  const query = ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select([sql<number>`pg_catalog.floor(start_seconds)::int`.as('second'), 'speaker_label', 'text'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .orderBy('start_seconds')
    .orderBy('id')
    .limit(PROCEDURE_LINES_MAX + 1);
  // FOR SHARE evaluates transcript_segment_update RLS (which restricts UPDATE to stage = 'draft').
  // Only draft rows can be purged concurrently by meeting_draft_purge; published rows are already serialized by lockMeeting in procedureSave.
  const rows = await (share && stage === 'draft' ? query.forShare() : query).execute();
  if (rows.length > PROCEDURE_LINES_MAX) {
    throw new DomainError('PROCEDURE_TOO_LONG', 422, 'This transcript is too long for Vy to write a procedure');
  }
  return rows.map((r) => ({ second: normalizeProcedureSecond(r.second), speaker: r.speaker_label ?? '', text: r.text }));
}

// The fingerprint of the lines a proposal was written from: the first 32 hex characters of the sha256 of `[[second, speaker, text], ...]` in order. The run stores it and the save compares it with the lines now.
export function procedureTranscriptHash(lines: readonly ProcedureLine[]): string {
  return createHash('sha256')
    .update(JSON.stringify(lines.map((l) => [l.second, l.speaker, l.text])))
    .digest('hex')
    .slice(0, 32);
}

// The lines of one run, for the route that asks the model (never an RPC route of its own): the recorder only, with Notes installed and Vy allowed, with the fingerprint of exactly these lines.
// The transcript is the meeting's text, so a read leaves an audit row naming the meeting.
export const procedureFacts = defineQuery({
  name: 'meetings.procedure.facts',
  input: zSummaryRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ProcedureFacts> => {
    const userId = userOf(ctx.actor);
    if (!ctx.installed('notes')) throw summaryOff();
    const meeting = await readProcedureMeeting(ctx, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw recorderOnly();
    assertProcedureVyReason(await vyReason(ctx));
    const lines = await loadProcedureLines(ctx, input.meetingId);
    if (lines.length === 0 || !lines.some((line) => hasNonBlankText(line.text))) {
      throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    }
    return zProcedureFacts.parse({ meetingId: input.meetingId, language: meeting.language, lines, transcriptHash: procedureTranscriptHash(lines) });
  },
});

export const procedureCommands = [procedureStart];
export const procedureQueries = [procedureStatus, procedureFacts];
