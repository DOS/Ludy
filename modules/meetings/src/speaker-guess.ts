// SPDX-License-Identifier: AGPL-3.0-only
// Vy guest-aware speaker guessing (#6565 Slice 2):
//   meetings.speaker.guess_status   recorder-only readiness and pre-click token estimate (draft lines + generic speaker labels)
//   meetings.speaker.guess_facts    sensitive read of draft utterances + known participants (attendees, linked CRM contacts, calendar context)
//   meetings.speaker.guess_start    R1 command that starts the recorder's own Vy run under meetings.speaker_guess; audits ids only.
import { sql } from 'kysely';
import {
  SPEAKER_GUESS_OUTPUT_TOKENS,
  SPEAKER_GUESS_PARTICIPANTS_MAX,
  TRANSCRIPT_SEGMENTS_MAX,
  isGenericSpeakerLabel,
  zSpeakerGuessFacts,
  zSpeakerGuessFactsInput,
  zSpeakerGuessStatus,
  zSpeakerGuessStatusInput,
  zSummaryStart,
  zSummaryStarted,
  type MeetingFactsOutput,
  type SpeakerGuessFacts,
  type SpeakerGuessParticipant,
  type SpeakerGuessStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { dayText, vnDay } from './retention.ts';
import { attendeeNames, cleanName } from './speaker.ts';
import { ROLES, clockNow, openMeeting, stripUnsafeUnicode, userOf } from './transcript.ts';

export const SPEAKER_GUESS_FEATURE = 'meetings.speaker_guess';

export const SPEAKER_GUESS_START_LOCK_PREFIX = 'meetings.speaker_guess.start';
const MEETING_LINKS_MAX = 100;
const DEAL_LOOKUP_MAX = 3;
const CALENDAR_EVENTS_MAX = 10;
const CALENDAR_AGENDA_MAX = 3;
const DRAFT_SPEAKER_LABELS_MAX = 500;
const TEXT_FIELD_MAX = 200;

function sameUuid(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function dedupeIdsCaseInsensitive(values: readonly (string | null | undefined)[], max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Strips unsafe Unicode (lone surrogates, control/BiDi/format/tag chars), normalizes NFC,
 * and truncates `value` to at most `maxUnits` UTF-16 code units without splitting any surrogate pair
 * (staying within Zod `.max(maxUnits)` string bounds).
 */
export function truncateCodePointSafe(value: string, maxUnits: number): string {
  const limit = Number.isFinite(maxUnits) && maxUnits > 0 ? Math.floor(maxUnits) : 0;
  if (limit === 0) return '';
  const safe = stripUnsafeUnicode(value)
    .replace(/[\p{Zl}\p{Zp}\s]+/gu, ' ')
    .trim()
    .normalize('NFC');
  if (safe.length <= limit) return safe;
  let out = '';
  for (const ch of safe) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return out.trimEnd();
}

/** Strips unsafe Unicode, normalizes NFC, and deduplicates calendar and agenda titles using Vietnamese locale case folding. */
export function dedupeCalendarTitles(titles: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of titles) {
    if (typeof raw !== 'string') continue;
    const cleaned = stripUnsafeUnicode(raw)
      .replace(/[\p{Zl}\p{Zp}\s]+/gu, ' ')
      .trim()
      .normalize('NFC');
    if (!cleaned) continue;
    const key = cleaned.toLocaleLowerCase('vi');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/** Parses a numeric value and clamps non-finite or negative values to 0. */
export function nonNegativeFinite(raw: unknown): number {
  const n = Number(raw);
  return Math.max(0, Number.isFinite(n) ? n : 0);
}

/** Maps a non-null `vyReason(ctx)` refusal to the speaker-guess DomainError code and HTTP status. */
export function assertVyReasonAllowed(reason: Awaited<ReturnType<typeof vyReason>>): void {
  if (reason === null) return;
  if (reason === 'off') {
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  if (reason === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  }
  if (reason === 'paused' || reason === 'budget') {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  }
  throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
}

/** Fetches linked CRM deal party IDs sequentially (bounded to DEAL_LOOKUP_MAX) while tolerating recoverable CRM errors. */
export async function fetchDealPartyIds(ctx: Pick<QueryContext, 'query'>, dealIds: readonly string[]): Promise<string[]> {
  const capped = dedupeIdsCaseInsensitive(dealIds, DEAL_LOOKUP_MAX);
  const partyIds: string[] = [];
  const seenParties = new Set<string>();
  for (const dealId of capped) {
    try {
      const res = await ctx.query<{ partyId?: string | null }>('crm.deal.get', { dealId });
      if (res.status === 'ok' && typeof res.value.partyId === 'string') {
        const partyId = res.value.partyId.trim();
        if (partyId !== '') {
          const key = partyId.toLowerCase();
          if (!seenParties.has(key)) {
            seenParties.add(key);
            partyIds.push(partyId);
          }
        }
      }
    } catch (error: unknown) {
      if (
        error instanceof DomainError &&
        (error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF' || error.code === 'NOT_FOUND' || error.code === 'DEAL_NOT_FOUND')
      ) {
        continue;
      }
      throw error;
    }
  }
  return partyIds;
}

async function isTranscribing(ctx: Pick<QueryContext, 'query'>, meetingId: string): Promise<boolean> {
  const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: meetingId });
  return live.status !== 'ok' || live.value.live;
}

/** Canonical case-folded advisory lock key serializing concurrent `meetings.speaker.guess_start` calls per (org, meeting). */
export function speakerGuessStartLockKey(orgId: string, meetingId: string): string {
  return `${SPEAKER_GUESS_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${meetingId.toLowerCase()}`;
}

async function lockSpeakerGuessStart(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<void> {
  const key = speakerGuessStartLockKey(orgId, meetingId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

async function readDraftSpeakerLabels(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<string[]> {
  const rows = await trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('speaker_label')
    .distinct()
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'draft')
    .orderBy('speaker_label')
    .limit(DRAFT_SPEAKER_LABELS_MAX)
    .execute();
  return rows.map((r) => r.speaker_label);
}

async function gatherParticipantsAndCalendar(
  ctx: QueryContext,
  meetingId: string,
  recorderUserId: string,
): Promise<{ participants: SpeakerGuessParticipant[]; calendarContext: string | undefined }> {
  const participants: SpeakerGuessParticipant[] = [];
  const seen = new Set<string>();
  const add = (rawName: string | null | undefined, kind: SpeakerGuessParticipant['kind'], contactId?: string | null) => {
    const cleaned = cleanName(rawName);
    if (!cleaned) return;
    const key = `${kind}:${(contactId ?? '').toLowerCase()}:${cleaned.normalize('NFC').toLocaleLowerCase('vi')}`;
    if (seen.has(key)) return;
    if (participants.length >= SPEAKER_GUESS_PARTICIPANTS_MAX) return;
    seen.add(key);
    participants.push({ name: cleaned, kind, contactId: kind === 'contact' ? (contactId ?? null) : null });
  };

  const attendees = await attendeeNames(ctx, meetingId, recorderUserId);
  const linkRows = await ctx.trx
    .selectFrom('ludy_meetings.meeting_link')
    .select(['party_id', 'deal_id', 'calendar_event_id'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .orderBy('created_at')
    .orderBy('id')
    .limit(MEETING_LINKS_MAX)
    .execute();

  for (const a of attendees) {
    add(a.name, 'attendee', null);
  }

  const dealIds = dedupeIdsCaseInsensitive(
    linkRows.map((l) => l.deal_id),
    DEAL_LOOKUP_MAX,
  );
  const dealPartyIds = await fetchDealPartyIds(ctx, dealIds);
  const partyIdList = dedupeIdsCaseInsensitive(
    [...linkRows.map((l) => l.party_id), ...dealPartyIds],
    MEETING_LINKS_MAX,
  );
  if (partyIdList.length > 0) {
    const parties = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('erased_at', 'is', null)
      .where((eb) => eb.or([eb('id', 'in', partyIdList), eb('company_id', 'in', partyIdList)]))
      .orderBy(sql`CASE WHEN id = ANY(${sql.val(partyIdList)}::uuid[]) THEN 0 ELSE 1 END`)
      .orderBy('created_at')
      .orderBy('id')
      .limit(SPEAKER_GUESS_PARTICIPANTS_MAX)
      .execute();
    for (const p of parties) {
      add(p.name, 'contact', p.id);
    }
  }

  try {
    const res = await ctx.query<MeetingFactsOutput>('crm.contact.meeting_facts', { targetKind: 'meeting', targetId: meetingId });
    if (res.status === 'ok') {
      for (const c of res.value.contacts) {
        add(c.contactName, 'contact', c.partyId);
      }
    }
  } catch (error: unknown) {
    if (
      !(
        error instanceof DomainError &&
        (error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF' || error.code === 'NOT_FOUND' || error.code === 'MEETING_NOT_FOUND')
      )
    ) {
      throw error;
    }
  }

  const calEventIds = dedupeIdsCaseInsensitive(
    linkRows.map((l) => l.calendar_event_id),
    CALENDAR_EVENTS_MAX,
  );
  const calEvents =
    calEventIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_kernel.calendar_event')
          .select('title')
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', calEventIds)
          .orderBy('starts_at')
          .orderBy('id')
          .limit(CALENDAR_EVENTS_MAX)
          .execute()
      : [];
  const agendaRows = await ctx.trx
    .selectFrom('ludy_meetings.calendar_agenda')
    .select('title')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', recorderUserId)
    .where('meeting_id', '=', meetingId)
    .orderBy('starts_at')
    .orderBy('id')
    .limit(CALENDAR_AGENDA_MAX)
    .execute();
  const calTitles = dedupeCalendarTitles([...calEvents.map((e) => e.title), ...agendaRows.map((a) => a.title)]);
  const calendarContextRaw = calTitles.length > 0 ? truncateCodePointSafe(calTitles.join(' / '), TEXT_FIELD_MAX) : '';
  const calendarContext = calendarContextRaw !== '' ? calendarContextRaw : undefined;
  return { participants, calendarContext };
}

/** Recorder-only readiness check and token estimate for Vy speaker-name guessing (#6565 Slice 2). */
export const speakerGuessStatus = defineQuery({
  name: 'meetings.speaker.guess_status',
  input: zSpeakerGuessStatusInput,
  access: ROLES,
  handler: async (ctx, input): Promise<SpeakerGuessStatus> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (!sameUuid(meeting.recorder_user_id, userId)) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: 'not_recorder', estimate: null });
    }
    const aggRows = await sql<{ draft_count: string; draft_bytes: string }>`
      SELECT pg_catalog.count(*)::text AS draft_count,
             COALESCE(pg_catalog.sum(LEAST(pg_catalog.octet_length(text), 300) + 48), 0)::text AS draft_bytes
      FROM ludy_meetings.transcript_segment
      WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid AND stage = 'draft'`.execute(ctx.trx);
    const draftCount = nonNegativeFinite(aggRows.rows[0]?.draft_count ?? '0');
    if (draftCount === 0) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: 'not_draft', estimate: null });
    }
    const labelRows = await readDraftSpeakerLabels(ctx.trx, ctx.orgId, input.meetingId);
    if (!labelRows.some((label) => isGenericSpeakerLabel(label))) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: 'no_targets', estimate: null });
    }
    if (await isTranscribing(ctx, input.meetingId)) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: 'transcribing', estimate: null });
    }
    const blocked = await vyReason(ctx);
    if (blocked !== null) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: blocked, estimate: null });
    }
    const draftBytes = Math.min(nonNegativeFinite(aggRows.rows[0]?.draft_bytes ?? '0'), 32_000);
    return zSpeakerGuessStatus.parse({
      meetingId: input.meetingId,
      available: true,
      reason: null,
      estimate: {
        inputTokens: Math.max(400, Math.ceil(draftBytes / 2) + 400),
        outputTokens: SPEAKER_GUESS_OUTPUT_TOKENS,
        cost: null,
      },
    });
  },
});

/** Sensitive audited read of draft segments and known meeting participants for Vy speaker guessing (#6565 Slice 2). */
export const speakerGuessFacts = defineQuery({
  name: 'meetings.speaker.guess_facts',
  input: zSpeakerGuessFactsInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<SpeakerGuessFacts> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (!sameUuid(meeting.recorder_user_id, userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to guess speaker names');
    }
    assertVyReasonAllowed(await vyReason(ctx));
    if (await isTranscribing(ctx, input.meetingId)) {
      throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    }
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select(['start_seconds', 'end_seconds', 'speaker_label', 'text'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .orderBy('start_seconds')
      .orderBy('id')
      .limit(TRANSCRIPT_SEGMENTS_MAX)
      .execute();
    if (rows.length === 0) {
      throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy to guess speaker names');
    }
    if (!rows.some((r) => isGenericSpeakerLabel(r.speaker_label))) {
      throw new DomainError('SPEAKER_GUESS_NO_TARGETS', 409, 'All speakers in this draft already have custom names');
    }
    const meta = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['title', 'language'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!meta) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    const { participants, calendarContext } = await gatherParticipantsAndCalendar(ctx, input.meetingId, userId);
    const title = truncateCodePointSafe(meta.title ?? '', TEXT_FIELD_MAX);
    return zSpeakerGuessFacts.parse({
      meetingId: input.meetingId,
      language: meta.language === 'en' ? 'en' : 'vi',
      ...(title ? { meetingTitle: title } : {}),
      ...(calendarContext ? { calendarContext } : {}),
      participants,
      segments: rows.map((r) => ({
        startSeconds: nonNegativeFinite(r.start_seconds),
        endSeconds: nonNegativeFinite(r.end_seconds),
        speakerLabel: r.speaker_label,
        text: r.text,
      })),
    });
  },
});

/** Starts the recorder's own Vy run to guess generic speaker names on a draft transcript (#6565 Slice 2). */
export const speakerGuessStart = defineCommand({
  name: 'meetings.speaker.guess_start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const preMeeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (!sameUuid(preMeeting.recorder_user_id, userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to guess speaker names');
    }
    // Lock order: media advisory lock -> speaker-guess start lock, then unlocked re-read of the meeting row
    // (never FOR SHARE) to revalidate existence, retention, ownership, Vy gates, live transcription, and draft targets under lock.
    await lockMeetingMedia(ctx, input.meetingId);
    await lockSpeakerGuessStart(ctx.trx, ctx.orgId, input.meetingId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!locked || (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now))) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    if (!sameUuid(locked.recorder_user_id, userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to guess speaker names');
    }
    assertVyReasonAllowed(await vyReason(ctx));
    if (await isTranscribing(ctx, input.meetingId)) {
      throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    }
    const labelRows = await readDraftSpeakerLabels(ctx.trx, ctx.orgId, input.meetingId);
    if (labelRows.length === 0) {
      throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy to guess speaker names');
    }
    if (!labelRows.some((label) => isGenericSpeakerLabel(label))) {
      throw new DomainError('SPEAKER_GUESS_NO_TARGETS', 409, 'All speakers in this draft already have custom names');
    }
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: SPEAKER_GUESS_FEATURE,
      subjectType: 'meeting',
      subjectId: input.meetingId,
    });
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const speakerGuessCommands = [speakerGuessStart];
export const speakerGuessQueries = [speakerGuessStatus, speakerGuessFacts];
