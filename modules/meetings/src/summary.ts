// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy summarizing a meeting, the module's side (#2580, M6 part B, ADR-0047 point 8, ADR-0049 decision 8). The model's answer lands in the
// recorder's own Vy result (the row is sealed to them). This command is the recorder's own click that copies it into their DRAFT: the summary and the
// decisions, and one action item per suggestion, all marked as the model's text (tainted) until the recorder edits it. Code, not the model, then decides
// what each item says about who and when: the "who" is matched to an attendee only when exactly one attendee answers to that name, the "when" is parsed
// against the meeting's own date, and a link, email address or phone number in a title is flagged. Nothing is shared by this; the recorder's publish does that.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { CHAPTERS_MAX, RESULT_SUMMARY_MAX, chapterTitleProblem, zChaptersCopied, zChaptersCopy, zChaptersResult, zSummaryCopy, zSummaryCopied, zSummaryResult, zSummaryRef, zNotesPreview, zNotesPreviewInput, zSpeakerSuggestions, zSpeakerSuggestionsInput, zNotesMinutesApplied, zNotesMinutesApply, zNotesMinutesResult, zTranscriptResult, zTranscriptSegmentInput, procedureBody, procedureClean, procedureProblem, zProcedureResult, zProcedureSave, zProcedureSaved, ITEMS_PER_MEETING_MAX, parseStoredSections, sectionsToText, templateSections, type Enhanced, type MeetingSummaryTemplate, type NotesMinutesApplied, type NotesMinutesResult, type NotesPreview, type ProcedureResult, type ProcedureSaved, type SpeakerSuggestions, type SummaryResult, type TemplateSection, type TranscriptSegmentInput } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { itemFlags } from './results.ts';
import { NOTES_MINUTES_FEATURE, loadNotesMinutesState, notesFingerprint } from './notes-minutes.ts';
import { PROCEDURE_FEATURE, loadProcedureLines, procedureTranscriptHash } from './procedure.ts';
import { plainName } from './plain-name.ts';
import { SPEAKER_ATTENDEE_READERS_MAX, SPEAKER_MEMBER_PROFILES_BATCH, attendeeNames, draftLabels } from './speaker.ts';
import { dayText, vnDay } from './retention.ts';
import { parseWhen } from './when.ts';
import { CHAPTERS_FEATURE } from './chapters-run.ts';
import { SUMMARY_FEATURE as FEATURE, isSummaryEnabled } from './summary-run.ts';
import { TRANSCRIBE_FEATURE } from './transcribe-run.ts';
import { ROLES, clockNow, currentSourceKey, isValidAnchorSecond, openMeeting, transcriptSourceKey, userOf } from './transcript.ts';

export { clockNow, plainName, parseWhen };

/** Maximum meeting_reader rows loaded when resolving attendees in summaryCopyResult. */
export const SUMMARY_READERS_MAX = SPEAKER_ATTENDEE_READERS_MAX;
/** Maximum user UUIDs queried per ludy_kernel.member_profiles batch in summaryCopyResult. */
export const SUMMARY_PROFILES_BATCH = SPEAKER_MEMBER_PROFILES_BATCH;

/** Counts Unicode code points (matching PostgreSQL pg_catalog.char_length). */
export function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    count += 1;
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
  }
  return count;
}

/** Filters and deduplicates chapter start seconds to non-negative PostgreSQL int4 safe integers ([0, 2_147_483_647]). */
export function validChapterSeconds(seconds: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const s of seconds) {
    if (!isValidAnchorSecond(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * The one attendee a said name belongs to, or null: the whole name or one word of it (a Vietnamese is often called by the last word) of exactly one
 * attendee. Two attendees who answer to it, or none, leave the item for a person to name. Duplicate entries for the same userId are collapsed first.
 */
export function matchAttendee(who: string, people: ReadonlyArray<{ userId: string; name: string }>): string | null {
  const said = plainName(who);
  if (said === '') return null;
  const seenUserIds = new Set<string>();
  const uniquePeople: Array<{ userId: string; name: string }> = [];
  for (const p of people) {
    const key = p.userId.trim().toLowerCase();
    if (key === '' || seenUserIds.has(key)) continue;
    seenUserIds.add(key);
    uniquePeople.push(p);
  }
  const hits = uniquePeople.filter((p) => {
    const name = plainName(p.name);
    return name === said || name.split(' ').includes(said);
  });
  return hits.length === 1 ? (hits[0] as { userId: string }).userId : null;
}

// Acquires FOR NO KEY UPDATE on the meeting row and re-verifies active text retention against vnDay(now)
// and recorder ownership under the lock (#11083). When meeting_update RLS returns 0 rows, re-reads unlocked
// to distinguish a non-recorder or concurrent recorder transfer on a readable unexpired meeting from deletion/expiry (404).
async function lockRecorderMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
  forbiddenMessage: string,
) {
  const row = await trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'recorder_user_id',
      'started_at',
      'summary_template',
      'minutes_template_sections',
      'minutes_template_hash',
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!row) {
    const readable = await openMeeting(trx, orgId, meetingId, now);
    if (readable.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, forbiddenMessage);
    }
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  if (row.text_day !== null && dayText(row.text_day) <= vnDay(now)) {
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  if (row.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
    throw new DomainError('FORBIDDEN', 403, forbiddenMessage);
  }
  return row;
}

// The recorder's own finished summary run of this meeting, read in the recorder's own context (the row is sealed to its member) and read back strictly: the body is the model's, checked once
// by the agent package, and is never trusted for its shape. A run of another meeting or feature, one past its expiry, one not finished or one with an unreadable body is refused with the
// same fixed codes whoever asks (the copy and the preview of an expansion share it).
async function readRunBody(ctx: CommandContext | QueryContext, meetingId: string, runId: string, now: Date, feature: string): Promise<string> {
  const found = await ctx
    .query<{ status: string; feature: string; subjectType: string; subjectId: string; body: string | null; expiresAt: string }>('kernel.member_vy.result.get', { runId })
    .catch((error: unknown) => {
      // The kernel's own refusal for a run that is not the caller's or does not exist.
      if (error instanceof DomainError && error.code === 'RESULT_NOT_FOUND') throw new DomainError('SUMMARY_RESULT_NOT_FOUND', 404, 'No summary result for this meeting');
      throw error;
    });
  if (found.status !== 'ok') throw new DomainError('SUMMARY_RESULT_NOT_FOUND', 404, 'No summary result for this meeting');
  const result = found.value;
  if (
    result.feature !== feature ||
    result.subjectType !== 'meeting' ||
    typeof result.subjectId !== 'string' ||
    result.subjectId.toLowerCase() !== meetingId.toLowerCase()
  ) {
    throw new DomainError('SUMMARY_RESULT_NOT_FOUND', 404, 'No summary result for this meeting');
  }
  // An answer past its expiry (or with an unparseable/non-finite expiresAt) fails closed as gone, as the kernel's own read treats it: it is not copied into a draft.
  const expiresMs = typeof result.expiresAt === 'string' ? Date.parse(result.expiresAt) : Number.NaN;
  const nowMs = now.getTime();
  if (!Number.isFinite(expiresMs) || !Number.isFinite(nowMs) || expiresMs <= nowMs) {
    throw new DomainError('SUMMARY_RESULT_NOT_FOUND', 404, 'No summary result for this meeting');
  }
  if (result.status !== 'ready' || result.body === null) throw new DomainError('SUMMARY_RESULT_NOT_READY', 409, 'The summary is not finished');
  return result.body;
}
async function readRunResult(ctx: CommandContext | QueryContext, meetingId: string, runId: string, now: Date): Promise<SummaryResult> {
  const raw = await readRunBody(ctx, meetingId, runId, now, FEATURE);
  try {
    return zSummaryResult.parse(JSON.parse(raw));
  } catch {
    throw new DomainError('SUMMARY_RESULT_INVALID', 422, 'The summary result cannot be read');
  }
}

const PRIVATE_TRANSCRIPT_BODY_MAX = 100_000;

function decodePrivateTranscript(body: string): TranscriptSegmentInput[] | null {
  if (typeof body !== 'string' || body.length > PRIVATE_TRANSCRIPT_BODY_MAX) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  const parsed = zTranscriptResult.safeParse(raw);
  if (!parsed.success) return null;
  const out: TranscriptSegmentInput[] = [];
  for (const [startSeconds, endSeconds, speaker, text] of parsed.data.s) {
    const speakerLabel = parsed.data.p[speaker];
    if (speakerLabel === undefined) return null;
    const segment = zTranscriptSegmentInput.safeParse({ startSeconds, endSeconds, speakerLabel, text });
    if (!segment.success) return null;
    out.push(segment.data);
  }
  return out;
}

// A finished run is copied only while the text it was made from is the text the recorder reads now (#5922): the route stores a key of that text with the result and the key is computed again here, so words an
// erase, a redaction or a correction has changed since are never copied back into a draft, and a re-transcription is not summarized by the old run. A private result lives 30 days, so a result with no key
// (stored before the key existed) is stale too: the recorder asks Vy again. The caller holds the meeting row, so no erase lands between this read and the write that follows.
// For a post-call auto-summary (#13450) copied before the recorder copies the transcript into draft segments, accept the sourceKey if and only if no transcript_segment rows exist yet AND it matches the
// recorder's own latest ready non-expired private transcription result for this meeting (any redaction drop or transcript write returns immediately to strict transcript_segment comparison).
async function sourceIsStale(ctx: CommandContext | QueryContext, meetingId: string, sourceKey: string | undefined, withNotes: boolean, now: Date): Promise<boolean> {
  if (sourceKey === undefined) return true;
  if ((await currentSourceKey(ctx.trx, ctx.orgId, meetingId, withNotes)) === sourceKey) return false;
  if (withNotes) return true;
  const anySegment = await ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .limit(1)
    .executeTakeFirst();
  if (anySegment !== undefined) return true;
  const latest = await ctx.query<{ runId: string; state: 'running' | 'ready' | 'failed'; expiresAt?: unknown } | null>('kernel.member_vy.run.latest', {
    feature: TRANSCRIBE_FEATURE,
    subjectType: 'meeting',
    subjectId: meetingId,
  });
  if (latest.status !== 'ok' || latest.value === null || latest.value.state !== 'ready') return true;
  try {
    const raw = await readRunBody(ctx, meetingId, latest.value.runId, now, TRANSCRIBE_FEATURE);
    const segments = decodePrivateTranscript(raw);
    if (segments === null) return true;
    return transcriptSourceKey(segments, null) !== sourceKey;
  } catch {
    return true;
  }
}
const sourceChanged = (): DomainError => new DomainError('SUMMARY_SOURCE_CHANGED', 409, 'The transcript or notes changed since Vy wrote this; ask Vy again');

// The text an expansion of the recorder's notes becomes in the draft: the lines of each section, own and added, one to a line, under the template's headings (the general summary has one block).
// Built by code from the checked lines, so the recorder's own lines are in it exactly as they wrote them.
export function enhancedText(template: MeetingSummaryTemplate, enhanced: Enhanced, copy: readonly TemplateSection[] | null = null): string {
  const defs = templateSections(template, copy);
  if (defs.length === 0) return enhanced.sections.flatMap((s) => s.lines.map((l) => l.text)).join('\n');
  const entries = enhanced.sections.flatMap((s) => (s.key !== null && defs.some((d) => d.key === s.key) ? [{ key: s.key, text: s.lines.map((l) => l.text).join('\n') }] : []));
  return sectionsToText(template, entries, copy);
}

export const summaryCopyResult = defineCommand({
  name: 'meetings.summary.copy_result',
  input: zSummaryCopy,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Summaries by Vy are not turned on here; type the summary by hand');
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can copy its summary');
    // Lock the meeting row first (the order redact and personal_erase take), before reading the private result, so a concurrent
    // redaction drops the private result before it can be read and a template change serializes (#4415, #3578).
    const row = await lockRecorderMeeting(
      ctx.trx,
      ctx.orgId,
      input.meetingId,
      userId,
      now,
      'Only the meeting recorder can copy its summary',
    );
    const body = await readRunResult(ctx, input.meetingId, input.runId, now);
    if (await sourceIsStale(ctx, input.meetingId, body.sourceKey, body.enhanced !== undefined, now)) throw sourceChanged();
    // The meeting's day and who may be named: the recorder and the attendees, by the names the org knows them by (member_profiles answers for members only).
    const startedAt = row.started_at instanceof Date && Number.isFinite(row.started_at.getTime()) ? row.started_at : now;
    const meetingDay = vnDay(startedAt);
    // A4 (#3162): a run was asked for one template; if the recorder picked another since, its sections would not fit the headings they now type under, so it is not copied.
    // #3578: on a custom template the run is tied to the copy of the sections it was asked to fill (its hash), so another org template, or the same one edited and picked again, is refused too.
    if (body.template !== row.summary_template || (row.summary_template === 'custom' && (body.templateHash ?? null) !== row.minutes_template_hash)) {
      throw new DomainError('SUMMARY_TEMPLATE_CHANGED', 409, 'The minutes template changed since Vy wrote this; ask Vy again');
    }
    const copy = row.minutes_template_sections === null ? null : parseStoredSections(row.minutes_template_sections);
    // On a template the sections become the one summary text, by code (the headings are code's, the text is the model's, already checked); on the general template the summary is as it was.
    const defs = templateSections(body.template, copy);
    // An expansion of the recorder's notes (A5, #3163) becomes the same one text, the recorder's own lines verbatim among Vy's, and brings no items or decisions of its own.
    const summaryText = body.enhanced
      ? enhancedText(body.template, body.enhanced, copy)
      : defs.length === 0
        ? body.summary
        : sectionsToText(body.template, body.sections.filter((x) => defs.some((d) => d.key === x.key)), copy);
    if ((body.enhanced && summaryText === '') || codePointLength(summaryText) > RESULT_SUMMARY_MAX) {
      throw new DomainError('SUMMARY_RESULT_INVALID', 422, 'The summary result cannot be read');
    }

    // One copy of a run: a run already copied (its rows carry its id, read or not) is not copied again, which would duplicate its items.
    const already = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('source_run_id', '=', input.runId)
      .unionAll(ctx.trx.selectFrom('ludy_meetings.meeting_result').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('source_run_id', '=', input.runId))
      .executeTakeFirst();
    if (already) throw new DomainError('SUMMARY_ALREADY_COPIED', 409, 'This summary was already copied into the draft');
    // Check for any recorder-owned (non-tainted) summary draft before deleting earlier model-written drafts.
    const hasSummaryPayload = summaryText !== '' || body.decisions.length > 0;
    if (hasSummaryPayload) {
      const mine = await ctx.trx
        .selectFrom('ludy_meetings.meeting_result')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'draft')
        .where('tainted', '=', false)
        .limit(1)
        .executeTakeFirst();
      if (mine) throw new DomainError('DRAFT_SUMMARY_EXISTS', 409, 'You already have a summary draft; share it or save over it before copying Vy\'s');
    }
    // The earlier model-written drafts go (the recorder asked for a new run); what the recorder typed, or read and kept, stays, and a summary of theirs that is
    // still there is not replaced: they share it or save over it first.
    await ctx.trx.deleteFrom('ludy_meetings.meeting_result').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').where('tainted', '=', true).execute();
    // The items a summary run suggested are replaced by a new summary run; an expansion of the notes has none and leaves them.
    if (!body.enhanced) {
      await ctx.trx
        .deleteFrom('ludy_meetings.action_item')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'draft')
        .where('status', '=', 'suggested')
        .where('tainted', '=', true)
        // An item drafted from a cue spoken to Vy (#4807) is not a summary run's suggestion and stays.
        .where(sql<boolean>`NOT (flags @> '["asked_aloud"]'::jsonb)`)
        .execute();
    }
    if (hasSummaryPayload) {
      // A second click at the same moment waits on the first's row and then meets the one draft a meeting may hold: the same answer as a draft that is there.
      await ctx.trx
        .insertInto('ludy_meetings.meeting_result')
        .values({
          org_id: ctx.orgId,
          meeting_id: input.meetingId,
          // On a template the decisions have their own place on the page, so a run with no section stores a bare dash, never a copy of a decision.
          summary: summaryText === '' ? (defs.length > 0 ? '-' : body.decisions[0] ?? '-') : summaryText,
          decisions: sql`${JSON.stringify(body.decisions)}::jsonb`,
          feature: FEATURE,
          stage: 'draft',
          tainted: true,
          source_run_id: input.runId,
        })
        .execute()
        .catch((error: unknown) => {
          if ((error as { code?: string }).code === '23505') throw new DomainError('DRAFT_SUMMARY_EXISTS', 409, 'You already have a summary draft; share it or save over it before copying Vy\'s');
          throw error;
        });
    }
    const keptCount =
      body.items.length > 0
        ? (
            await ctx.trx
              .selectFrom('ludy_meetings.action_item')
              .select(sql<number>`count(*)::int`.as('n'))
              .where('org_id', '=', ctx.orgId)
              .where('meeting_id', '=', input.meetingId)
              .executeTakeFirstOrThrow()
          ).n
        : 0;
    const room = Math.max(0, ITEMS_PER_MEETING_MAX - keptCount);
    const items = body.items.slice(0, room);
    if (items.length > 0) {
      const readers = await ctx.trx
        .selectFrom('ludy_meetings.meeting_reader')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .orderBy('created_at')
        .orderBy('id')
        .limit(SUMMARY_READERS_MAX)
        .execute();
      const seenIds = new Set<string>();
      const ids: string[] = [];
      const pushId = (raw: string | null | undefined) => {
        if (typeof raw !== 'string') return;
        const trimmed = raw.trim();
        const key = trimmed.toLowerCase();
        if (key === '' || seenIds.has(key)) return;
        seenIds.add(key);
        ids.push(trimmed);
      };
      pushId(userId);
      for (const r of readers) pushId(r.user_id);
      const peopleById = new Map<string, { userId: string; name: string }>();
      for (let i = 0; i < ids.length; i += SUMMARY_PROFILES_BATCH) {
        const chunk = ids.slice(i, i + SUMMARY_PROFILES_BATCH);
        const { rows: profiles } = await sql<{ user_id: string; email: string; display_name: string | null }>`SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${chunk}::uuid[])`.execute(ctx.trx);
        for (const p of profiles) {
          const key = p.user_id.trim().toLowerCase();
          if (key === '' || peopleById.has(key)) continue;
          peopleById.set(key, { userId: p.user_id, name: p.display_name ?? p.email.split('@')[0] ?? '' });
        }
      }
      const people = [...peopleById.values()];
      await ctx.trx
        .insertInto('ludy_meetings.action_item')
        .values(
          items.map((item) => ({
            org_id: ctx.orgId,
            meeting_id: input.meetingId,
            title: item.title,
            who_drafted: itemFlags(item.who).length > 0 ? '' : item.who,
            who_parsed: matchAttendee(item.who, people),
            when_drafted: itemFlags(item.when).length > 0 ? '' : item.when,
            when_parsed: parseWhen(item.when, meetingDay),
            transcript_seconds: item.seconds,
            stage: 'draft' as const,
            flags: sql`${JSON.stringify(itemFlags(item.title))}::jsonb`,
            tainted: true,
            source_run_id: input.runId,
          })),
        )
        .execute();
    }
    ctx.audit({ meetingId: input.meetingId, runId: input.runId, decisionCount: body.decisions.length, itemCount: items.length, dropped: body.dropped });
    return zSummaryCopied.parse({ meetingId: input.meetingId, decisions: body.decisions.length, items: items.length, dropped: body.dropped + (body.items.length - items.length) });
  },
});

// What the recorder reads of a finished expansion of their notes before they copy it into their draft: their own lines and Vy's told apart, with the transcript second under each line Vy
// added. The recorder's own run result only (the same checks as the copy: another meeting's, another feature's, an expired or unfinished one is refused), and an audited sensitive read.
export const notesPreview = defineQuery({
  name: 'meetings.notes.preview',
  input: zNotesPreviewInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<NotesPreview> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can read this');
    const body = await readRunResult(ctx, input.meetingId, input.runId, now);
    if (!body.enhanced) throw new DomainError('SUMMARY_RESULT_NOT_FOUND', 404, 'No expansion of the notes for this meeting');
    if (await sourceIsStale(ctx, input.meetingId, body.sourceKey, true, now)) throw sourceChanged();
    return zNotesPreview.parse({ meetingId: input.meetingId, runId: input.runId, template: body.template, enhanced: body.enhanced, dropped: body.dropped });
  },
});

// The names the recorder's Vy may suggest for a speaker (#3502): what the summary run is told, so it can say which attendee a speaker label is. The recorder's own read, audited; names only.
export const summaryAttendees = defineQuery({
  name: 'meetings.summary.attendees',
  input: zSummaryRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<{ meetingId: string; names: string[] }> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can read this');
    return { meetingId: input.meetingId, names: (await attendeeNames(ctx, input.meetingId, userId)).map((p) => p.name) };
  },
});

// What a finished summary run suggested for the speakers and still applies (#3502): the recorder's own run result only (the same checks as the copy), kept to the suggestions whose label is
// still on a draft line, whose name is still one of the meeting's people and is not already another speaker's label. An audited sensitive read; nothing is changed.
export const speakerSuggestions = defineQuery({
  name: 'meetings.speaker.suggestions',
  input: zSpeakerSuggestionsInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<SpeakerSuggestions> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can read this');
    const body = await readRunResult(ctx, input.meetingId, input.runId, now);
    if (body.speakers.length === 0) return zSpeakerSuggestions.parse({ meetingId: input.meetingId, runId: input.runId, suggestions: [] });
    const labels = await draftLabels(ctx, input.meetingId);
    const people = new Set((await attendeeNames(ctx, input.meetingId, userId)).map((p) => p.name));
    return zSpeakerSuggestions.parse({ meetingId: input.meetingId, runId: input.runId, suggestions: body.speakers.filter((s) => labels.has(s.label) && people.has(s.name) && ![...labels].some((l) => l !== s.label && plainName(l) === plainName(s.name))) });
  },
});

// The recorder's own click that copies a finished chapters run (#3844) into their DRAFT chapters: each chapter is the model's text (tainted, with the run it came from) until the recorder reads it
// (meetings.draft.review) and only then can it be published. Code, not the model, decides what is kept: the run's result is read back strictly, every start second must still be the start of a real
// line of the transcript as it is now (a line replaced since drops its chapter) and every title passes the same checks as one the recorder types. One copy of a run; the earlier model-written draft
// goes, a draft the recorder typed or read stays and blocks the copy (they save over it or clear it first).
export const chaptersCopyResult = defineCommand({
  name: 'meetings.chapters.copy_result',
  input: zChaptersCopy,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the chapters by hand');
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can copy its chapters');
    // The meeting row is held first (before reading the private result), so a copy, a save, a publish, a redaction and an erase of the same meeting
    // serialize, and a concurrent redaction drops the private result before it can be read (#4415).
    await lockRecorderMeeting(
      ctx.trx,
      ctx.orgId,
      input.meetingId,
      userId,
      now,
      'Only the meeting recorder can copy its chapters',
    );
    const raw = await readRunBody(ctx, input.meetingId, input.runId, now, CHAPTERS_FEATURE);
    let body: { chapters: Array<{ title: string; startSeconds: number }>; dropped: number; sourceKey?: string | undefined };
    try {
      body = zChaptersResult.parse(JSON.parse(raw));
    } catch {
      throw new DomainError('SUMMARY_RESULT_INVALID', 422, 'The chapters result cannot be read');
    }
    if (await sourceIsStale(ctx, input.meetingId, body.sourceKey, false, now)) throw new DomainError('CHAPTERS_STALE', 409, 'The transcript changed since Vy wrote these chapters; ask Vy again');
    const already = await ctx.trx.selectFrom('ludy_meetings.meeting_chapter').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('source_run_id', '=', input.runId).executeTakeFirst();
    if (already) throw new DomainError('CHAPTERS_ALREADY_COPIED', 409, 'These chapters were already copied into the draft');
    // The anchors again, against the transcript as it is at the copy. Short-circuit cleanly before SQL when no valid non-negative int4 start seconds remain.
    const candidates = body.chapters.filter((c) => isValidAnchorSecond(c.startSeconds) && chapterTitleProblem(c.title) === null);
    const seconds = validChapterSeconds(candidates.map((c) => c.startSeconds));
    if (seconds.length === 0) throw new DomainError('CHAPTERS_STALE', 409, 'No chapter of this run starts at a line of the transcript any more; ask Vy again');
    const found = await sql<{ second: number }>`
      SELECT DISTINCT pg_catalog.floor(s.start_seconds)::int AS second
        FROM ludy_meetings.transcript_segment s
       WHERE s.org_id = ${ctx.orgId}::uuid AND s.meeting_id = ${input.meetingId}::uuid AND pg_catalog.floor(s.start_seconds)::int = ANY(${sql.val(seconds)}::int[])`.execute(ctx.trx);
    const anchored = new Set(found.rows.map((r) => Number(r.second)));
    const seen = new Set<number>();
    const kept = candidates
      .filter((c) => anchored.has(c.startSeconds) && !seen.has(c.startSeconds) && seen.add(c.startSeconds))
      .sort((a, b) => a.startSeconds - b.startSeconds)
      .slice(0, CHAPTERS_MAX);
    if (kept.length === 0) throw new DomainError('CHAPTERS_STALE', 409, 'No chapter of this run starts at a line of the transcript any more; ask Vy again');
    // Check for any recorder-owned (non-tainted) draft chapters before deleting earlier model-written drafts.
    const mine = await ctx.trx
      .selectFrom('ludy_meetings.meeting_chapter')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .where('tainted', '=', false)
      .limit(1)
      .executeTakeFirst();
    if (mine) throw new DomainError('DRAFT_CHAPTERS_EXIST', 409, 'You already have a chapters draft; clear it or share it before copying Vy\'s');
    // The earlier model-written draft goes (the recorder asked for a new run); what the recorder typed, or read and kept, stays and blocks the copy.
    await ctx.trx.deleteFrom('ludy_meetings.meeting_chapter').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').where('tainted', '=', true).execute();
    await ctx.trx
      .insertInto('ludy_meetings.meeting_chapter')
      .values(kept.map((c, i) => ({ org_id: ctx.orgId, meeting_id: input.meetingId, stage: 'draft' as const, position: i + 1, title: c.title, start_seconds: c.startSeconds, tainted: true, source_run_id: input.runId })))
      .execute();
    ctx.audit({ meetingId: input.meetingId, runId: input.runId, chapterCount: kept.length, dropped: body.dropped + (body.chapters.length - kept.length) });
    return zChaptersCopied.parse({ meetingId: input.meetingId, chapters: kept.length, dropped: body.dropped + (body.chapters.length - kept.length) });
  },
});

// The proposal a notes-minutes run stored, read strictly (the body is the model's, checked once by the agent package, and never trusted for its shape). The codes are the notes-minutes ones:
// a run of another meeting or feature, one past its expiry, one not finished and one that is not the recorder's are the same "gone" whoever asks.
async function readNotesMinutesResult(ctx: CommandContext, meetingId: string, runId: string, now: Date): Promise<NotesMinutesResult> {
  let raw: string;
  try {
    raw = await readRunBody(ctx, meetingId, runId, now, NOTES_MINUTES_FEATURE);
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'SUMMARY_RESULT_NOT_FOUND' || error.code === 'SUMMARY_RESULT_NOT_READY')) {
      throw new DomainError('NOTES_MINUTES_RESULT_GONE', 404, 'The suggestion is gone or not finished; ask Vy again');
    }
    throw error;
  }
  try {
    return zNotesMinutesResult.parse(JSON.parse(raw));
  } catch {
    throw new DomainError('NOTES_MINUTES_RESULT_INVALID', 422, 'The suggestion cannot be read; ask Vy again');
  }
}

// The recorder's click that puts a finished notes-minutes run's proposal into the draft (#5787, #5789, #5884). The proposal is the run's own checked text, read from its private result
// (sealed to the recorder) and never from the browser, so the start command's guards, the grounding checks and the run's own existence are not skippable. Every row is born tainted
// and names its run: the recorder reads it (meetings.draft.review) or rewrites it before anything is published, the "from Vy" badge shows, and the database refuses a tainted row at
// publish. It is one transaction (the summary and every item, or nothing), and a draft of the recorder's own is replaced only when they confirmed it (`replace`, for the version of the
// draft they were asked about). A retry of the same proposal finds it already in the draft and writes nothing again. A proposal written from other notes than the ones now (edited,
// redacted, a transcript recorded since) is refused.
export const notesMinutesApply = defineCommand({
  name: 'meetings.notes_minutes.apply',
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  input: zNotesMinutesApply,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<NotesMinutesApplied> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const preMeeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (preMeeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can apply minutes drafted from notes');
    }
    // The Vy switch and the recorder's right to work with Vy, asked again at the click as the other copies of a Vy result do (a switch turned off, or a permission taken back, since the run). Applying is no
    // model call, so a paused module or a spent budget does not stop it (#5884 review).
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the minutes by hand');
    const vyAllowed = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
    if (vyAllowed.rows[0]?.ok !== true) throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    // The meeting row first (the order a save, a copy and a publish take), so they serialize with this apply. action_item.create and action_item.edit do not take it,
    // and draft_review (which clears a taint) does not either, so the draft rows are locked one by one below, where they are read.
    const row = await lockRecorderMeeting(
      ctx.trx,
      ctx.orgId,
      input.meetingId,
      userId,
      now,
      'Only the meeting recorder can apply minutes drafted from notes',
    );
    // The meeting row is locked: from here a redaction or an erase has dropped the private result or waits for this transaction. The start command's guards, asked again now: the notes
    // may have been edited or redacted, a transcript recorded, the minutes published, since Vy was asked.
    const state = await loadNotesMinutesState(ctx, input.meetingId, false);
    if (state.hasTranscript) throw new DomainError('NOTES_MINUTES_HAS_TRANSCRIPT', 422, 'Meeting already has a transcript');
    if (state.noteLines.length === 0) throw new DomainError('NOTES_MINUTES_NO_NOTES', 422, 'Add typed notes before drafting minutes');
    if (state.redacted) throw new DomainError('NOTES_MINUTES_REDACTED', 422, 'Meeting notes contain redacted details');
    if (state.published) throw new DomainError('NOTES_MINUTES_PUBLISHED', 409, 'The minutes of this meeting are already published');
    const proposal = await readNotesMinutesResult(ctx, input.meetingId, input.runId, now);
    if (proposal.notesHash !== notesFingerprint(state.noteLines)) throw new DomainError('NOTES_MINUTES_STALE', 409, 'The notes changed since Vy wrote this; ask Vy again');
    // What the proposal brings, as text: blank decisions and untitled items dropped, each trimmed (the screen showed the same proposal from the run's answer).
    const given = {
      summary: proposal.summary.trim(),
      decisions: proposal.decisions.map((d) => d.text.trim()).filter((d) => d !== ''),
      items: proposal.items.map((i) => ({ title: i.title.trim(), who: i.who.trim(), when: i.when.trim() })).filter((i) => i.title !== ''),
    };
    // On a template the text goes under the first heading, as the recorder's own save does it; the headings are code's.
    const copy = row.minutes_template_sections === null ? null : parseStoredSections(row.minutes_template_sections);
    const defs = templateSections(row.summary_template, copy);
    const lead = given.summary !== '' ? given.summary : (given.decisions[0] ?? '');
    if (lead === '' && given.items.length === 0) throw new DomainError('NOTES_MINUTES_EMPTY', 422, 'There is nothing to apply');
    const summary = lead === '' ? '' : defs.length === 0 ? lead : sectionsToText(row.summary_template, defs.map((d, i) => ({ key: d.key, text: i === 0 ? lead : '' })), copy);
    if (lead !== '' && summary === '') throw new DomainError('SUMMARY_REQUIRED', 422, 'Write at least one section');
    if (codePointLength(summary) > RESULT_SUMMARY_MAX) {
      throw new DomainError('NOTES_MINUTES_RESULT_INVALID', 422, 'The suggestion cannot be read; ask Vy again');
    }
    // An item the recorder drafted from a cue spoken to Vy (#4807) is not part of this and stays.
    const items = given.items.map((i) => ({ title: i.title, who: itemFlags(i.who).length > 0 ? '' : i.who, when: itemFlags(i.when).length > 0 ? '' : i.when }));
    // Read WITH A ROW LOCK: a concurrent edit (it renames, and clears the taint through draft_review) or a delete waits for this transaction, so what is read is what is
    // replaced below, and the deletes name these ids. A row created after the read has another id and is left alone.
    const draft = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['id', 'summary', 'decisions', 'tainted', sql<string>`updated_at::text`.as('updated')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .forNoKeyUpdate()
      .executeTakeFirst();
    const drafted = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'title', 'who_drafted', 'when_drafted', 'tainted', sql<string>`updated_at::text`.as('updated'), sql<boolean>`updated_at > created_at`.as('edited')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .where('status', '=', 'suggested')
      .where(sql<boolean>`NOT (flags @> '["asked_aloud"]'::jsonb)`)
      .orderBy('id')
      .forNoKeyUpdate()
      .execute();
    // What this apply leaves in the draft. The part a proposal brings (a summary, or items) replaces the draft's, a recorder's own one only when they confirmed it; a part it does
    // not bring leaves the recorder's own text alone, but the model's earlier unread text of that part goes, so an old suggestion never sits beside a new one.
    // The same proposal already in the draft, untouched since (still the model's text): a retry. Nothing is written again.
    const key = (t: string, w: string, d: string) => JSON.stringify([t, w, d]);
    // A line is the recorder's own when they wrote it, read it (the taint is cleared) or changed any of it since it was written (updated after created): a who or a when fixed on a
    // model line leaves its taint, but the line is theirs now and is not replaced without asking (#5884).
    const isOwnItem = (i: { tainted: boolean; edited: boolean }) => !i.tainted || i.edited;
    const sameDecisions = draft !== undefined && Array.isArray(draft.decisions) && draft.decisions.length === given.decisions.length && draft.decisions.every((d, i) => d === given.decisions[i]);
    const resultDone = summary !== '' ? draft !== undefined && draft.tainted && draft.summary === summary && sameDecisions : !(draft?.tainted ?? false);
    const wanted = items.map((i) => key(i.title, i.who, i.when)).sort();
    const present = drafted.filter((i) => !isOwnItem(i)).map((i) => key(i.title, i.who_drafted, i.when_drafted)).sort();
    const itemsDone = items.length > 0 ? drafted.every((i) => !isOwnItem(i)) && present.length === wanted.length && present.every((k, i) => k === wanted[i]) : present.length === 0;
    if (resultDone && itemsDone) {
      return zNotesMinutesApplied.parse({ meetingId: input.meetingId, decisions: summary === '' ? 0 : given.decisions.length, items: items.length, replaced: false, alreadyApplied: true });
    }
    // What would be lost: a summary draft or a draft item the recorder wrote or read and kept, in a part this proposal brings.
    const ownResult = summary !== '' && draft !== undefined && !draft.tainted;
    const ownItems = items.length > 0 && drafted.some(isOwnItem);
    if (ownResult || ownItems) {
      // The version of the draft the recorder would lose: which rows, and when each last changed. DRAFT_EXISTS hands it out and a replace must send it back, so a draft
      // that changed after the recorder was asked (a line edited, one added, a summary saved) is refused, not overwritten (#5802 review).
      const draftVersion = createHash('sha256')
        .update(JSON.stringify([ownResult && draft ? [draft.id, draft.updated] : null, ownItems ? drafted.filter(isOwnItem).map((i) => [i.id, i.updated]) : []]))
        .digest('hex')
        .slice(0, 32);
      if (!input.replace) throw new DomainError('DRAFT_EXISTS', 409, 'You already have a draft; confirm to replace it', { draftVersion });
      if (input.draftVersion !== draftVersion) throw new DomainError('DRAFT_CHANGED', 409, 'Your draft changed since you were asked; review it and confirm again', { draftVersion });
    }
    // Only the rows that were read, and the model's text only while it is still the model's: the unread text always, the recorder's own only for a part the proposal
    // brings (the replace they confirmed, for the version above). A row that was created or cleared of its taint after the read is not named here, so it stays.
    if (draft !== undefined && summary !== '') {
      await ctx.trx.deleteFrom('ludy_meetings.meeting_result').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').where('id', '=', draft.id).execute();
    } else if (draft !== undefined && draft.tainted) {
      await ctx.trx.deleteFrom('ludy_meetings.meeting_result').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').where('id', '=', draft.id).where('tainted', '=', true).execute();
    }
    const unread = drafted.filter((i) => !isOwnItem(i)).map((i) => i.id);
    const own = items.length > 0 ? drafted.filter(isOwnItem).map((i) => i.id) : [];
    const draftItems = () => ctx.trx.deleteFrom('ludy_meetings.action_item').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft');
    if (unread.length > 0) await draftItems().where('id', 'in', unread).where('tainted', '=', true).execute();
    if (own.length > 0) await draftItems().where('id', 'in', own).execute();
    if (items.length > 0) {
      const kept = await ctx.trx.selectFrom('ludy_meetings.action_item').select(sql<number>`count(*)::int`.as('n')).where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).executeTakeFirstOrThrow();
      if (kept.n + items.length > ITEMS_PER_MEETING_MAX) throw new DomainError('TOO_MANY_ITEMS', 422, 'A meeting holds at most 100 action items');
    }
    if (summary !== '') {
      // The result's feature column only takes 'manual', 'meetings.summary' and 'meetings.live_notes'; the taint, not the feature, is what the gate and the badge read.
      await ctx.trx
        .insertInto('ludy_meetings.meeting_result')
        .values({ org_id: ctx.orgId, meeting_id: input.meetingId, summary, decisions: sql`${JSON.stringify(given.decisions)}::jsonb`, feature: 'meetings.summary', stage: 'draft', tainted: true, source_run_id: input.runId })
        .execute();
    }
    // One insert for the lines (at most 20), not one round trip each.
    if (items.length > 0) {
      await ctx.trx
        .insertInto('ludy_meetings.action_item')
        .values(
          items.map((item) => ({
            org_id: ctx.orgId,
            meeting_id: input.meetingId,
            title: item.title,
            who_drafted: item.who,
            who_parsed: null,
            when_drafted: item.when,
            when_parsed: null,
            transcript_seconds: null,
            flags: sql`${JSON.stringify(itemFlags(item.title))}::jsonb`,
            stage: 'draft' as const,
            status: 'suggested' as const,
            tainted: true,
            source_run_id: input.runId,
          })),
        )
        .execute();
    }
    const replaced = ownResult || ownItems;
    // Computed before the call: a fact that reads a classified column by name (the summary's text) is refused by the audit-facts scan, and the audit holds counts only.
    const decisionCount = lead === '' ? 0 : given.decisions.length;
    ctx.audit({ meetingId: input.meetingId, decisionCount, itemCount: items.length, replaced });
    return zNotesMinutesApplied.parse({ meetingId: input.meetingId, decisions: decisionCount, items: items.length, replaced, alreadyApplied: false });
  },
});

// The proposal a procedure run stored, read strictly (the body is the model's, checked once by the agent package, and never trusted for its shape). A run of another meeting or feature, one past its expiry,
// one not finished and one that is not the recorder's are the same "gone" whoever asks.
async function readProcedureResult(ctx: CommandContext, meetingId: string, runId: string, now: Date): Promise<ProcedureResult> {
  let raw: string;
  try {
    raw = await readRunBody(ctx, meetingId, runId, now, PROCEDURE_FEATURE);
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'SUMMARY_RESULT_NOT_FOUND' || error.code === 'SUMMARY_RESULT_NOT_READY')) {
      throw new DomainError('PROCEDURE_RESULT_GONE', 404, 'The procedure is gone or not finished; ask Vy again');
    }
    throw error;
  }
  try {
    return zProcedureResult.parse(JSON.parse(raw));
  } catch {
    throw new DomainError('PROCEDURE_RESULT_INVALID', 422, 'The procedure cannot be read; ask Vy again');
  }
}

// The recorder's click that keeps a finished procedure run's proposal as ONE private note (#5888). The proposal is the run's own checked text, read from its private result (sealed to the recorder) and never
// from the browser, so the start command's guards, the checks of the agent package and the run's own existence are not skippable. The note is born tainted, names its run and its meeting (the Notes command
// writes it: private, linked to the meeting, removed by the meeting's delete, one note a run), and the title and steps are held to the plain-text, citation and figure rules again against the lines as they are now.
// The meeting row is locked first (the order a save, a copy and a publish take) and the lines are read FOR SHARE, so a draft purge cannot delete a line mid-save; a proposal written from other lines than the ones
// now (a redaction, a re-transcription, a personal-data erase since the run) is refused. The save is no model call, but it is a copy of a Vy result, so the switch and the member's right to use Vy are asked again.
export const procedureSave = defineCommand({
  name: 'meetings.procedure.save',
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  input: zProcedureSave,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ProcedureSaved> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const preMeeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (preMeeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can save a procedure from the meeting');
    }
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    const vyAllowed = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
    if (vyAllowed.rows[0]?.ok !== true) throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    // The meeting row first: from here a redaction or an erase has dropped the private result or waits for this transaction.
    await lockRecorderMeeting(
      ctx.trx,
      ctx.orgId,
      input.meetingId,
      userId,
      now,
      'Only the meeting recorder can save a procedure from the meeting',
    );
    const lines = await loadProcedureLines(ctx, input.meetingId, true);
    if (lines.length === 0) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to check the procedure against');
    const stored = await readProcedureResult(ctx, input.meetingId, input.runId, now);
    if (stored.transcriptHash !== procedureTranscriptHash(lines)) throw new DomainError('PROCEDURE_STALE', 409, 'The transcript changed since Vy wrote this; ask Vy again');
    const heading = procedureClean(stored.title);
    const steps = stored.steps.map((step) => ({ text: procedureClean(step.text), who: step.who, cites: step.cites }));
    const broken = procedureProblem(heading, steps, lines);
    if (broken) throw new DomainError('PROCEDURE_STEP_REFUSED', 422, 'The procedure does not pass the checks against the transcript; ask Vy again', { problem: broken.problem, step: broken.step });
    const note = procedureBody(steps);
    const written = await ctx.run<{ noteId: string; revision: number }>('notes.note.from_meeting_procedure', { meetingId: input.meetingId, runId: input.runId, title: heading, body: note });
    // Ids and counts only, computed before the call (a fact that reads a classified column by name is refused by the audit-facts scan). The note's id is left out so the audit never pairs a private note with the
    // meeting it came from (the note's own audit row has it).
    const stepCount = steps.length;
    const noteChars = note.length;
    ctx.audit({ meetingId: input.meetingId, sourceRunId: input.runId, tainted: true, steps: stepCount, noteChars });
    return zProcedureSaved.parse({ meetingId: input.meetingId, noteId: written.noteId, revision: written.revision });
  },
});

export const summaryCommands = [summaryCopyResult, chaptersCopyResult, notesMinutesApply, procedureSave];
export const summaryQueries = [notesPreview, summaryAttendees, speakerSuggestions];
