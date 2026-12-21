// SPDX-License-Identifier: AGPL-3.0-only
// Live notes, the copy of a finished window (issue #3110, ADR-0052 decision 2, ADR-0049 stage B and decision 8). This is the one live notes command that reads
// the recorder's private Vy result row, so it is the module's sink for the feature (MEMBER_VY_SINKS): what it copies stays tainted and carries the run it came
// from. The rest of the shape is in live-run.ts.
//
// Two commands, both the recorder's own, both in their user context:
//   meetings.live.tick         the finished window, if there is one, is copied: its lines become ludy_meetings.live_line rows (the recorder's alone, "Bản nháp
//                              trực tiếp"); then the next window is started, unless the recording has ended, the pieces are gone or the recorder stopped.
//   meetings.live.notes_copy   the finished notes run (feature meetings.live_summary, made by the route of apps/kernel from the new lines and the previous notes
//                              only) replaces the earlier live draft: ludy_meetings.meeting_result and action_item, feature meetings.live_notes, stage draft,
//                              tainted, with the checks of plan section 5.3 the batch summary uses.
// Nothing here creates a task: an item is a suggestion until the recorder accepts it (meetings.action_item.accept), exactly as for the batch summary.
import { sql } from 'kysely';
import {
  ITEMS_PER_MEETING_MAX,
  ITEM_TEXT_MAX,
  ITEM_TITLE_MAX,
  LIVE_LINE_TEXT_MAX,
  RESULT_DECISION_MAX,
  RESULT_SUMMARY_MAX,
  zLiveNotesCopy,
  zLiveNotesDone,
  zLiveResult,
  zLiveTick,
  zLiveTicked,
  zSummaryResult,
  type LiveNotesDone,
  type LiveTicked,
  type SummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { itemFlags } from './results.ts';
import { matchAttendee, parseWhen } from './summary.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';
import { LIVE_NOTES_FEATURE, LIVE_SUMMARY_FEATURE, currentLiveSourceKey, lastLineSeq, latestWindow, lockLive, recordingEnded, startWindow } from './live-run.ts';

const MEETING_READERS_MAX = 500;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const MULTILINE_BREAK_RE = /\r\n|\r|[\u0085\u2028\u2029]/g;
const INLINE_BREAK_WS_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
// Strip Unicode control (\p{Cc}), format/bidi/zero-width (\p{Cf}), tag chars (U+E0000..U+E007F), and U+034F (CGJ, kept outside [...] for lint).
const UNSAFE_INLINE_RE = /(?:[\p{Cc}\p{Cf}\u{e0000}-\u{e007f}]|\u034f)+/gu;
const UNSAFE_MULTILINE_RE = /(?:(?!\n)\p{Cc}|[\p{Cf}\u{e0000}-\u{e007f}]|\u034f)+/gu;

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = (what: string) => new DomainError('FORBIDDEN', 403, `Only the meeting recorder can ${what}`);

function parseFiniteDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  const ms = parsed.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? parsed : null;
}

// Local deterministic clock helper compatible with QueryContext callers (honors finite ctx.now when provided).
function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && parseFiniteDate(ctx.now) !== null ? ctx.now : new Date();
}

function parseExpiresAtMs(expiresAt: string | Date): number | null {
  if (expiresAt instanceof Date) {
    const ms = expiresAt.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof expiresAt !== 'string' || expiresAt.trim() === '') return null;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) ? ms : null;
}

function truncateCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join('').trimEnd() : text;
}

function sanitizeInlineText(raw: string): string {
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(INLINE_BREAK_WS_RE, ' ')
    .replace(UNSAFE_INLINE_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sanitizeMultilineText(raw: string): string {
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(MULTILINE_BREAK_RE, '\n')
    .replace(/\t+/g, ' ')
    .replace(UNSAFE_MULTILINE_RE, '')
    .normalize('NFC')
    .trim();
}

function sanitizeLiveLineText(raw: string): string {
  if (raw === '') return '';
  return truncateCodePoints(sanitizeInlineText(raw), LIVE_LINE_TEXT_MAX);
}

interface SanitizedNotes {
  summary: string;
  decisions: string[];
  items: Array<{ title: string; who: string; when: string; seconds: number | null }>;
}

function sanitizeSummaryResult(notes: SummaryResult): SanitizedNotes {
  const summary = truncateCodePoints(sanitizeMultilineText(notes.summary), RESULT_SUMMARY_MAX);
  const decisions = notes.decisions
    .map((d) => truncateCodePoints(sanitizeInlineText(d), RESULT_DECISION_MAX))
    .filter((d) => d !== '');
  const items = notes.items
    .map((item) => ({
      title: truncateCodePoints(sanitizeInlineText(item.title), ITEM_TITLE_MAX),
      who: truncateCodePoints(sanitizeInlineText(item.who), ITEM_TEXT_MAX),
      when: truncateCodePoints(sanitizeInlineText(item.when), ITEM_TEXT_MAX),
      seconds: item.seconds,
    }))
    .filter((item) => item.title !== '');
  return { summary, decisions, items };
}

interface LockedLiveMeeting {
  id: string;
  recorder_user_id: string;
  live_notes: boolean;
  started_at: Date | null;
  audio_day: string;
  text_day: string | null;
}

// Acquires the meeting row lock FOR NO KEY UPDATE before checking recorder ownership, live-notes opt-in,
// or retention against `now` so concurrent deletes, retention updates, and redactions serialize without TOCTOU.
// When meeting_update RLS yields 0 rows, re-read unlocked to distinguish a non-recorder on a readable unexpired
// meeting (403 FORBIDDEN) from an unreadable, deleted, or text-expired meeting (404 MEETING_NOT_FOUND).
async function lockLiveMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
  what: string,
): Promise<LockedLiveMeeting> {
  const today = vnDay(now);
  const locked = await trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'recorder_user_id',
      'live_notes',
      'started_at',
      sql<string>`audio_retention_date::text`.as('audio_day'),
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!locked) {
    const readable = await trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', orgId)
      .where('id', '=', meetingId)
      .executeTakeFirst();
    if (!readable || (readable.text_day !== null && dayText(readable.text_day) <= today)) throw notFound();
    if (readable.recorder_user_id !== userId) throw recorderOnly(what);
    throw notFound();
  }
  if (locked.text_day !== null && dayText(locked.text_day) <= today) throw notFound();
  if (locked.recorder_user_id !== userId) throw recorderOnly(what);
  if (!locked.live_notes) throw new DomainError('LIVE_NOTES_NOT_ENABLED', 409, 'Live notes were not turned on for this meeting');
  if (dayText(locked.audio_day) <= today) throw new DomainError('MEDIA_RETENTION_PASSED', 409, 'The retention period of this meeting has ended');
  return locked;
}

export const liveTick = defineCommand({
  name: 'meetings.live.tick',
  input: zLiveTick,
  // It starts the next window, which sends audio to the provider and spends the budget: the same external effect as the first click (R2), which the recorder
  // approved by starting the live notes and keeps approving by leaving the pane open.
  risk: 'R2',
  sideEffect: 'external',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<LiveTicked> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    // The meeting row first, then the recorder's live lock (the order translate.ts takes its meeting row and its lock in), and both before the private result is read: a
    // redaction of the same meeting holds the row and drops the private results, so a tick that waits here reads them gone, never a result the redaction was about to drop (#4474, #4415).
    await lockLiveMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now, 'take its live notes');
    await lockLive(ctx.trx, ctx.orgId, userId);
    const latest = await latestWindow(ctx, input.meetingId);
    let copiedRunId: string | null = null;
    let lines = 0;

    // 1. A window that finished since the last tick: its text is the recorder's own result row, read in the recorder's own context.
    if (latest !== null && latest.state === 'ready') {
      const found = await ctx
        .query<{ status: string; feature: string; subjectType: string; subjectId: string; body: string | null; expiresAt: string }>('kernel.member_vy.result.get', { runId: latest.runId })
        .catch((error: unknown) => {
          if (error instanceof DomainError && error.code === 'RESULT_NOT_FOUND') return null;
          throw error;
        });
      const result = found && found.status === 'ok' ? found.value : null;
      const expiresMs = result !== null ? parseExpiresAtMs(result.expiresAt) : null;
      const usable =
        result !== null &&
        result.feature === LIVE_NOTES_FEATURE &&
        result.subjectType === 'meeting' &&
        result.subjectId === input.meetingId &&
        result.status === 'ready' &&
        result.body !== null &&
        expiresMs !== null &&
        Number.isFinite(expiresMs) &&
        expiresMs > now.getTime();
      if (usable && result) {
        // The body is the worker's, checked once there; it is read back strictly here and never trusted for its shape.
        let body;
        try {
          body = zLiveResult.parse(JSON.parse(result.body as string));
        } catch {
          throw new DomainError('LIVE_RESULT_INVALID', 422, 'The live notes result cannot be read');
        }
        // One copy of a window: a run whose lines are already here is not copied twice (two tabs ticking at once).
        const already = await ctx.trx
          .selectFrom('ludy_meetings.live_line')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .where('source_run_id', '=', latest.runId)
          .executeTakeFirst();
        if (!already) {
          const seenSeq = new Set<number>();
          const rows: Array<{
            org_id: string;
            meeting_id: string;
            seq: number;
            start_seconds: number;
            end_seconds: number;
            text: string;
            tainted: true;
            source_run_id: string;
          }> = [];
          for (const [seq, startSeconds, endSeconds, rawText] of body.lines) {
            if (seenSeq.has(seq)) continue;
            seenSeq.add(seq);
            rows.push({
              org_id: ctx.orgId,
              meeting_id: input.meetingId,
              seq,
              start_seconds: startSeconds,
              end_seconds: Math.max(startSeconds, endSeconds),
              text: sanitizeLiveLineText(rawText),
              // The model's words, kept tainted and tied to the run they came from (a sink, ADR-0049 decision 4).
              tainted: true,
              source_run_id: latest.runId,
            });
          }
          if (rows.length > 0) {
            const inserted = await ctx.trx
              .insertInto('ludy_meetings.live_line')
              .values(rows)
              .onConflict((oc) => oc.columns(['org_id', 'meeting_id', 'seq']).doNothing())
              .returning('text')
              .execute();
            for (const row of inserted) {
              if (row.text !== '') lines += 1;
            }
          }
          copiedRunId = latest.runId;
        }
      }
    }

    // 2. The next window, unless the recording has ended or the recorder's pieces are gone.
    let runId: string | null = null;
    let state: LiveTicked['state'] = 'off';
    const ended = await recordingEnded(ctx, input.meetingId);
    if (latest !== null && latest.state === 'running') {
      state = 'running';
    } else if (ended) {
      // The final recording is in: the batch transcript takes over and the preview is replaced by it (meetings.transcript.copy_result).
      state = 'stopped';
    } else if (latest !== null && latest.state === 'failed') {
      // A spent budget, a kill switch or a provider failure: the pane says so and no new window is started until the recorder starts again.
      state = 'stopped';
    } else if (latest !== null) {
      runId = await startWindow(ctx, input.meetingId, await lastLineSeq(ctx, input.meetingId));
      state = runId === null ? 'waiting' : 'running';
    }
    ctx.audit({ meetingId: input.meetingId, copiedRunId, lines, runId, state });
    return zLiveTicked.parse({ meetingId: input.meetingId, copiedRunId, lines, runId, state, errorCode: latest?.errorCode ?? null });
  },
});

// The running notes of this meeting, replaced by the fresh ones. Only the live draft Vy wrote is replaced: a summary the recorder typed or kept, and
// the batch summary's own draft, are left alone, and an item the recorder already accepted keeps its task.
async function replaceLiveNotes(
  ctx: CommandContext,
  meetingId: string,
  runId: string,
  notes: SanitizedNotes,
  userId: string,
  now: Date,
  startedAt: Date | null,
): Promise<number> {
  const meetingDay = vnDay(parseFiniteDate(startedAt) ?? now);
  const readers = await ctx.trx
    .selectFrom('ludy_meetings.meeting_reader')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .orderBy('user_id', 'asc')
    .limit(MEETING_READERS_MAX)
    .execute();
  const ids = [...new Set([userId, ...readers.map((r) => r.user_id)])];
  const { rows: profiles } = await sql<{ user_id: string; email: string; display_name: string | null }>`SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${ids}::uuid[])`.execute(
    ctx.trx,
  );
  const people = profiles.map((p) => ({
    userId: p.user_id,
    name: sanitizeInlineText(p.display_name ?? '') || sanitizeInlineText(p.email.split('@')[0] ?? ''),
  }));

  // The earlier live draft goes; the batch summary's draft (another feature) and anything the recorder typed stay.
  await ctx.trx
    .deleteFrom('ludy_meetings.meeting_result')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('feature', '=', LIVE_NOTES_FEATURE)
    .where('stage', '=', 'draft')
    .where('tainted', '=', true)
    .execute();
  await ctx.trx
    .deleteFrom('ludy_meetings.action_item')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'draft')
    .where('status', '=', 'suggested')
    .where('tainted', '=', true)
    .where('source_run_id', 'is not', null)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('ludy_kernel.ai_run as r')
          .select('r.id')
          .whereRef('r.id', '=', 'ludy_meetings.action_item.source_run_id')
          .where('r.org_id', '=', ctx.orgId)
          .where('r.feature', '=', LIVE_SUMMARY_FEATURE),
      ),
    )
    .execute();
  if (notes.summary === '' && notes.decisions.length === 0 && notes.items.length === 0) return 0;
  // A summary draft the recorder keeps is theirs: the live notes do not fight it, they only skip their own summary this time.
  // ON CONFLICT DO NOTHING preserves an existing or concurrent draft atomically without aborting ctx.trx (25P02).
  await ctx.trx
    .insertInto('ludy_meetings.meeting_result')
    .values({
      org_id: ctx.orgId,
      meeting_id: meetingId,
      summary: notes.summary === '' ? (notes.decisions[0] ?? notes.items[0]?.title ?? '-') : notes.summary,
      decisions: sql`${JSON.stringify(notes.decisions)}::jsonb`,
      feature: LIVE_NOTES_FEATURE,
      stage: 'draft',
      tainted: true,
      source_run_id: runId,
    })
    .onConflict((oc) => oc.columns(['org_id', 'meeting_id', 'stage']).doNothing())
    .execute();
  const kept = await ctx.trx
    .selectFrom('ludy_meetings.action_item')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .executeTakeFirstOrThrow();
  const itemBatch = notes.items.slice(0, Math.max(0, ITEMS_PER_MEETING_MAX - kept.n)).map((item) => ({
    org_id: ctx.orgId,
    meeting_id: meetingId,
    title: item.title,
    who_drafted: itemFlags(item.who).length > 0 ? '' : item.who,
    who_parsed: matchAttendee(item.who, people),
    when_drafted: itemFlags(item.when).length > 0 ? '' : item.when,
    when_parsed: parseWhen(item.when, meetingDay),
    transcript_seconds: item.seconds,
    stage: 'draft' as const,
    flags: sql<string>`${JSON.stringify(itemFlags(item.title))}::jsonb`,
    tainted: true,
    source_run_id: runId,
  }));
  if (itemBatch.length > 0) {
    await ctx.trx.insertInto('ludy_meetings.action_item').values(itemBatch).execute();
  }
  return itemBatch.length;
}

export const liveNotesCopy = defineCommand({
  name: 'meetings.live.notes_copy',
  input: zLiveNotesCopy,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<LiveNotesDone> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    // The same order as the tick: the meeting row, then the live lock, then the private result and the draft rows it replaces (#4474, #4415).
    const meeting = await lockLiveMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now, 'copy its running notes');
    await lockLive(ctx.trx, ctx.orgId, userId);
    // The recorder's own result, read in the recorder's own context (the row is sealed to its member). A run of another meeting or feature is not this one.
    const found = await ctx
      .query<{ status: string; feature: string; subjectType: string; subjectId: string; body: string | null; expiresAt: string }>('kernel.member_vy.result.get', { runId: input.runId })
      .catch((error: unknown) => {
        if (error instanceof DomainError && error.code === 'RESULT_NOT_FOUND') throw new DomainError('LIVE_NOTES_NOT_FOUND', 404, 'No live notes result for this meeting');
        throw error;
      });
    if (found.status !== 'ok') throw new DomainError('LIVE_NOTES_NOT_FOUND', 404, 'No live notes result for this meeting');
    const result = found.value;
    if (result.feature !== LIVE_SUMMARY_FEATURE || result.subjectType !== 'meeting' || result.subjectId !== input.meetingId) {
      throw new DomainError('LIVE_NOTES_NOT_FOUND', 404, 'No live notes result for this meeting');
    }
    const expiresMs = parseExpiresAtMs(result.expiresAt);
    if (expiresMs === null || !Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
      throw new DomainError('LIVE_NOTES_NOT_FOUND', 404, 'No live notes result for this meeting');
    }
    if (result.status !== 'ready' || result.body === null) throw new DomainError('LIVE_NOTES_NOT_READY', 409, 'The live notes are not finished');
    // The body is the model's, checked once by the agent package; it is read back strictly here and never trusted for its shape.
    let notes;
    try {
      notes = zSummaryResult.parse(JSON.parse(result.body));
    } catch {
      throw new DomainError('LIVE_RESULT_INVALID', 422, 'The live notes result cannot be read');
    }
    // One copy of a run: the rows carry the run they came from (source_run_id), whatever their stage and whether or not the recorder has read them since, so a second click is not a second copy. A copy the
    // recorder read and published is still the copy of this run: the taint is read here and not filtered on, so it is found, and an erase of its words is not undone by copying the run again from its stored body (#5932).
    const alreadyResult = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['id', 'tainted'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('source_run_id', '=', input.runId)
      .executeTakeFirst();
    // Notes that held only items left no result row: their items carry the run too.
    const alreadyItem = alreadyResult
      ? undefined
      : await ctx.trx.selectFrom('ludy_meetings.action_item').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('source_run_id', '=', input.runId).executeTakeFirst();
    if (alreadyResult || alreadyItem) throw new DomainError('LIVE_NOTES_ALREADY_COPIED', 409, 'These live notes were already copied into the draft');
    // After the copy check above (a second click or another tab is told it was copied, though the notes it keyed are now the previous notes and the key would differ too), the notes are copied only while the text
    // they were made from is the text there is now (#5932): the route stored a key of the previous notes and the lines it read, and the key is computed again here under the meeting and live locks, so a line or a
    // note an erase has changed since is never copied back into the draft. A private result lives 30 days, so one with no key (stored before the key existed) is stale too, as the summary's copy reads it (#5922).
    if (notes.sourceKey === undefined || notes.sourceThrough === undefined || (await currentLiveSourceKey(ctx, input.meetingId, notes.sourceThrough)) !== notes.sourceKey) {
      throw new DomainError('LIVE_NOTES_STALE', 409, 'The live lines changed since Vy wrote these notes; ask Vy again');
    }
    const cleaned = sanitizeSummaryResult(notes);
    const itemCount = await replaceLiveNotes(ctx, input.meetingId, input.runId, cleaned, userId, now, meeting.started_at);
    ctx.audit({ meetingId: input.meetingId, runId: input.runId, decisionCount: cleaned.decisions.length, itemCount, dropped: notes.dropped });
    return zLiveNotesDone.parse({ meetingId: input.meetingId, state: 'ready', runId: input.runId, errorCode: null, decisions: cleaned.decisions.length, items: itemCount });
  },
});


export const liveNotesCommands = [liveTick, liveNotesCopy];
