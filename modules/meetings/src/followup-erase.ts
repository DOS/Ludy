// SPDX-License-Identifier: AGPL-3.0-only
// The copy of a meeting's text in its follow-up mails (L3, #2590; erasure #3016, ADR-0047 point 7). meetings.followup.send stores the shared summary, the decisions and the
// action items' owners as the merge data of each mail (ludy_kernel.mail_message.payload, source 'meetings.followup', source_id the meeting). The mail queue drops that
// payload 30 days after a final status, which is later than a meeting's own delete, owner delete or text purge: so each of those paths drops it too, in the same transaction (and the subject with it: #3063).
// The mail table lets a payload only be dropped (never changed): the guard trigger refuses any other change, and the tenant role holds UPDATE on the column for exactly this.
// A mail still queued then fails to render (the queue records TEMPLATE_DATA) rather than send the text of a meeting that no longer exists.
import { sql } from 'kysely';
import { FOLLOWUP_MAIL_SOURCE, TRACKER_ALERT_MAIL_SOURCE } from '@ludy/kernel-contract';
import type { MailStatus } from '@ludy/db';
import type { QueryContext } from '@ludy/kernel-runtime';

type Ctx = { trx: QueryContext['trx']; orgId: string };

// The mail sources whose payload copies a meeting's text or what it holds, and so goes with the meeting: the follow-up mail (#3016) and the tracked-word alert (#5012: its payload holds the count of
// words found in the meeting, the meeting's link and the org's name, until the generic mail retention ends it). The alert mail is queued by the alert job under the same lock (tracker-alerts.ts).
const MEETING_COPY_MAIL_SOURCES = [FOLLOWUP_MAIL_SOURCE, TRACKER_ALERT_MAIL_SOURCE];

/** The lock one meeting's follow-up send and the drop below share: a send running while the meeting is deleted either finishes first (its mails are then seen and dropped) or
 * waits and finds the meeting gone, so no mail with the text outlives the delete. Held to the end of the transaction. The id is lowercased, as the database writes a uuid, so an upper case id of a command input takes the same lock. */
export async function lockFollowup(ctx: Ctx, meetingId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`meetings.followup:${ctx.orgId}:${meetingId.toLowerCase()}`}, 0))`.execute(ctx.trx);
}

/**
 * Advisory xact lock serializing Dy Action Bundle approvals (`mode = 'read'`, shared) against meeting
 * redaction, deletion, retention shred, unlinking, and republishing (`mode = 'write'`, exclusive).
 * Used instead of `SELECT ... FOR SHARE` on `ludy_meetings.meeting`/`meeting_result` because PostgreSQL
 * applies `CMD_UPDATE` RLS policies to `FOR SHARE` (rejecting published `meeting_result` and non-recorder
 * org readers). Always acquired strictly AFTER `lockFollowup` and BEFORE `meeting`/`task`/`dy_action_bundle`.
 */
export function dyBundleMeetingAdvisoryKey(orgId: string, meetingId: string): string {
  return `meetings.dy_bundle:${orgId.toLowerCase()}:${meetingId.toLowerCase()}`;
}

export async function lockDyBundleMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  mode: 'read' | 'write',
): Promise<void> {
  const key = sql`pg_catalog.hashtextextended(${dyBundleMeetingAdvisoryKey(orgId, meetingId)}, 0)`;
  if (mode === 'write') {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(${key})`.execute(trx);
  } else {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(${key})`.execute(trx);
  }
}

/** Drops the payload and the subject of every follow-up mail and every tracked-word alert mail of the meeting (the recorder can type meeting content into a follow-up subject); answers how many mails were changed (a count for the audit row, never text). */
export async function dropFollowupPayloads(ctx: Ctx, meetingId: string): Promise<number> {
  await lockFollowup(ctx, meetingId);
  const result = await ctx.trx
    .updateTable('ludy_kernel.mail_message')
    .set({ payload: null, subject: null })
    .where('org_id', '=', ctx.orgId)
    .where('source', 'in', MEETING_COPY_MAIL_SOURCES)
    .where('source_id', '=', meetingId)
    .where((eb) => eb.or([eb('payload', 'is not', null), eb('subject', 'is not', null)]))
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

// The statuses of a follow-up mail that has not gone out: it is queued, being sent, or of an unknown outcome (the queue may still try it again). Dropping its payload makes it fail to render rather than send.
const UNSENT_MAIL_STATUSES: readonly MailStatus[] = ['queued', 'sending', 'ambiguous'];

/** How many follow-up mails of the meeting have not gone out and still hold their text: the mails a redaction or a purge is about to turn into render failures (#5945). Counted before the drop, under the same lock,
 * so the person is told that a mail they wrote will not leave (a mail already sent keeps nothing the drop could stop, so it is not counted). */
export async function countUnsentFollowupMails(ctx: Ctx, meetingId: string): Promise<number> {
  await lockFollowup(ctx, meetingId);
  const row = await ctx.trx
    .selectFrom('ludy_kernel.mail_message')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('org_id', '=', ctx.orgId)
    .where('source', '=', FOLLOWUP_MAIL_SOURCE)
    .where('source_id', '=', meetingId)
    .where('status', 'in', [...UNSENT_MAIL_STATUSES])
    .where((eb) => eb.or([eb('payload', 'is not', null), eb('subject', 'is not', null)]))
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}
