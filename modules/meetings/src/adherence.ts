// SPDX-License-Identifier: AGPL-3.0-only
// Agenda adherence, the module's side (#3959): "did the meeting cover what it was meant to". It is the recorder's own click and no private Vy result row is read: the facts are read by code in the recorder's own
// transaction, and the start of the run is the recorder's own click. Nothing is stored.
//
// meetings.adherence.agenda  for a meeting: the open items of the series as of the previous meeting (the same pick as the brief and the series' open items, #3542), and whether the recorder's transcript is there
//                            and short enough for the check. It works with AI off, so the recorder sees the agenda list either way. Only the recorder gets anything; any other member gets an empty answer.
// meetings.adherence.facts   for one check: the agenda lines (up to 8 the recorder typed, then the open items, 12 at most) and the numbered transcript lines the recorder reads, each cleaned and cut. Recorder only.
//                            `eligible` is false when there is nothing to ask: no agenda line, no transcript, or a transcript longer than the model is given (never cut).
// meetings.adherence.status  whether Vy may be asked now (the same switches as asking across meetings), for the recorder of the meeting.
// meetings.adherence.start   starts the recorder's own Vy run for one check (the kernel's run.start checks vy.use, the kill switches and the budget).
// The model call, the checks on its answer and the counts-only result row are in apps/kernel (member-vy-ports.ts) and packages/agent (member-vy/meetings-adherence.ts).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  ADHERENCE_AGENDA_MAX,
  ADHERENCE_LINE_CHARS,
  ADHERENCE_TRANSCRIPT_BYTES_MAX,
  ADHERENCE_TRANSCRIPT_LINES_MAX,
  ADHERENCE_TRANSCRIPT_LINE_CHARS,
  zAdherenceAgenda,
  zAdherenceAsk,
  zAdherenceFacts,
  zAdherenceRef,
  zAdherenceStatus,
  zAskStarted,
  type AdherenceAgenda,
  type AdherenceAgendaLine,
  type AdherenceFacts,
  type AdherenceStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { dayText, vnDay } from './retention.ts';
import { openItemsOf, previousMeetingOf } from './series.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

export const ADHERENCE_FEATURE = 'meetings.adherence';
type Trx = QueryContext['trx'];

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const TRIM_WHITESPACE_CHARS = ' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

// One line of text as the model and the page read it: lone surrogates gone, control, format and line-break characters collapsed with white space to one space, truncated by UTF-16 code units without splitting a surrogate pair.
export function oneLine(value: string, max: number): string {
  const limit = max > 0 ? Math.floor(max) : 0;
  if (limit === 0) return '';
  const cleaned = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .trim();
  if (cleaned.length <= limit) return cleaned;
  let end = limit;
  const lastCode = cleaned.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return cleaned.slice(0, end).trimEnd();
}

// Case-, diacritic-, and Vietnamese đ/Đ-insensitive deduplication key for agenda lines.
export function foldVietnameseKey(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();
}

// Combines typed lines (first) and series open items, sanitizing each line, dropping duplicates under foldVietnameseKey, and capping at maxItems while counting distinct omitted lines (#7452).
export function collectAgendaItems(
  typedRaw: readonly string[],
  openItemsRaw: readonly string[],
  maxItems: number = ADHERENCE_AGENDA_MAX,
): { agenda: AdherenceAgendaLine[]; omitted: number } {
  const limit = maxItems > 0 ? Math.floor(maxItems) : 0;
  const seen = new Set<string>();
  const agenda: AdherenceAgendaLine[] = [];
  let omitted = 0;
  const candidates: ReadonlyArray<readonly [string, 'typed' | 'open_item']> = [
    ...typedRaw.map((raw) => [oneLine(raw, ADHERENCE_LINE_CHARS), 'typed'] as const),
    ...openItemsRaw.map((raw) => [oneLine(raw, ADHERENCE_LINE_CHARS), 'open_item'] as const),
  ];
  for (const [text, source] of candidates) {
    if (text === '') continue;
    const key = foldVietnameseKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    if (agenda.length >= limit) {
      omitted += 1;
      continue;
    }
    agenda.push({ n: agenda.length + 1, text, source });
  }
  return { agenda, omitted };
}

// The open items of the series as of the previous meeting, as agenda lines: the title only (an item's person, date and task status are not agenda).
async function openItemLines(trx: Trx, orgId: string, meetingId: string): Promise<{ previous: { id: string; title: string; at: Date } | null; lines: string[] }> {
  const meeting = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['series_id', sql<Date>`coalesce(started_at, created_at)`.as('at')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirstOrThrow();
  if (meeting.series_id === null) return { previous: null, lines: [] };
  const previous = await previousMeetingOf(trx, orgId, meeting.series_id, meeting.at, meetingId);
  if (!previous) return { previous: null, lines: [] };
  const items = await openItemsOf(trx, orgId, previous.id);
  return { previous, lines: items.map((item) => oneLine(item.title, ADHERENCE_LINE_CHARS)).filter((line) => line !== '') };
}

// The lines the recorder reads as the transcript: while a non-empty draft exists it is the draft, else the published lines (the two never both, so a line is not counted twice).
// The stage is chosen in the database before the limit, so the lines read are the whole of one stage (or one more than the limit, which says it is too long) and never a mix cut by the limit.
async function transcriptOf(trx: Trx, orgId: string, meetingId: string, limit: number): Promise<{ startSeconds: number; text: string }[]> {
  const { rows } = await sql<{ start_seconds: string; text: string }>`
    WITH s AS (
      SELECT id, start_seconds, text, stage
      FROM ludy_meetings.transcript_segment
      WHERE org_id = ${orgId}::uuid
        AND meeting_id = ${meetingId}::uuid
        AND stage IN ('draft', 'published')
        AND pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''
    )
    SELECT start_seconds::text AS start_seconds, text FROM s
    WHERE stage = CASE WHEN EXISTS (SELECT 1 FROM s WHERE stage = 'draft') THEN 'draft' ELSE 'published' END
    ORDER BY start_seconds, id
    LIMIT ${limit}`.execute(trx);
  return rows.map((r) => ({ startSeconds: Number(r.start_seconds), text: r.text }));
}

export const adherenceAgenda = defineQuery({
  name: 'meetings.adherence.agenda',
  input: zAdherenceRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<AdherenceAgenda> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const empty = (): AdherenceAgenda => zAdherenceAgenda.parse({ meetingId: input.meetingId, previous: null, items: [], transcriptLines: 0, transcriptFits: false });
    if (meeting.recorder_user_id !== userId) return empty();
    const { previous, lines } = await openItemLines(ctx.trx, ctx.orgId, input.meetingId);
    const { agenda, omitted } = collectAgendaItems([], lines);
    // Counted in the database over the non-empty lines the recorder reads (the draft, else the published ones), so a very long transcript is never loaded to be counted.
    const counted = await sql<{ n: string; bytes: string }>`
      WITH s AS (
        SELECT text, stage
        FROM ludy_meetings.transcript_segment
        WHERE org_id = ${ctx.orgId}::uuid
          AND meeting_id = ${input.meetingId}::uuid
          AND stage IN ('draft', 'published')
          AND pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''
      ), pick AS (
        SELECT text FROM s
        WHERE stage = CASE WHEN EXISTS (SELECT 1 FROM s WHERE stage = 'draft') THEN 'draft' ELSE 'published' END
      )
      SELECT
        count(*)::text AS n,
        coalesce(sum(pg_catalog.octet_length(pg_catalog.left(text, ${ADHERENCE_TRANSCRIPT_LINE_CHARS}))), 0)::text AS bytes
      FROM pick`.execute(ctx.trx);
    const n = Number(counted.rows[0]?.n ?? 0);
    const bytes = Number(counted.rows[0]?.bytes ?? 0);
    return zAdherenceAgenda.parse({
      meetingId: input.meetingId,
      previous: previous ? { meetingId: previous.id, title: previous.title, startedAt: previous.at.toISOString() } : null,
      items: agenda.map((item) => ({ text: item.text })),
      // The open items the twelve listed leave out, said and not silent (#7452).
      ...(omitted > 0 ? { omitted } : {}),
      transcriptLines: n,
      // An estimate for the button (the text, the framing of each line and room for the agenda); the exact count is made when the check is asked, and a transcript that passes here but not there is told so and no run starts.
      transcriptFits: n > 0 && n <= ADHERENCE_TRANSCRIPT_LINES_MAX && bytes + 48 * n + 3_000 <= ADHERENCE_TRANSCRIPT_BYTES_MAX,
    });
  },
});

export const adherenceFacts = defineQuery({
  name: 'meetings.adherence.facts',
  input: zAdherenceAsk,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<AdherenceFacts> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to check its agenda');
    const none = (reason: 'no_agenda' | 'no_transcript' | 'too_long'): AdherenceFacts => zAdherenceFacts.parse({ eligible: false, reason, agenda: [], transcript: [] });
    // The typed lines first (what the recorder meant), then the open items of the series; a line that repeats an earlier one (case, diacritics and Vietnamese đ/Đ folded away) is dropped.
    const { lines: items } = await openItemLines(ctx.trx, ctx.orgId, input.meetingId);
    const { agenda, omitted } = collectAgendaItems(input.typed, items);
    if (agenda.length === 0) return none('no_agenda');
    const rows = await transcriptOf(ctx.trx, ctx.orgId, input.meetingId, ADHERENCE_TRANSCRIPT_LINES_MAX + 1);
    if (rows.length === 0) return none('no_transcript');
    if (rows.length > ADHERENCE_TRANSCRIPT_LINES_MAX) return none('too_long');
    const cleaned = rows
      .map((r) => ({ startSeconds: r.startSeconds, text: oneLine(r.text, ADHERENCE_TRANSCRIPT_LINE_CHARS) }))
      .filter((r) => r.text !== '');
    if (cleaned.length === 0) return none('no_transcript');
    const transcript = cleaned.map((r, index) => ({ n: index + 1, startSeconds: r.startSeconds, text: r.text }));
    // The size of what the model is given, counted the way the agent counts it (the clock of a line is at most 7 characters), so a check that passes here is never refused after its run has started.
    const sent = JSON.stringify({ agenda: agenda.map((a) => ({ n: a.n, text: a.text })), transcript: transcript.map((l) => ({ n: l.n, t: '0:00:00', text: l.text })) });
    if (Buffer.byteLength(sent, 'utf8') > ADHERENCE_TRANSCRIPT_BYTES_MAX) return none('too_long');
    return zAdherenceFacts.parse({ eligible: true, reason: null, agenda, ...(omitted > 0 ? { omitted } : {}), transcript });
  },
});

// Whether Vy may be asked now: the deployment's switch, the recorder's right to work with Vy, a kill switch of the org, the meetings module or the operator, and this month's budget. The kernel's run.start decides
// again at the click, so this is the answer for the button, not the gate. The expected cost is added by the route, which knows the prices.
export const adherenceStatus = defineQuery({
  name: 'meetings.adherence.status',
  input: zAdherenceRef,
  access: ROLES,
  handler: async (ctx, input): Promise<AdherenceStatus> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const reason = meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zAdherenceStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason, estimate: null });
  },
});

// Starts the recorder's own Vy run for one check: the recorder of the meeting only, with the deployment's switch on and a non-empty transcript to read, not while this meeting is being transcribed.
// The kernel's run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and the budget, makes the member's Vy and this run, and binds the run to a fresh subject
// ('meetings.adherence' and an id no screen sees). Nothing is read or sent here, and the run's result row will hold counts only (the route stores them), never an agenda line or a transcript line.
export const adherenceStart = defineCommand({
  name: 'meetings.adherence.start',
  input: zAdherenceRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('ADHERENCE_OFF', 422, 'Vy checking an agenda is not turned on here');
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to check its agenda');
    // The meeting's media lock and a FOR SHARE hold on the meeting, as the summary's, the chapters', the commitments' and the open points' start take them (#3187).
    await lockMeetingMedia(ctx, input.meetingId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forShare()
      .executeTakeFirst();
    if (!locked || (locked.text_day !== null && dayText(locked.text_day) <= vnDay(ctx.now))) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    const any = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', 'in', ['draft', 'published'])
      .where(sql<boolean>`pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''`)
      .limit(1)
      .executeTakeFirst();
    if (!any) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: ADHERENCE_FEATURE, subjectType: ADHERENCE_FEATURE, subjectId: randomUUID() });
    // The answer rests on the transcript of the recording: it is in use from here on (#3187), under the media lock a replacement takes.
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const adherenceCommands = [adherenceStart];
export const adherenceQueries = [adherenceAgenda, adherenceFacts, adherenceStatus];
