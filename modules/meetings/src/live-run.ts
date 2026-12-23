// SPDX-License-Identifier: AGPL-3.0-only
// Live notes as the recorder's own Vy, the part that never reads a private result row (issue #3110, ADR-0052 decision 2, ADR-0049 stage B). The copy of a
// finished window, which does, is in live-notes.ts. The shape mirrors transcription (transcribe-run.ts and transcribe.ts):
//
//   meetings.live.start   the recorder's own click on "Ghi chú trực tiếp" for a meeting that opted in at its consent step (#3109): it starts the first
//                         window's run (kernel.member_vy.run.start, which checks vy.use, the four kill switches and the budget) and asks the worker for the
//                         job through an event that carries ids only.
//   (the worker)          enters the recorder's member-scoped context for that one run, reads that window's pieces through the live door
//                         (kernel.member_vy.meeting_audio.open in its live mode), transcribes them metered by audio length, and writes ONLY
//                         kernel.member_vy_result. The running notes are a run of their own (meetings.live.notes_start, below).
//   meetings.live.tick    (live-notes.ts) the pane's poll, the recorder's own action: copies a finished window into the preview lines,
//                         then starts the next window. The one command here that reads the private result row.
//   meetings.live.stop    the recorder stops the live notes; the recording and its upload are untouched.
//   meetings.live.status  what the pane shows: the opt-in, whether this deployment can do it, the state of the latest window and the lines so far.
//
// Why one run per window and not one run for the whole meeting (as ADR-0052 section 2 sketched): kernel.member_vy.result.store is terminal (it writes a row
// that must still be `running`, once), and a member-scoped background context may write nothing but its own result row (ADR-0049 decision 1), so a single
// four-hour run could show the recorder nothing until the meeting ended. One run per window keeps the ADR's intent, one live run at a time for the feature,
// and never cuts off a transcription or a summary (#3029).
import { sql } from 'kysely';
import {
  ITEM_TITLE_MAX,
  ITEMS_PER_MEETING_MAX,
  LIVE_CHUNK_MAX_COUNT,
  LIVE_WINDOW_PIECES,
  RESULT_DECISION_MAX,
  RESULT_DECISIONS_MAX,
  RESULT_SUMMARY_MAX,
  zLiveNotesAsk,
  zLiveNotesInput,
  zLiveRef,
  zLiveStart,
  zLiveStarted,
  zLiveStatus,
  zLiveStatusInput,
  zLiveStopped,
  type LiveNotesInput,
  type LiveStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, sha256Hex, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { assembleFacts, assembleState } from './live-assemble.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

export const LIVE_NOTES_FEATURE = 'meetings.live_notes';
// The running notes are a run of their own (a member's Vy has one live run per feature, and a window may be running): one model call, in the foreground.
export const LIVE_SUMMARY_FEATURE = 'meetings.live_summary';
// Upper bound per liveStatus poll matching LIVE_CHUNK_MAX_COUNT (seq 0..999 is unique per meeting), keeping the read bounded without truncating past a silent line or on stopped-meeting reloads.
export const LIVE_STATUS_LINES_MAX = LIVE_CHUNK_MAX_COUNT;
// Bounded draft meeting_result scan in notesInput (schema allows one draft per meeting; cap defensively).
export const LIVE_NOTES_DRAFTS_MAX = 10;
// Bounded draft action_item scan in notesInput matching the per-meeting action-item cap.
export const LIVE_NOTES_ITEMS_MAX = ITEMS_PER_MEETING_MAX;

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay and toISOString stay within 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

function parseFiniteDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  if (!parsed) return null;
  const ms = parsed.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? parsed : null;
}

function formatFiniteIso(value: unknown): string | null {
  const parsed = parseFiniteDate(value);
  return parsed ? parsed.toISOString() : null;
}

/** Parses serialized draft decisions safely, falling back to an empty list on corrupt JSON or non-string elements. */
export function parseDraftDecisions(raw: unknown): string[] {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed) ? parsed.filter((d): d is string => typeof d === 'string') : [];
}

/** Resolves the current timestamp from a finite ctx.now when available, otherwise from Postgres pg_catalog.now(). */
export async function resolveServerNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Promise<Date> {
  const fromCtx = parseFiniteDate(ctx.now);
  if (fromCtx !== null) return fromCtx;
  const { rows } = await sql<{ now: Date | string }>`SELECT pg_catalog.now() AS now`.execute(ctx.trx);
  return parseFiniteDate(rows[0]?.now) ?? clockNow(ctx);
}

// Whether this deployment can run live notes at all: the same switch and credential key transcription needs (set at start-up by apps/kernel), since a window is
// a transcription of the pieces. False: no run starts and the pane says the deployment does not do it.
let liveEnabled = false;
export function setLiveNotesEnabled(enabled: boolean): void {
  liveEnabled = enabled;
}
let liveBroker = true;
export function setLiveNotesBroker(configured: boolean): void {
  liveBroker = configured;
}
export const liveNotesReady = (): boolean => liveEnabled && liveBroker;

// One start, tick or stop of a member's live notes at a time, as transcription locks its starts (#3033): without it two ticks of two tabs both see no live run
// and both start a window, and the second would supersede the first after it spent budget.
export async function lockLive(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const key = `meetings.live_notes:${orgId.trim().toLowerCase()}:${userId.trim().toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

export interface LiveMeeting {
  recorder_user_id: string;
  live_notes: boolean;
  audio_day: string;
}

// The meeting a live notes command acts on, with what every one of them checks: it exists and is readable, the caller recorded it, it opted in, and its audio
// period has not ended (from that day a window would only fail).
export async function openLiveMeeting(ctx: CommandContext | QueryContext, meetingId: string, what: string): Promise<LiveMeeting> {
  const userId = userOf(ctx.actor);
  const now = await resolveServerNow(ctx);
  await openMeeting(ctx.trx, ctx.orgId, meetingId, now);
  const row = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['recorder_user_id', 'live_notes', sql<string>`audio_retention_date::text`.as('audio_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!row) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  if (row.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw new DomainError('FORBIDDEN', 403, `Only the meeting recorder can ${what}`);
  if (!row.live_notes) throw new DomainError('LIVE_NOTES_NOT_ENABLED', 409, 'Live notes were not turned on for this meeting');
  if (dayText(row.audio_day) <= vnDay(now)) throw new DomainError('MEDIA_RETENTION_PASSED', 409, 'The retention period of this meeting has ended');
  return row;
}

// Whether the recording has ended: its final audio or video is recorded (meetings.media.record, which also deleted the pieces), so no window follows.
export async function recordingEnded(ctx: CommandContext | QueryContext, meetingId: string): Promise<boolean> {
  const { rows } = await sql<{ done: boolean }>`
    SELECT (EXISTS (SELECT 1 FROM ludy_meetings.audio_segment WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${meetingId}::uuid)
         OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_video WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${meetingId}::uuid)) AS done`.execute(ctx.trx);
  return rows[0]?.done === true;
}

// The piece the preview has reached, so the next window asks for what follows it. -1: nothing copied yet.
export async function lastLineSeq(ctx: CommandContext | QueryContext, meetingId: string): Promise<number> {
  const { rows } = await sql<{ seq: number | null }>`
    SELECT MAX(seq)::int AS seq FROM ludy_meetings.live_line WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${meetingId}::uuid`.execute(ctx.trx);
  return rows[0]?.seq ?? -1;
}

// Starts one window's run for this meeting, as the recorder, and asks the worker for it. The caller holds the live lock and has checked the meeting.
export async function startWindow(ctx: CommandContext, meetingId: string, afterSeq: number): Promise<string | null> {
  const userId = userOf(ctx.actor);
  // Nothing new to transcribe: no run and no spend. The pane waits and ticks again.
  const { rows: next } = await sql<{ has_chunks: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_meetings.live_chunk
      WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${meetingId}::uuid AND seq > ${afterSeq}::int
    ) AS has_chunks`.execute(ctx.trx);
  if (next[0]?.has_chunks !== true) return null;
  const started = await ctx.run<{ runId: string; resultId: string }>('kernel.member_vy.run.start', { feature: LIVE_NOTES_FEATURE, subjectType: 'meeting', subjectId: meetingId });
  // kernel.member_vy.run.start lazily provisions the member's member_vy agent row inside ctx.trx via ensureMemberVyAgent;
  // fail cleanly with DomainError (rolling back ctx.trx) instead of raw NoResultError if the row is absent.
  const agent = await ctx.trx
    .selectFrom('ludy_kernel.agent')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', 'member_vy')
    .where('member_user_id', '=', userId)
    .executeTakeFirst();
  if (!agent) throw new DomainError('NOT_FOUND', 404, 'Member Vy agent was not found for this user');
  await ctx.emit('meetings.live_notes.requested', {
    meetingId,
    runId: started.runId,
    agentId: agent.id,
    afterSeq,
    pieces: LIVE_WINDOW_PIECES,
  });
  return started.runId;
}

export interface LatestLiveWindow {
  runId: string;
  state: 'running' | 'ready' | 'failed';
  errorCode: string | null;
}

// The state of the recorder's latest window, for the pane and for the tick.
export async function latestWindow(ctx: CommandContext | QueryContext, meetingId: string): Promise<LatestLiveWindow | null> {
  const latest = await ctx.query<LatestLiveWindow | null>('kernel.member_vy.run.latest', {
    feature: LIVE_NOTES_FEATURE,
    subjectType: 'meeting',
    subjectId: meetingId,
  });
  return latest.status === 'ok' ? latest.value : null;
}

export const liveStart = defineCommand({
  name: 'meetings.live.start',
  input: zLiveStart,
  // The click sends the meeting's audio to the transcription provider and spends the AI budget: an external effect (R2, plan section 4.7), the click being the
  // person's approval of that spend for this meeting.
  risk: 'R2',
  sideEffect: 'external',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    await lockLive(ctx.trx, ctx.orgId, userId);
    await openLiveMeeting(ctx, input.meetingId, 'start its live notes');
    if (!liveEnabled) throw new DomainError('TRANSCRIBE_OFF', 422, 'Transcription is not turned on here; the meeting works as it did');
    if (!liveBroker) throw new DomainError('TRANSCRIBE_NO_BROKER', 503, 'Transcription needs the deployment credential key (CREDENTIAL_KEY or CREDENTIAL_KEY_FILE); ask the operator');
    if (await recordingEnded(ctx, input.meetingId)) throw new DomainError('LIVE_CLOSED', 409, 'The recording of this meeting has ended');
    // A window of this meeting that is still going is not started over; a run of this feature for ANOTHER meeting of the recorder is not cut off either.
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: LIVE_NOTES_FEATURE, subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) throw new DomainError('LIVE_RUNNING', 409, 'The live notes of this meeting are already running');
    const other = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: LIVE_NOTES_FEATURE });
    if (other.status !== 'ok' || other.value.live) throw new DomainError('LIVE_OTHER_RUNNING', 409, 'Another meeting of yours is taking live notes; stop it first');
    const runId = await startWindow(ctx, input.meetingId, await lastLineSeq(ctx, input.meetingId));
    if (runId === null) throw new DomainError('LIVE_NO_AUDIO', 422, 'No audio of this meeting has arrived yet');
    ctx.audit({ meetingId: input.meetingId, runId });
    return zLiveStarted.parse({ meetingId: input.meetingId, runId });
  },
});

// Stops the live notes: a window that is running is cancelled; with none running (the usual case between two windows) a run of its own is started and cancelled at once and
// stays the latest, the marker the next tick reads as "stopped", so it starts nothing. Nothing is spent and no audio goes to the provider afterwards; the recording and its upload
// are never touched. A finished window the tick had not copied yet is not: it is at most a window of text of a preview the batch transcript replaces. Start begins again.
export const liveStop = defineCommand({
  name: 'meetings.live.stop',
  runsWhenOff: 'stops live notes AI transcription for an active meeting, so AI spend can still be stopped while Meetings is off',
  input: zLiveRef,
  // Stopping the recorder's own run spends nothing and sends nothing.
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    await lockLive(ctx.trx, ctx.orgId, userId);
    await openLiveMeeting(ctx, input.meetingId, 'stop its live notes');
    const latestLookup = await ctx.query<LatestLiveWindow | null>('kernel.member_vy.run.latest', {
      feature: LIVE_NOTES_FEATURE,
      subjectType: 'meeting',
      subjectId: input.meetingId,
    });
    if (latestLookup.status !== 'ok') {
      throw new DomainError('SERVICE_UNAVAILABLE', 503, 'Could not verify the current live notes run; try again');
    }
    const latest = latestLookup.value;
    // Nothing ever started, or already stopped (a failed or cancelled run is the latest).
    if (latest === null || latest.state === 'failed') return zLiveStopped.parse({ meetingId: input.meetingId, stopped: false });
    let runId = latest.runId;
    if (latest.state !== 'running') runId = (await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: LIVE_NOTES_FEATURE, subjectType: 'meeting', subjectId: input.meetingId })).runId;
    const cancelled = await ctx.run<{ cancelled: boolean }>('kernel.member_vy.run.cancel', { runId });
    ctx.audit({ meetingId: input.meetingId, runId, stopped: cancelled.cancelled });
    return zLiveStopped.parse({ meetingId: input.meetingId, stopped: cancelled.cancelled });
  },
});

export const liveStatus = defineQuery({
  name: 'meetings.live.status',
  input: zLiveStatusInput,
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<LiveStatus> => {
    const userId = userOf(ctx.actor);
    const now = await resolveServerNow(ctx);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const meeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['recorder_user_id', 'live_notes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!meeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    const empty: LiveStatus = {
      meetingId: input.meetingId,
      optedIn: meeting.live_notes,
      enabled: liveNotesReady(),
      state: 'off',
      runId: null,
      errorCode: null,
      lines: [],
      nextAfterSeq: null,
      notesUpdatedAt: null,
      assemble: { available: false, reason: 'no_pieces', pieces: 0, missing: [] },
    };
    // Only the recorder sees the preview: an attendee, an owner, an admin and every other member get the empty pane, as they do for a draft.
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) return zLiveStatus.parse(empty);
    let linesQuery = ctx.trx
      .selectFrom('ludy_meetings.live_line')
      .select(['id', 'seq', 'start_seconds', 'end_seconds', 'text'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId);
    if (input.afterSeq !== undefined) {
      linesQuery = linesQuery.where('seq', '>', input.afterSeq);
    }
    const allRows = await linesQuery.orderBy('seq').limit(LIVE_STATUS_LINES_MAX).execute();
    // Advance the cursor only across contiguous non-empty lines so a silent (empty) or missing seq that receives text later is never skipped.
    let nextAfterSeq: number | null = input.afterSeq ?? null;
    let expectedSeq = (input.afterSeq ?? -1) + 1;
    for (const row of allRows) {
      if (row.seq !== expectedSeq || row.text === '') break;
      nextAfterSeq = row.seq;
      expectedSeq += 1;
    }
    // A silent piece is a line with no text: it marks how far the preview has read and is not shown.
    const lines = allRows.filter((l) => l.text !== '');
    const notes = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('feature', '=', LIVE_NOTES_FEATURE)
      .where('stage', '=', 'draft')
      .executeTakeFirst();
    const latest = await latestWindow(ctx, input.meetingId);
    return zLiveStatus.parse({
      ...empty,
      state: latest === null ? 'off' : latest.state === 'running' ? 'running' : latest.state === 'ready' ? 'waiting' : 'stopped',
      runId: latest?.runId ?? null,
      errorCode: latest?.errorCode ?? null,
      lines: lines.map((l) => ({ id: l.id, seq: l.seq, startSeconds: l.start_seconds, endSeconds: l.end_seconds, text: l.text })),
      nextAfterSeq,
      notesUpdatedAt: notes ? formatFiniteIso(notes.updated_at) : null,
      assemble: assembleState(await assembleFacts(ctx, input.meetingId, now)),
    });
  },
});

/** The text cut to `max` code points (a pictograph is one, though two UTF-16 units: the bounds of the stored notes count characters as the database does); the same string when it fits. */
function clipCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}

// The lines the running notes have not read yet, with the notes as they stand: what the model is given and all it is given (the new text and the previous notes
// only, ADR-0052 section 2, so the cost of a refresh does not grow with the meeting). A line is new when it was written after the run that made the live draft was
// STARTED (not after the draft was copied: a line the ticks copy while the model is working must be read by the next refresh, not skipped); a line the last refresh also
// read may come back once, which the previous notes absorb. Read in the recorder's own context, so only the recorder can ask. When the recorder holds a draft of their own
// the live notes do not fight it and read nothing, so nothing is spent.
//
// `through` bounds the lines to those written up to that line (#5932): the copy of a finished run keys the lines the run read and not the ones written while the model was working. Without it the latest lines count.
async function notesInput(ctx: CommandContext | QueryContext, meetingId: string, through: number | null = null): Promise<LiveNotesInput> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['language'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  const drafts = await ctx.trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['summary', 'decisions', 'updated_at', 'feature', 'source_run_id'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'draft')
    .orderBy('updated_at', 'desc')
    .orderBy('id', 'asc')
    .limit(LIVE_NOTES_DRAFTS_MAX)
    .execute();
  const other = drafts.some((d) => d.feature !== LIVE_NOTES_FEATURE);
  const draft = drafts.find((d) => d.feature === LIVE_NOTES_FEATURE);
  let since: Date | null = null;
  if (draft) {
    const run = draft.source_run_id
      ? await ctx.trx.selectFrom('ludy_kernel.ai_run').select('started_at').where('org_id', '=', ctx.orgId).where('id', '=', draft.source_run_id).executeTakeFirst()
      : undefined;
    since = parseFiniteDate(run?.started_at) ?? parseFiniteDate(draft.updated_at);
  }
  const items = draft
    ? await ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select(['title'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', meetingId)
        .where('stage', '=', 'draft')
        .where('source_run_id', 'is not', null)
        .orderBy('created_at')
        // Items made in one statement share a time: the id fixes their order, so the key of the previous notes is the same wherever it is computed (#5932).
        .orderBy('id')
        .limit(LIVE_NOTES_ITEMS_MAX)
        .execute()
    : [];
  let lines: Array<{ seq: number; start_seconds: number; end_seconds: number; text: string }> = [];
  if (!other) {
    let query = ctx.trx
      .selectFrom('ludy_meetings.live_line')
      .select(['seq', 'start_seconds', 'end_seconds', 'text'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .where('text', '<>', '');
    if (since !== null) query = query.where('created_at', '>', since);
    if (through !== null) query = query.where('seq', '<=', through);
    // At most the latest LIVE_NOTES_LINES_MAX lines: a gap longer than that (the page was closed, the budget was out) is not read by the live notes; the batch summary
    // after the meeting reads the whole transcript.
    lines = (await query.orderBy('seq', 'desc').limit(LIVE_NOTES_LINES_MAX).execute()).reverse();
  }
  // The draft is written with these bounds (the live notes writer cuts at them in code points, the database holds the summary and the item titles to them in characters, and 50 decisions at most), and the contract states them (#11876), so
  // a stored draft that passed them parses. The clip is the safety net for a row that did not (an older writer): the notes are read cut, never refused, so one odd row cannot stop the live notes of a meeting. A text that fits is returned as it is,
  // so the key of the previous notes (#5932) does not change for any draft that holds the bounds.
  const previous = draft
    ? {
        summary: clipCodePoints(typeof draft.summary === 'string' ? draft.summary : '', RESULT_SUMMARY_MAX),
        decisions: parseDraftDecisions(draft.decisions)
          .slice(0, RESULT_DECISIONS_MAX)
          .map((d) => clipCodePoints(d, RESULT_DECISION_MAX)),
        items: items.map((i) => clipCodePoints(i.title, ITEM_TITLE_MAX)),
      }
    : null;
  const shown = lines.map((l) => ({ startSeconds: l.start_seconds, endSeconds: l.end_seconds, text: l.text }));
  return zLiveNotesInput.parse({
    meetingId,
    language: meeting.language,
    previous,
    lines: shown,
    // The key of exactly what the model is given: the previous notes and these lines (#5932).
    sourceKey: sha256Hex(JSON.stringify(['live_source', previous, shown.map((l) => [l.startSeconds, l.endSeconds, l.text])])),
    // The lines are in seq order, so the last one is the furthest the run reads.
    sourceThrough: lines.at(-1)?.seq ?? -1,
  });
}

/** The key of the lines and the previous notes a live notes run read, as they are now (#5932): what `meetings.live.notes_copy` compares with the key the run stored. `through` is the last line the run read. */
export async function currentLiveSourceKey(ctx: CommandContext | QueryContext, meetingId: string, through: number): Promise<string> {
  return (await notesInput(ctx, meetingId, through)).sourceKey as string;
}

// The most lines one refresh reads: about forty minutes of speech at one line per piece.
export const LIVE_NOTES_LINES_MAX = 160;

export const liveNotesInput = defineQuery({
  name: 'meetings.live.notes_input',
  input: zLiveRef,
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<LiveNotesInput> => {
    await openLiveMeeting(ctx, input.meetingId, 'read its live lines');
    return notesInput(ctx, input.meetingId);
  },
});

// Starts the run of one refresh of the running notes, as the recorder: the recorder only, the deployment's summary switch, a meeting that opted in, and new lines to
// read (none: no run and no spend, the answer is `null`). The kernel's run.start then checks vy.use, the kill switches and the budget. The route of apps/kernel makes
// the one model call after it, as the batch summary's route does.
export const liveNotesStart = defineCommand({
  name: 'meetings.live.notes_start',
  input: zLiveNotesAsk,
  // The model call spends the AI budget on the recorder's own click or on the pane they left open: the same external effect as a window (R2).
  risk: 'R2',
  sideEffect: 'external',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    await lockLive(ctx.trx, ctx.orgId, userId);
    await openLiveMeeting(ctx, input.meetingId, 'ask for its running notes');
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Notes by Vy are not turned on here');
    const pending = await notesInput(ctx, input.meetingId);
    if (pending.lines.length === 0) return { meetingId: input.meetingId, runId: null };
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: LIVE_SUMMARY_FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId, lines: pending.lines.length });
    return { meetingId: input.meetingId, runId: started.runId as string | null };
  },
});

export const liveRunCommands = [liveStart, liveStop, liveNotesStart];
export const liveRunQueries = [liveStatus, liveNotesInput];
