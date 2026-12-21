// SPDX-License-Identifier: AGPL-3.0-only
// Naming a speaker after one of the people in the meeting (#3502). The recorder's Vy may suggest which attendee a speaker label is (the summary run, read back by
// meetings.speaker.suggestions in summary.ts); what renames anything is this command, the recorder's own click, and it needs nothing of Vy's: the name must be one of the meeting's people
// (the recorder and the readers they added, by display name) and the label must still be on a draft line. This file never reads a member's private Vy result. The helpers
// below are shared with the suggestions query.
import { sql } from 'kysely';
import { cleanSpeakerName, zSpeakerName, zSpeakerNamed } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type QueryContext } from '@ludy/kernel-runtime';
import { plainName } from './plain-name.ts';
import { dayText, vnDay } from './retention.ts';
import {
  ROLES,
  clockNow,
  normalizeSpeakerLabel,
  openMeeting,
  refuseForgedRedactionMark,
  stripUnsafeUnicode,
  userOf,
} from './transcript.ts';

/** Maximum meeting_reader rows loaded when listing meeting attendees. */
export const SPEAKER_ATTENDEE_READERS_MAX = 500;
/** Maximum user UUIDs queried per ludy_kernel.member_profiles batch. */
export const SPEAKER_MEMBER_PROFILES_BATCH = 500;
/** Maximum distinct draft speaker labels read for a meeting. */
export const SPEAKER_DRAFT_LABELS_MAX = 500;

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const notRecorder = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can name its speakers');

// Acquires FOR NO KEY UPDATE on the meeting row and re-verifies active text retention against `vnDay(now)`
// and recorder ownership under the lock (#11111). When `meeting_update` RLS returns 0 rows, re-reads unlocked
// to distinguish a non-recorder or concurrent recorder transfer on a readable unexpired meeting from deletion/expiry (404).
async function lockRecorderMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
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
    if (readable.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw notRecorder();
    throw notFound();
  }
  if (held.text_day !== null && dayText(held.text_day) <= vnDay(now)) throw notFound();
  if (held.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw notRecorder();
  return held;
}

// The people of a meeting a speaker may be named after (#3502): the recorder first, then the readers they added, by the display name the org knows them by (member_profiles answers for
// members only). A member with no display name has no name to offer, and an email address is never one.
export async function attendeeNames(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  meetingId: string,
  recorderId: string,
): Promise<Array<{ userId: string; name: string }>> {
  const readers = await ctx.trx
    .selectFrom('ludy_meetings.meeting_reader')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .orderBy('created_at')
    .orderBy('id')
    .limit(SPEAKER_ATTENDEE_READERS_MAX)
    .execute();
  const seen = new Set<string>();
  const ids: string[] = [];
  const push = (raw: string | null | undefined) => {
    if (typeof raw !== 'string') return;
    const id = raw.trim();
    const key = id.toLowerCase();
    if (key === '' || seen.has(key)) return;
    seen.add(key);
    ids.push(id);
  };
  push(recorderId);
  for (const r of readers) push(r.user_id);
  if (ids.length === 0) return [];
  const names = new Map<string, string>();
  for (let i = 0; i < ids.length; i += SPEAKER_MEMBER_PROFILES_BATCH) {
    const chunk = ids.slice(i, i + SPEAKER_MEMBER_PROFILES_BATCH);
    const { rows } = await sql<{ user_id: string; display_name: string | null }>`SELECT user_id, display_name FROM ludy_kernel.member_profiles(${chunk}::uuid[])`.execute(ctx.trx);
    for (const r of rows) {
      names.set(r.user_id.trim().toLowerCase(), cleanName(r.display_name));
    }
  }
  return ids.flatMap((id) => {
    const name = names.get(id.toLowerCase()) ?? '';
    return name === '' ? [] : [{ userId: id, name }];
  });
}

// A display name as the summary run is told it and a speaker is named after it: unsafe Unicode/BiDi/control
// characters and lone surrogates stripped, composed to NFC, remaining invisible fillers and whitespace
// collapsed to single spaces, at most the label's 80 code points; empty or over-long becomes ''.
export function cleanName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return cleanSpeakerName(stripUnsafeUnicode(raw)).normalize('NFC');
}

/** Maximum keyset pages scanned beyond the first draftLabels page when checking rename collisions. */
const SPEAKER_DRAFT_LABELS_MAX_PAGES = 10;

// The distinct speaker labels the recorder's DRAFT lines carry now (a published line is never renamed here).
export async function draftLabels(ctx: Pick<QueryContext, 'trx' | 'orgId'>, meetingId: string): Promise<Set<string>> {
  const rows = await ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('speaker_label')
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'draft')
    .orderBy('speaker_label')
    .limit(SPEAKER_DRAFT_LABELS_MAX)
    .execute();
  return new Set(rows.map((r) => r.speaker_label));
}

// Targeted O(1) existence check used only when draftLabels hits SPEAKER_DRAFT_LABELS_MAX.
async function hasDraftLabel(ctx: Pick<QueryContext, 'trx' | 'orgId'>, meetingId: string, label: string): Promise<boolean> {
  const row = await ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'draft')
    .where('speaker_label', '=', label)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

// Keyset-paginated collision check over remaining distinct draft labels (strictly bounded per page and total pages)
// when draftLabels hits SPEAKER_DRAFT_LABELS_MAX and confirmMerge is not set.
async function hasCollidingDraftLabelAfter(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  meetingId: string,
  afterLabel: string,
  excludeLabel: string,
  targetPlain: string,
): Promise<boolean> {
  let cursor = afterLabel;
  for (let page = 0; page < SPEAKER_DRAFT_LABELS_MAX_PAGES; page += 1) {
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select('speaker_label')
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .where('stage', '=', 'draft')
      .where('speaker_label', '>', cursor)
      .orderBy('speaker_label')
      .limit(SPEAKER_DRAFT_LABELS_MAX)
      .execute();
    if (rows.length === 0) return false;
    if (rows.some((r) => r.speaker_label !== excludeLabel && plainName(cleanName(r.speaker_label) || normalizeSpeakerLabel(r.speaker_label)) === targetPlain)) {
      return true;
    }
    if (rows.length < SPEAKER_DRAFT_LABELS_MAX) return false;
    cursor = rows[rows.length - 1]!.speaker_label;
  }
  return true;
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
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) throw notRecorder();
    const nextName = cleanName(input.name);
    if (nextName === '') throw new DomainError('SPEAKER_NAME_INVALID', 422, 'Speaker name must be 1 to 80 visible characters');
    // Lock order matches meetings.transcript.redact (#6200):
    // hold the meeting row FOR NO KEY UPDATE and re-verify retention/recorder ownership
    // before reading draft labels and locking segments in id order (#11111).
    await lockRecorderMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now);
    const labels = await draftLabels(ctx, input.meetingId);
    const truncated = labels.size >= SPEAKER_DRAFT_LABELS_MAX;
    const labelExists = labels.has(input.label) || (truncated && (await hasDraftLabel(ctx, input.meetingId, input.label)));
    if (!labelExists) throw new DomainError('SPEAKER_LABEL_GONE', 409, 'No draft line has this speaker any more');
    if (normalizeSpeakerLabel(input.label) === nextName) {
      throw new DomainError('SPEAKER_NAME_UNCHANGED', 409, 'This speaker already has this name');
    }
    // Another speaker already has this name: merging two speakers' lines requires explicit confirmMerge: true (#6565).
    if (input.confirmMerge !== true) {
      const targetPlain = plainName(nextName);
      const collidesInFirstPage = [...labels].some((l) => l !== input.label && plainName(cleanName(l) || normalizeSpeakerLabel(l)) === targetPlain);
      const lastFirstPage = [...labels].at(-1);
      const collidesLater =
        !collidesInFirstPage &&
        truncated &&
        lastFirstPage !== undefined &&
        (await hasCollidingDraftLabelAfter(ctx, input.meetingId, lastFirstPage, input.label, targetPlain));
      if (collidesInFirstPage || collidesLater) {
        throw new DomainError('SPEAKER_NAME_TAKEN', 409, 'Another speaker of this meeting already has this name');
      }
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
    // Refuse speaker renames that introduce any new or substituted personal data detected by text_detect (#11111).
    const { rows: detected } = await sql<{ label_adds_pii: boolean }>`
      SELECT
        EXISTS (
          SELECT d.kind, pg_catalog.lower(pg_catalog.btrim(d.match_text))
            FROM ludy_kernel.text_detect(${nextName}::text) d
          EXCEPT ALL
          SELECT d.kind, pg_catalog.lower(pg_catalog.btrim(d.match_text))
            FROM ludy_kernel.text_detect(${storedLabel}::text) d
        ) AS label_adds_pii`.execute(ctx.trx);
    if (!detected[0] || detected[0].label_adds_pii) {
      throw new DomainError(
        'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA',
        422,
        'Corrected text cannot add new personal data such as an email, phone number, or ID number',
      );
    }
    const targetIds = targets.map((row) => row.id);
    const renamed = await ctx.trx
      .updateTable('ludy_meetings.transcript_segment')
      .set({ speaker_label: nextName, corrected: true, updated_at: now })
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
