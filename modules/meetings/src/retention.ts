// SPDX-License-Identifier: AGPL-3.0-only
// Retention and shredding of a meeting's audio, video and text (issue #2579, ADR-0047 point 7, plan docs/plan/meetings.md section 9).
//
// The org keeps three settings on its tenant row (meetings.settings.set, an owner or admin): how long audio, a kept video and text live. Each is stamped on
// a meeting when it is recorded, so the period the participants were told stays true when a setting changes later. The worker's nightly job
// (apps/kernel/src/meetings-retention.ts) reads the meetings whose period has ended through ludy_meetings.meetings_due and runs the system commands below
// in each meeting's own org; the database checks every date again, so a bug in the job can fail a run but never shred early.
//
// Shredding is deleting the kind's media_key row: every copy of the ciphertext (current and old versions, bucket backups) is unreadable from that commit on.
// The file rows and the objects follow as the store allows: a segment or video row deleted with its key leaves its ludy_kernel.file row an orphan, which the
// worker's sweep (meetings.media.orphan_keys, meetings.media.discard) deletes after the object, so a crash between the two steps repeats, never loses.
import { sql } from 'kysely';
import {
  MEETING_RETENTION_DEFAULTS,
  meetingSettingsProblem,
  zMeetingConsentPolicy,
  zMeetingConsentPolicyGet,
  zMeetingMediaDiscard,
  zMeetingOrphanKeys,
  zMeetingRetentionShred,
  zMeetingSettingsGet,
  zMeetingShredReplay,
  zMeetingSettingsSet,
  type MeetingConsentPolicy,
  type MeetingConsentPolicyState,
  type MeetingSettings,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { dropFollowupPayloads, lockDyBundleMeeting, lockFollowup } from './followup-erase.ts';

// The quote and the text copied from a meeting into roadmap signals, triage items (#6037), and unedited deal-update task descriptions (#6245): cleared by the system's own definer, which answers how many rows it changed (never what they held).
async function clearCopies(ctx: CommandContext, meetingId: string): Promise<number> {
  const { rows } = await sql<{ n: number }>`SELECT ludy_meetings.meeting_copies_clear(${meetingId}::uuid) AS n`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

// The draft shred's own clear (#7594): only the copies that can have been made from a draft, the roadmap signal quote and the triage item text, whose sources read the draft lines before the published ones. The deal-update
// note (meetings.deal_update.facts) and the client-portal update draft (meetings.portal_update.facts) are made from published minutes only, so expiring draft lines leaves them. Worker-only definer; answers a count, never text.
async function clearDraftCopies(ctx: CommandContext, meetingId: string): Promise<number> {
  const { rows } = await sql<{ n: number }>`SELECT ludy_meetings.meeting_draft_copies_clear(${meetingId}::uuid) AS n`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

// The retention periods count calendar days in Vietnam (UTC+7, no daylight saving), the zone the nightly job and the database's due check use.
const VN_OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;
const MIN_UTC_DATE_MS = Date.parse('0001-01-01T00:00:00.000Z');
const MAX_UTC_DATE_MS = Date.parse('9999-12-31T23:59:59.999Z');
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function assertFiniteDateMs(at: Date): number {
  if (!(at instanceof Date)) {
    throw new DomainError('INVALID', 422, 'Date must be a Date instance');
  }
  const ms = at.getTime();
  if (!Number.isFinite(ms)) {
    throw new DomainError('INVALID', 422, 'Date must be finite');
  }
  return ms;
}

function parseStrictGregorianDay(day: string): { day: string; utcMidnightMs: number } {
  const match = ISO_DAY_RE.exec(day);
  if (!match) {
    throw new DomainError('INVALID', 422, 'Calendar date must be formatted as YYYY-MM-DD');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const dayOfMonth = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || dayOfMonth < 1 || dayOfMonth > 31) {
    throw new DomainError('INVALID', 422, 'Calendar date is out of Gregorian bounds');
  }
  // Use setUTCFullYear rather than Date.UTC(year, ...) so years 0001..0099 are never remapped to 1901..1999.
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, dayOfMonth);
  probe.setUTCHours(0, 0, 0, 0);
  const utcMidnightMs = probe.getTime();
  if (
    !Number.isFinite(utcMidnightMs) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== dayOfMonth
  ) {
    throw new DomainError('INVALID', 422, 'Calendar date does not exist in the Gregorian calendar');
  }
  return { day, utcMidnightMs };
}

/** The Vietnam calendar day of an instant, as YYYY-MM-DD. */
export function vnDay(at: Date): string {
  const ms = assertFiniteDateMs(at);
  const shifted = ms + VN_OFFSET_MS;
  if (!Number.isFinite(shifted) || shifted < MIN_UTC_DATE_MS || shifted > MAX_UTC_DATE_MS) {
    throw new DomainError('INVALID', 422, 'Date is out of valid calendar range');
  }
  return new Date(shifted).toISOString().slice(0, 10);
}

/** The instant a Vietnam calendar day (YYYY-MM-DD) begins, as an ISO 8601 UTC timestamp: the due moment of a date said in a meeting. */
export function vnDayStart(day: string): string {
  if (typeof day !== 'string') {
    throw new DomainError('INVALID', 422, 'Calendar date must be a string');
  }
  const { utcMidnightMs } = parseStrictGregorianDay(day);
  const startMs = utcMidnightMs - VN_OFFSET_MS;
  if (!Number.isFinite(startMs)) {
    throw new DomainError('INVALID', 422, 'Calendar date is out of range');
  }
  return new Date(startMs).toISOString();
}

/** The Vietnam calendar day `days` days after an instant. */
export function dayAfter(at: Date, days: number): string {
  const ms = assertFiniteDateMs(at);
  if (typeof days !== 'number' || !Number.isSafeInteger(days)) {
    throw new DomainError('INVALID', 422, 'Retention day offset must be a finite integer');
  }
  const targetMs = ms + days * DAY_MS;
  if (!Number.isFinite(targetMs)) {
    throw new DomainError('INVALID', 422, 'Computed retention date is out of range');
  }
  return vnDay(new Date(targetMs));
}

/** A date column's value as YYYY-MM-DD (a Date from the driver is read in UTC, as the migrations' date arithmetic is for these columns). */
export function dayText(value: Date | string): string {
  if (typeof value === 'string') {
    const prefix = value.slice(0, 10);
    if (value.length > 10 && value[10] !== 'T' && value[10] !== ' ') {
      throw new DomainError('INVALID', 422, 'Date text must start with YYYY-MM-DD');
    }
    return parseStrictGregorianDay(prefix).day;
  }
  const ms = assertFiniteDateMs(value);
  if (ms < MIN_UTC_DATE_MS || ms > MAX_UTC_DATE_MS) {
    throw new DomainError('INVALID', 422, 'Date value is out of valid calendar range');
  }
  return value.toISOString().slice(0, 10);
}

export interface RetentionDates {
  // The day the audio's key is shredded.
  audio: string;
  // The day a kept video's key is shredded: never after the audio's.
  video: string;
  // The day the meeting's text, consent record and everything else of it is deleted; null keeps it until a person deletes the meeting.
  text: string | null;
}

/**
 * The three dates of a meeting recorded at `at` under the org's settings. A meeting whose transcript is never ready (AI off, no model, a spent budget) still
 * gets dates, counted from the recording: "deleted right after the transcript" (0) is the shortest choice, 7 days, until a transcript moves the date earlier.
 * The video is never kept past the audio.
 */
export function retentionDates(at: Date, settings: MeetingSettings): RetentionDates {
  const audio = dayAfter(at, settings.audioRetentionDays === 0 ? 7 : settings.audioRetentionDays);
  const video = dayAfter(at, settings.videoRetentionDays);
  return {
    audio,
    video: video < audio ? video : audio,
    text: settings.textRetentionDays === 0 ? null : dayAfter(at, settings.textRetentionDays),
  };
}

interface TenantRetentionRow {
  meeting_audio_retention_days: number;
  meeting_video_retention_days: number;
  meeting_text_retention_days: number;
}

function settingsOf(row: TenantRetentionRow): MeetingSettings {
  return {
    audioRetentionDays: row.meeting_audio_retention_days as MeetingSettings['audioRetentionDays'],
    videoRetentionDays: row.meeting_video_retention_days as MeetingSettings['videoRetentionDays'],
    textRetentionDays: row.meeting_text_retention_days as MeetingSettings['textRetentionDays'],
  };
}

/** The org's retention settings; the defaults for an org whose row cannot be read. */
export async function readRetentionSettings(
  trx: QueryContext['trx'],
  orgId: string,
  options?: { lockForUpdate?: boolean },
): Promise<MeetingSettings> {
  let query = trx
    .selectFrom('ludy_kernel.tenant')
    .select(['meeting_audio_retention_days', 'meeting_video_retention_days', 'meeting_text_retention_days'])
    .where('org_id', '=', orgId);
  if (options?.lockForUpdate) {
    query = query.forUpdate();
  }
  const row = await query.executeTakeFirst();
  return row ? settingsOf(row) : { ...MEETING_RETENTION_DEFAULTS };
}

/** The org's consent policy (A2, #3160); 'standard' for an org whose row cannot be read. */
export async function readConsentPolicy(
  trx: QueryContext['trx'],
  orgId: string,
  options?: { lockForUpdate?: boolean },
): Promise<MeetingConsentPolicy> {
  let query = trx.selectFrom('ludy_kernel.tenant').select(['meeting_consent_policy']).where('org_id', '=', orgId);
  if (options?.lockForUpdate) {
    query = query.forUpdate();
  }
  const row = await query.executeTakeFirst();
  return row?.meeting_consent_policy ?? 'standard';
}

// Every member reads it: the recorder's screens hide the methods a strict org does not accept.
export const meetingConsentPolicyGet = defineQuery({
  name: 'meetings.consent_policy.get',
  input: zMeetingConsentPolicyGet,
  access: ['owner', 'admin', 'member'],
  handler: async (ctx): Promise<MeetingConsentPolicyState> => ({ policy: await readConsentPolicy(ctx.trx, ctx.orgId) }),
});

// "Cần xác nhận trước khi ghi" (A2, #3160): only an owner or admin, and only for meetings created afterwards (nothing is re-stamped; meetings.meeting.create
// reads the policy when a meeting is made). The database's guard trigger holds every other writer. The audit row holds codes only.
export const meetingConsentPolicySet = defineCommand({
  name: 'meetings.consent_policy.set',
  input: zMeetingConsentPolicy,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input): Promise<MeetingConsentPolicyState> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
    const previous = await readConsentPolicy(ctx.trx, ctx.orgId, { lockForUpdate: true });
    await ctx.trx.updateTable('ludy_kernel.tenant').set({ meeting_consent_policy: input.policy }).where('org_id', '=', ctx.orgId).execute();
    ctx.audit({ policy: input.policy, previous });
    return { policy: input.policy };
  },
});

export const meetingSettingsGet = defineQuery({
  name: 'meetings.settings.get',
  input: zMeetingSettingsGet,
  access: ['owner', 'admin', 'member'],
  handler: async (ctx): Promise<MeetingSettings> => readRetentionSettings(ctx.trx, ctx.orgId),
});

// A change applies to meetings recorded afterwards, so the period participants were told stays true (plan section 9). The database's guard trigger lets only
// this command's actors (an owner or admin in the org's own context) write the columns.
export const meetingSettingsSet = defineCommand({
  name: 'meetings.settings.set',
  input: zMeetingSettingsSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input): Promise<MeetingSettings> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
    const problem = meetingSettingsProblem(input);
    if (problem) throw new DomainError('MEETING_SETTINGS_INVALID', 422, 'A kept video cannot outlast the audio', { problem });
    const before = await readRetentionSettings(ctx.trx, ctx.orgId, { lockForUpdate: true });
    // Audio may not drop below the video in the same stroke: the table's check holds the pair, so write both in one statement.
    await ctx.trx
      .updateTable('ludy_kernel.tenant')
      .set({
        meeting_audio_retention_days: input.audioRetentionDays,
        meeting_video_retention_days: input.videoRetentionDays,
        meeting_text_retention_days: input.textRetentionDays,
      })
      .where('org_id', '=', ctx.orgId)
      .execute();
    ctx.audit({ audioRetentionDays: input.audioRetentionDays, videoRetentionDays: input.videoRetentionDays, textRetentionDays: input.textRetentionDays, previous: before });
    return input;
  },
});

function requireSystem(ctx: CommandContext | QueryContext): void {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Only a system actor may do this');
}

export interface RetentionOutcome {
  // Whether anything was deleted (false: not due after all, or already gone).
  applied: boolean;
  kind: 'audio' | 'video' | 'text' | 'draft';
}

// The nightly job's step for one meeting and kind, in the meeting's own org (the worker's system context). Counts and the kind only reach the audit row; a
// meeting's id is the audit target.
export const meetingRetentionShred = defineCommand({
  name: 'meetings.retention.shred',
  runsWhenOff: 'applies the org\'s retention period to recordings, which still runs while the app is off',
  input: zMeetingRetentionShred,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: 'system',
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<RetentionOutcome> => {
    requireSystem(ctx);
    let applied: boolean;
    let mailPayloads = 0;
    if (input.kind === 'draft') {
      // Drafts the recorder never published, 30 days after they were made (one statement per table tests stage and age, so a row published meanwhile stays).
      // The follow-up lock first, as the text purge below takes it (the order of a send, a redaction and a delete), so a send waiting on the draft cannot wait on this lock (#5923).
      await lockFollowup(ctx, input.meetingId);
      const { rows } = await sql<{ n: number }>`
        SELECT ludy_meetings.meeting_draft_purge(${ctx.orgId}::uuid, ${input.meetingId}::uuid) AS n`.execute(ctx.trx);
      const rowCount = rows[0]?.n ?? 0;
      // The quote and the text copied from the meeting into roadmap signals and triage items (#6037) can have been made from the drafts, so they go with them when the purge deleted rows. A deal-update note (#6245) and a
      // client-portal update draft (#7196) are made from published minutes only and stay (#7594).
      const draftCopies = rowCount > 0 ? await clearDraftCopies(ctx, input.meetingId) : 0;
      if (rowCount > 0) {
        await sql`SELECT ludy_meetings.summary_mail_preview_clear(${input.meetingId}::uuid)`.execute(ctx.trx);
      }
      // The follow-up mails hold a copy of the draft the purge just deleted: it goes with it, as with a redaction (#5945). Only when the purge deleted rows.
      const draftMailPayloads = rowCount > 0 ? await dropFollowupPayloads(ctx, input.meetingId) : 0;
      ctx.audit({ meetingId: input.meetingId, kind: input.kind, applied: rowCount > 0, rows: rowCount, mailPayloads: draftMailPayloads, clearedCopies: draftCopies });
      return { applied: rowCount > 0, kind: input.kind };
    }
    if (input.kind === 'text') {
      // The follow-up lock before the purge deletes the meeting row (the order of a send, a redaction and a delete: that lock, then the row), so a send waiting on the row cannot wait on this lock (#5923).
      await lockFollowup(ctx, input.meetingId);
      await lockDyBundleMeeting(ctx.trx, ctx.orgId, input.meetingId, 'write');
      const { rows } = await sql<{ done: boolean }>`
        SELECT ludy_meetings.meeting_text_purge(${ctx.orgId}::uuid, ${input.meetingId}::uuid) AS done`.execute(ctx.trx);
      applied = rows[0]?.done === true;
      // The follow-up mails hold a copy of the text the purge just deleted: it goes with it (#3016). Only when the purge ran (a meeting not yet due keeps its text).
      if (applied) {
        mailPayloads = await dropFollowupPayloads(ctx, input.meetingId);
        await sql`SELECT ludy_meetings.summary_mail_preview_clear(${input.meetingId}::uuid)`.execute(ctx.trx);
        // In an offboarding (or closed) org, the meeting delete trigger skips meeting_copies_clear so org_purge does not run it per meeting, which also skipped text retention shreds; calling clearCopies directly here clears all copied surfaces in offboarding orgs too while remaining idempotent (0 when the trigger already cleared them in an active org, and never reached by org_purge, #7591). The audit row keeps no clearedCopies count (the draft shred, which keeps the meeting, records its own count).
        await clearCopies(ctx, input.meetingId);
      }
    } else {
      const { rows } = await sql<{ n: number }>`
        SELECT ludy_meetings.meeting_shred(${ctx.orgId}::uuid, ${input.meetingId}::uuid, ${input.kind}::text) AS n`.execute(ctx.trx);
      applied = (rows[0]?.n ?? 0) > 0;
    }
    ctx.audit({ meetingId: input.meetingId, kind: input.kind, applied, mailPayloads });
    return { applied, kind: input.kind };
  },
});

// After a restore: deletes a meeting a shred reference of the archive store names (ADR-0017 section 8). Idempotent.
export const meetingShredReplay = defineCommand({
  name: 'meetings.shred.replay',
  runsWhenOff: 'replays a restore\'s shred list so deleted meetings stay deleted while the app is off',
  input: zMeetingShredReplay,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: 'system',
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<{ deleted: boolean }> => {
    requireSystem(ctx);
    // The same order as the text purge above: the follow-up lock, then the row the replay deletes (#5923).
    await lockFollowup(ctx, input.meetingId);
    await lockDyBundleMeeting(ctx.trx, ctx.orgId, input.meetingId, 'write');
    const { rows } = await sql<{ done: boolean }>`
      SELECT ludy_meetings.meeting_replay_shred(${ctx.orgId}::uuid, ${input.meetingId}::uuid) AS done`.execute(ctx.trx);
    const deleted = rows[0]?.done === true;
    // The same for the follow-up mails' copy of the text (#3016).
    const mailPayloads = await dropFollowupPayloads(ctx, input.meetingId);
    // Clear copied surfaces directly as well: idempotent in system context, and clears copies in an offboarding org (where the delete trigger skips meeting_copies_clear) or if a restore left copies of an already-deleted meeting (#7591).
    await clearCopies(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, replayed: true, deleted, mailPayloads });
    return { deleted };
  },
});

// The storage keys of orphan meeting media files (ids from ludy_meetings.meetings_orphan_media), for the worker to delete the objects before their rows. A key
// another file row of the org also names is reported as shared and never deleted: the objects are content addressed.
export const meetingMediaOrphanKeys = defineQuery({
  name: 'meetings.media.orphan_keys',
  runsWhenOff: 'lists recording keys that no meeting uses, for the retention that still runs while the app is off',
  input: zMeetingOrphanKeys,
  access: 'system',
  handler: async (ctx, input): Promise<Array<{ fileId: string; storageKey: string; shared: boolean }>> => {
    requireSystem(ctx);
    if (input.fileIds.length === 0) return [];
    const seen = new Set<string>();
    const uniqueFileIds: string[] = [];
    for (const id of input.fileIds) {
      const normalized = id.trim().toLowerCase();
      if (normalized === '' || seen.has(normalized)) continue;
      seen.add(normalized);
      uniqueFileIds.push(normalized);
    }
    if (uniqueFileIds.length === 0) return [];
    const { rows } = await sql<{ id: string; storage_key: string; shared: boolean }>`
      SELECT f.id, f.storage_key,
             EXISTS (SELECT 1 FROM ludy_kernel.file o WHERE o.org_id = f.org_id AND o.storage_key = f.storage_key AND o.id <> f.id) AS shared
        FROM ludy_kernel.file f
       WHERE f.org_id = ${ctx.orgId}::uuid AND f.id = ANY (${uniqueFileIds}::uuid[]) AND f.source IN ('meeting_audio', 'meeting_video')`.execute(ctx.trx);
    return rows.map((r) => ({ fileId: r.id, storageKey: r.storage_key, shared: r.shared }));
  },
});

// Deletes one orphan meeting media file row once its object is gone; the definer refuses a row a segment or video row still names.
export const meetingMediaDiscard = defineCommand({
  name: 'meetings.media.discard',
  runsWhenOff: 'deletes the media of a meeting the retention removed, while the app is off',
  input: zMeetingMediaDiscard,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: 'system',
  handler: async (ctx, input): Promise<{ discarded: boolean }> => {
    requireSystem(ctx);
    const { rows } = await sql<{ done: boolean }>`
      SELECT ludy_meetings.meeting_media_discard(${ctx.orgId}::uuid, ${input.fileId}::uuid) AS done`.execute(ctx.trx);
    const discarded = rows[0]?.done === true;
    ctx.audit({ fileId: input.fileId, discarded });
    return { discarded };
  },
});
