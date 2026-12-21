// SPDX-License-Identifier: AGPL-3.0-only
// The place of a meeting (#5013, refs #3162): one line the recorder sets once, printed on the biên bản ("Địa điểm"). An ordinary command of the recorder, the way a rename is: the recorder
// only (the table's UPDATE policy admits the recorder alone too), cleaned the way a title is (control, bidi, zero-width and separator characters out, spaces folded, one line) and kept to 1 to
// 200 characters (code points, as the database counts them); text that is empty once cleaned, or null, clears the place. Readers see it where they see the title (the meeting's own read). It is never given to a model (no Vy feature
// reads it) and the audit row holds the meeting's id only: never the old or the new place.
import { MEETING_PLACE_MAX, cleanTemplateText, zMeetingPlaceSet, zMeetingSetPlace } from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { dayText, vnDay } from './retention.ts';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

export const meetingSetPlace = defineCommand({
  name: 'meetings.meeting.set_place',
  input: zMeetingSetPlace,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can set its place');
    }
    const cleaned = input.place === null ? '' : cleanTemplateText(input.place).normalize('NFC');
    if ([...cleaned].length > MEETING_PLACE_MAX) throw new DomainError('MEETING_PLACE_TOO_LONG', 422, 'A meeting place holds at most 200 characters');
    const place = cleaned === '' ? null : cleaned;
    // Hold the meeting row after the recorder check (UPDATE policy admits the recorder alone) so concurrent redactions (#6039), erasures, expiries, or recorder transfers serialize cleanly with basedOn (#6054, #11210).
    // Compare UTC timestamps with full PostgreSQL microsecond precision (matching meetings.meeting.get's updatedAt) so two writes inside the same millisecond cannot collide.
    const held = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select([
        'id',
        'recorder_user_id',
        sql<string | null>`text_retention_date::text`.as('text_day'),
        sql<string>`pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('updated_at_iso'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!held) {
      const readable = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
      if (readable.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
        throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can set its place');
      }
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    if (held.text_day !== null && dayText(held.text_day) <= vnDay(now)) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    if (held.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can set its place');
    }
    if (input.basedOn !== undefined && held.updated_at_iso !== input.basedOn) {
      throw new DomainError('PLACE_STALE', 409, 'The meeting changed since you opened it; reload the page before saving the place');
    }
    await ctx.trx
      .updateTable('ludy_meetings.meeting')
      .set({ place, updated_at: sql<Date>`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .execute();
    ctx.audit({ meetingId: input.meetingId });
    return zMeetingPlaceSet.parse({ meetingId: input.meetingId, place });
  },
});

export const placeCommands = [meetingSetPlace];
