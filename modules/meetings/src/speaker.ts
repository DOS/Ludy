// SPDX-License-Identifier: AGPL-3.0-only
// Naming a speaker after one of the people in the meeting (#3502). The recorder's Vy may suggest which attendee a speaker label is (the summary run, read back by
// meetings.speaker.suggestions in summary.ts); what renames anything is this command, the recorder's own click, and it needs nothing of Vy's: the name must be one of the meeting's people
// (the recorder and the readers they added, by display name) and the label must still be on a draft line. This file never reads a member's private Vy result. The helpers
// below are shared with the suggestions query.
import { sql } from 'kysely';
import { cleanSpeakerName, zSpeakerName, zSpeakerNamed } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { plainName } from './plain-name.ts';
import { ROLES, lockMeeting, openMeeting, refuseForgedRedactionMark, userOf } from './transcript.ts';

// The people of a meeting a speaker may be named after (#3502): the recorder first, then the readers they added, by the display name the org knows them by (member_profiles answers for
// members only). A member with no display name has no name to offer, and an email address is never one.
export async function attendeeNames(ctx: CommandContext | QueryContext, meetingId: string, recorderId: string): Promise<Array<{ userId: string; name: string }>> {
  const readers = await ctx.trx.selectFrom('ludy_meetings.meeting_reader').select('user_id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).execute();
  const ids = [recorderId, ...readers.map((r) => r.user_id).filter((id) => id !== recorderId)];
  const { rows } = await sql<{ user_id: string; display_name: string | null }>`SELECT user_id, display_name FROM ludy_kernel.member_profiles(${ids}::uuid[])`.execute(ctx.trx);
  const names = new Map(rows.map((r) => [r.user_id, cleanName(r.display_name)]));
  return ids.flatMap((id) => {
    const name = names.get(id) ?? '';
    return name === '' ? [] : [{ userId: id, name }];
  });
}

// A display name as the summary run is told it and a speaker is named after it: one line, control and invisible characters turned into spaces, at most the label's 80 characters. The agent's own
// cleaning of the names it offers gives the same text, so what Vy suggests and what is compared here match; a name that is empty or too long is no name.
export const cleanName = cleanSpeakerName;

// The distinct speaker labels the recorder's DRAFT lines carry now (a published line is never renamed here).
export async function draftLabels(ctx: CommandContext | QueryContext, meetingId: string): Promise<Set<string>> {
  const rows = await ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('speaker_label')
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'draft')
    .execute();
  return new Set(rows.map((r) => r.speaker_label));
}

// The recorder's click (#3502, #6565): every DRAFT line of the meeting that carries the label takes the cleaned display name (attendee, linked CRM contact, or guest) as its speaker, as a
// correction (the lines are marked corrected). Merging onto another speaker's existing label requires explicit `confirmMerge: true`; published lines are never touched, and the audit names the
// meeting and a count, never a name.
export const speakerName = defineCommand({
  name: 'meetings.speaker.name',
  input: zSpeakerName,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can name its speakers');
    const nextName = cleanName(input.name);
    if (nextName === '') throw new DomainError('SPEAKER_NAME_INVALID', 422, 'Speaker name must be 1 to 80 visible characters');
    // Lock order matches meetings.transcript.redact (#6200):
    // hold the meeting row FOR NO KEY UPDATE before reading draft labels and locking segments in id order.
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const labels = await draftLabels(ctx, input.meetingId);
    if (!labels.has(input.label)) throw new DomainError('SPEAKER_LABEL_GONE', 409, 'No draft line has this speaker any more');
    if (input.label === nextName) throw new DomainError('SPEAKER_NAME_UNCHANGED', 409, 'This speaker already has this name');
    // Another speaker already has this name: merging two speakers' lines requires explicit confirmMerge: true (#6565).
    if ([...labels].some((l) => l !== input.label && plainName(l) === plainName(nextName)) && input.confirmMerge !== true) {
      throw new DomainError('SPEAKER_NAME_TAKEN', 409, 'Another speaker of this meeting already has this name');
    }
    const targets = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select(['id', 'speaker_label'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .where('speaker_label', '=', input.label)
      .orderBy('id')
      .forUpdate()
      .execute();
    if (targets.length === 0) throw new DomainError('SPEAKER_LABEL_GONE', 409, 'No draft line has this speaker any more');
    const storedLabel = targets[0]!.speaker_label;
    // A name is not a way to type a redaction mark into a label (#7630).
    refuseForgedRedactionMark([storedLabel], nextName);
    const { rows: detected } = await sql<{ label_adds_pii: boolean }>`
      SELECT
        (SELECT count(*)::int FROM ludy_kernel.text_detect(${nextName}::text))
        > (SELECT count(*)::int FROM ludy_kernel.text_detect(${storedLabel}::text)) AS label_adds_pii`.execute(ctx.trx);
    if (detected[0]?.label_adds_pii) {
      throw new DomainError(
        'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA',
        422,
        'Corrected text cannot add new personal data such as an email, phone number, or ID number',
      );
    }
    const targetIds = targets.map((row) => row.id);
    const renamed = await ctx.trx
      .updateTable('ludy_meetings.transcript_segment')
      .set({ speaker_label: nextName, corrected: true, updated_at: sql<Date>`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .where(sql<boolean>`id = ANY(${sql.val(targetIds)}::uuid[])`)
      .returning('id')
      .execute();
    if (renamed.length === 0) throw new DomainError('SPEAKER_LABEL_GONE', 409, 'No draft line has this speaker any more');
    ctx.audit({ meetingId: input.meetingId, lines: renamed.length });
    return zSpeakerNamed.parse({ meetingId: input.meetingId, label: input.label, name: nextName, lines: renamed.length });
  },
});

export const speakerCommands = [speakerName];
