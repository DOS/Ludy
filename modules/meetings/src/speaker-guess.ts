// SPDX-License-Identifier: AGPL-3.0-only
// Vy guest-aware speaker guessing (#6565 Slice 2):
//   meetings.speaker.guess_status   recorder-only readiness and pre-click token estimate (draft lines + generic speaker labels)
//   meetings.speaker.guess_facts    sensitive read of draft utterances + known participants (attendees, linked CRM contacts, calendar context)
//   meetings.speaker.guess_start    R1 command that starts the recorder's own Vy run under meetings.speaker_guess; audits ids only.
import { sql } from 'kysely';
import {
  SPEAKER_GUESS_OUTPUT_TOKENS,
  SPEAKER_GUESS_PARTICIPANTS_MAX,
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
import { attendeeNames, cleanName } from './speaker.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

export const SPEAKER_GUESS_FEATURE = 'meetings.speaker_guess';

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
    const key = `${kind}:${contactId ?? ''}:${cleaned.normalize('NFC').toLocaleLowerCase('vi')}`;
    if (seen.has(key)) return;
    if (participants.length >= SPEAKER_GUESS_PARTICIPANTS_MAX) return;
    seen.add(key);
    participants.push({ name: cleaned, kind, contactId: kind === 'contact' ? (contactId ?? null) : null });
  };

  const [attendees, linkRows] = await Promise.all([
    attendeeNames(ctx, meetingId, recorderUserId),
    ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select(['party_id', 'deal_id', 'calendar_event_id'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  ]);

  for (const a of attendees) {
    add(a.name, 'attendee', null);
  }

  const directPartyIds = new Set(linkRows.flatMap((l) => (l.party_id ? [l.party_id] : [])));
  const dealIds = [...new Set(linkRows.flatMap((l) => (l.deal_id ? [l.deal_id] : [])))].slice(0, 3);
  for (const dealId of dealIds) {
    try {
      const res = await ctx.query<{ partyId?: string | null }>('crm.deal.get', { dealId });
      if (res.status === 'ok' && res.value.partyId) directPartyIds.add(res.value.partyId);
    } catch (error: unknown) {
      if (
        !(
          error instanceof DomainError &&
          (error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF' || error.code === 'NOT_FOUND' || error.code === 'DEAL_NOT_FOUND')
        )
      ) {
        throw error;
      }
    }
  }

  const partyIdList = [...directPartyIds];
  if (partyIdList.length > 0) {
    const parties = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where((eb) => eb.or([eb('id', 'in', partyIdList), eb('company_id', 'in', partyIdList)]))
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
    if (!(error instanceof DomainError && (error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF'))) {
      throw error;
    }
  }

  const calTitles: string[] = [];
  const calEventIds = [...new Set(linkRows.flatMap((l) => (l.calendar_event_id ? [l.calendar_event_id] : [])))];
  if (calEventIds.length > 0) {
    const calEvents = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select('title')
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', calEventIds)
      .execute();
    for (const e of calEvents) {
      const t = e.title?.trim();
      if (t) calTitles.push(t);
    }
  }
  const agendaRows = await ctx.trx
    .selectFrom('ludy_meetings.calendar_agenda')
    .select('title')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', recorderUserId)
    .where('meeting_id', '=', meetingId)
    .limit(3)
    .execute();
  for (const a of agendaRows) {
    const t = a.title.trim();
    if (t && !calTitles.includes(t)) calTitles.push(t);
  }
  const calendarContext = calTitles.length > 0 ? calTitles.join(' / ').slice(0, 200) : undefined;
  return { participants, calendarContext };
}

/** Recorder-only readiness check and token estimate for Vy speaker-name guessing (#6565 Slice 2). */
export const speakerGuessStatus = defineQuery({
  name: 'meetings.speaker.guess_status',
  input: zSpeakerGuessStatusInput,
  access: ROLES,
  handler: async (ctx, input): Promise<SpeakerGuessStatus> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: 'not_recorder', estimate: null });
    }
    const [aggRows, labelRows] = await Promise.all([
      sql<{ draft_count: string; draft_bytes: string }>`
        SELECT pg_catalog.count(*)::text AS draft_count,
               COALESCE(pg_catalog.sum(LEAST(pg_catalog.octet_length(text), 300) + 48), 0)::text AS draft_bytes
        FROM ludy_meetings.transcript_segment
        WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid AND stage = 'draft'`.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_meetings.transcript_segment')
        .select('speaker_label')
        .distinct()
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'draft')
        .execute(),
    ]);
    const draftCount = Number(aggRows.rows[0]?.draft_count ?? '0');
    if (draftCount === 0) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: 'not_draft', estimate: null });
    }
    if (!labelRows.some((r) => isGenericSpeakerLabel(r.speaker_label))) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: 'no_targets', estimate: null });
    }
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: 'transcribing', estimate: null });
    }
    const blocked = await vyReason(ctx);
    if (blocked !== null) {
      return zSpeakerGuessStatus.parse({ meetingId: input.meetingId, available: false, reason: blocked, estimate: null });
    }
    const draftBytes = Math.min(Number(aggRows.rows[0]?.draft_bytes ?? '0'), 32_000);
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
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to guess speaker names');
    }
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select(['start_seconds', 'end_seconds', 'speaker_label', 'text'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .orderBy('start_seconds')
      .orderBy('id')
      .execute();
    if (rows.length === 0) {
      throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy to guess speaker names');
    }
    if (!rows.some((r) => isGenericSpeakerLabel(r.speaker_label))) {
      throw new DomainError('SPEAKER_GUESS_NO_TARGETS', 409, 'All speakers in this draft already have custom names');
    }
    const [meta, { participants, calendarContext }] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['title', 'language'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirst(),
      gatherParticipantsAndCalendar(ctx, input.meetingId, userId),
    ]);
    const title = (meta?.title ?? '').trim().slice(0, 200);
    return zSpeakerGuessFacts.parse({
      meetingId: input.meetingId,
      language: meta?.language === 'en' ? 'en' : 'vi',
      ...(title ? { meetingTitle: title } : {}),
      ...(calendarContext ? { calendarContext } : {}),
      participants,
      segments: rows.map((r) => ({
        startSeconds: Number(r.start_seconds),
        endSeconds: Number(r.end_seconds),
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
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to guess speaker names');
    }
    await lockMeetingMedia(ctx, input.meetingId);
    await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forShare()
      .execute();
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) {
      throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    }
    const labelRows = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select('speaker_label')
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .execute();
    if (labelRows.length === 0) {
      throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy to guess speaker names');
    }
    if (!labelRows.some((r) => isGenericSpeakerLabel(r.speaker_label))) {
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
