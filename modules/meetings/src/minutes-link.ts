// SPDX-License-Identifier: AGPL-3.0-only
// The link to the PUBLISHED minutes of a meeting for people outside the org (#4822, owner decision 2026-11-25; plan docs/plan/meetings.md). The recorder of a meeting with published minutes makes a
// link, copies it once, and can revoke it; the link opens a read-only page (POST /api/minutes/view, the app's /-/minutes) with the published summary, decisions and action items, never the transcript,
// the recording, the chapters or a draft, for at most 30 days. The token is 32 random bytes shown once and kept only as a SHA-256 hash; the link goes with its meeting and with the org setting.
//   meetings.minutes_link.create   (the recorder; R2, it hands a way in to people outside) refuses while the org setting is off, a meeting with no published minutes and a meeting that already has 10 live links.
//   meetings.minutes_link.revoke   (the recorder, or an owner or admin) once, in the revoker's name; a second time is the same answer.
//   meetings.minutes_link.list     (the recorder) the links of the meeting with their state and how often each was opened, never a token.
//   meetings.minutes_link.org_list (owner or admin) all live links across the org; unreadable meetings return null title and canOpenMeeting=false under RLS.
//   meetings.minutes_link.switch.get / .set   the org setting "Chia sẻ biên bản ra ngoài", off by default; every member reads it, an owner or admin changes it (a guard trigger holds every other writer).
// The audit rows hold ids only. No AI part: a person decides what to share and with whom, and the core works with AI off.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  MINUTES_LINKS_MAX,
  MINUTES_LINK_DAYS,
  MINUTES_PAGE_PATH,
  ORG_MINUTES_LINKS_MAX,
  zMinutesLinkCreate,
  zMinutesLinkList,
  zMinutesLinkRevoke,
  zMinutesLinkSwitch,
  zMinutesLinkSwitchGet,
  zOrgMinutesLinkList,
  zOrgMinutesLinkListInput,
  type MinutesLinkCreated,
  type MinutesLinkItems,
  type MinutesLinkRevoked,
  type MinutesLinkSwitch,
  type OrgMinutesLinkItem,
  type OrgMinutesLinkList,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { dayText, vnDay } from './retention.ts';
import { cleanName } from './speaker.ts';
import { clockNow, lockMeeting, stripUnsafeUnicode } from './transcript.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const DAY_MS = 86_400_000;
// The table's CHECK allows a link 30 days from its making; a minute less leaves room for the clock.
const LIFETIME_MS = MINUTES_LINK_DAYS * DAY_MS - 60_000;
/** The most links of one meeting the list returns: the live ones first, then the newest. */
export const MINUTES_LINK_LIST_MAX = 50;

export const newMinutesToken = (): string => randomBytes(32).toString('base64url');
export const minutesTokenHash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

function userOf(actor: CommandContext['actor']): string {
  if (actor.type !== 'user' || !actor.userId) throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

// UUIDs compare without case; a missing id matches nobody.
function sameId(a: string | null | undefined, b: string): boolean {
  return typeof a === 'string' && a !== '' && a.toLowerCase() === b.toLowerCase();
}

// Whether the meeting's text period has ended on the Vietnam day `today`. A stored day that is not a calendar day counts as ended, so nothing is shared on a date nobody can read.
function textEnded(textDay: string | null, today: string): boolean {
  if (textDay === null) return false;
  try {
    return dayText(textDay) <= today;
  } catch {
    return true;
  }
}

function instantMs(raw: unknown): number {
  if (raw instanceof Date) return raw.getTime();
  return typeof raw === 'string' && raw.trim() !== '' ? new Date(raw).getTime() : Number.NaN;
}

// A stored instant as ISO text, or null when it is not one (one bad row must not fail the whole list).
function isoOrNull(raw: unknown): string | null {
  const at = new Date(instantMs(raw));
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
}

// A count read from the database (a bigint arrives as text), or null when it is not a number.
function countOf(raw: unknown): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'bigint' && (typeof raw !== 'string' || raw.trim() === '')) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function viewsOf(raw: unknown): number {
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(countOf(raw) ?? 0)));
}

/** Whether the org lets minutes be shared with people outside; false for an org whose row cannot be read. */
export async function readMinutesLinkSwitch(trx: QueryContext['trx'], orgId: string): Promise<boolean> {
  const row = await trx.selectFrom('ludy_kernel.tenant').select(['meeting_minutes_link']).where('org_id', '=', orgId).executeTakeFirst();
  return row?.meeting_minutes_link === true;
}

export const meetingMinutesLinkSwitchGet = defineQuery({
  name: 'meetings.minutes_link.switch.get',
  input: zMinutesLinkSwitchGet,
  access: WRITERS,
  handler: async (ctx): Promise<MinutesLinkSwitch> => ({ enabled: await readMinutesLinkSwitch(ctx.trx, ctx.orgId) }),
});

// Only an owner or admin. Turning it off does not delete a link, but no link opens while it is off (the page's database check reads it) and none can be made. The audit row holds the two values.
export const meetingMinutesLinkSwitchSet = defineCommand({
  name: 'meetings.minutes_link.switch.set',
  input: zMinutesLinkSwitch,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input): Promise<MinutesLinkSwitch> => {
    userOf(ctx.actor);
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['meeting_minutes_link'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();
    const previous = tenant?.meeting_minutes_link === true;
    await ctx.trx.updateTable('ludy_kernel.tenant').set({ meeting_minutes_link: input.enabled }).where('org_id', '=', ctx.orgId).execute();
    ctx.audit({ enabled: input.enabled, previous });
    return { enabled: input.enabled };
  },
});

export const meetingMinutesLinkCreate = defineCommand({
  name: 'meetings.minutes_link.create',
  input: zMinutesLinkCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  // The answer holds the token, which is shown once and kept nowhere: never stored with an idempotency key.
  noIdempotency: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MinutesLinkCreated> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const today = vnDay(now);
    // Hold the meeting row before reading switch, meeting state, retention, published minutes, or live link count
    // so concurrent delete, republish, or retention expiry cannot race link creation.
    // Because UPDATE RLS on ludy_meetings.meeting admits only the recorder, FOR NO KEY UPDATE returns 0 rows for a
    // non-recorder reader; fall back to a read check to preserve 403 FORBIDDEN for live readers.
    try {
      await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
        const readable = await ctx.trx
          .selectFrom('ludy_meetings.meeting')
          .select(['recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.meetingId)
          .executeTakeFirst();
        if (readable && !textEnded(readable.text_day, today) && !sameId(readable.recorder_user_id, userId)) {
          throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới tạo được liên kết biên bản');
        }
      }
      throw error;
    }
    if (!(await readMinutesLinkSwitch(ctx.trx, ctx.orgId))) throw new DomainError('MINUTES_LINK_OFF', 409, 'Tổ chức chưa bật chia sẻ biên bản ra ngoài');
    const meeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!meeting || textEnded(meeting.text_day, today)) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    if (!sameId(meeting.recorder_user_id, userId)) throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới tạo được liên kết biên bản');
    const published = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'published')
      .executeTakeFirst();
    if (!published) throw new DomainError('MINUTES_NOT_PUBLISHED', 409, 'Cuộc họp này chưa có biên bản đã xuất bản để chia sẻ');
    const live = await ctx.trx
      .selectFrom('ludy_meetings.minutes_link')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirstOrThrow();
    // A count that cannot be read makes no link.
    const liveCount = countOf(live.n);
    if (liveCount === null || liveCount >= MINUTES_LINKS_MAX) throw new DomainError('MINUTES_LINK_LIMIT', 409, `Cuộc họp này đã có ${MINUTES_LINKS_MAX} liên kết còn hạn; hãy thu hồi bớt`);
    const token = newMinutesToken();
    const expires = new Date(now.getTime() + LIFETIME_MS);
    const row = await ctx.trx
      .insertInto('ludy_meetings.minutes_link')
      .values({ org_id: ctx.orgId, meeting_id: input.meetingId, token_sha256: minutesTokenHash(token), expires_at: expires, created_by: userId, created_at: now })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ meetingId: input.meetingId, linkId: row.id });
    return { linkId: row.id, token, expiresAt: expires.toISOString(), path: `${MINUTES_PAGE_PATH}#${token}` };
  },
});

// The recorder, or an owner or admin (who may have to kill a link a member made). A link of another meeting is not found.
export const meetingMinutesLinkRevoke = defineCommand({
  name: 'meetings.minutes_link.revoke',
  input: zMinutesLinkRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MinutesLinkRevoked> => {
    const userId = userOf(ctx.actor);
    const link = await ctx.trx
      .selectFrom('ludy_meetings.minutes_link')
      .select(['id', 'revoked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.linkId)
      .where('meeting_id', '=', input.meetingId)
      .forUpdate()
      .executeTakeFirst();
    if (!link) throw new DomainError('MINUTES_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết này');
    const meeting = await ctx.trx.selectFrom('ludy_meetings.meeting').select('recorder_user_id').where('org_id', '=', ctx.orgId).where('id', '=', input.meetingId).executeTakeFirst();
    if (!sameId(meeting?.recorder_user_id, userId)) {
      const member = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('role').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).executeTakeFirst();
      if (member?.role !== 'owner' && member?.role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp, chủ sở hữu hoặc quản trị viên mới thu hồi được liên kết này');
    }
    // Revoking twice is the same answer; only the first writes.
    if (link.revoked_at === null) {
      const result = await ctx.trx
        .updateTable('ludy_meetings.minutes_link')
        .set({ revoked_at: clockNow(ctx), revoked_by: userId })
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('id', '=', link.id)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      // Two revokes at once serialize on the row lock above; only the one that writes is audited.
      if (Number(result.numUpdatedRows) > 0) ctx.audit({ meetingId: input.meetingId, linkId: link.id });
    }
    return { linkId: link.id, revoked: true };
  },
});

// The recorder's list of a meeting's links, and an owner's or admin's (to end a link whose recorder left). Another reader of the meeting gets 403, not an empty list that would hide a link.
export const meetingMinutesLinkList = defineQuery({
  name: 'meetings.minutes_link.list',
  input: zMinutesLinkList,
  access: WRITERS,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MinutesLinkItems> => {
    const userId = userOf(ctx.actor);
    const enabled = await readMinutesLinkSwitch(ctx.trx, ctx.orgId);
    // The meeting row may be hidden from an owner or admin who is not a reader of it, so it is read as plain data (like revoke) and an owner or admin is judged by their role.
    const meeting = await ctx.trx.selectFrom('ludy_meetings.meeting').select('recorder_user_id').where('org_id', '=', ctx.orgId).where('id', '=', input.meetingId).executeTakeFirst();
    if (!sameId(meeting?.recorder_user_id, userId)) {
      // An owner or admin sees the links too, so they can end one (the recorder may have left the org).
      const member = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('role').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).executeTakeFirst();
      if (member?.role !== 'owner' && member?.role !== 'admin') {
        if (!meeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp này');
        throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp, chủ sở hữu hoặc quản trị viên mới xem được các liên kết biên bản');
      }
    }
    const now = clockNow(ctx);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.minutes_link')
      .select(['id', 'created_at', 'expires_at', 'revoked_at', 'views', 'first_viewed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .orderBy(sql`CASE WHEN revoked_at IS NULL AND expires_at > ${now}::timestamptz THEN 0 ELSE 1 END`, 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(MINUTES_LINK_LIST_MAX)
      .execute();
    const nowMs = now.getTime();
    return {
      enabled,
      items: rows.map((r) => ({
        id: r.id,
        // An expiry that cannot be read stays `live`, so the recorder can still revoke the link.
        state: r.revoked_at !== null ? ('revoked' as const) : instantMs(r.expires_at) <= nowMs ? ('expired' as const) : ('live' as const),
        createdAt: isoOrNull(r.created_at) ?? '',
        expiresAt: isoOrNull(r.expires_at) ?? '',
        revokedAt: isoOrNull(r.revoked_at),
        views: viewsOf(r.views),
        firstViewedAt: isoOrNull(r.first_viewed_at),
      })),
    };
  },
});

export const meetingMinutesLinkOrgList = defineQuery({
  name: 'meetings.minutes_link.org_list',
  input: zOrgMinutesLinkListInput,
  access: ['owner', 'admin'],
  sensitive: true,
  handler: async (ctx): Promise<OrgMinutesLinkList> => {
    const userId = userOf(ctx.actor);
    const member = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('role').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).executeTakeFirst();
    if (member?.role !== 'owner' && member?.role !== 'admin') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được danh sách liên kết toàn tổ chức');
    }
    const now = clockNow(ctx);
    const today = vnDay(now);
    // LEFT JOIN under ludy_tenant RLS hides unreadable attendees-only meetings (m.* becomes NULL) without any SECURITY DEFINER bypass.
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.minutes_link as l')
      .leftJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select([
        'l.id',
        'l.meeting_id',
        'l.created_by',
        'l.created_at',
        'l.expires_at',
        'l.views',
        'l.first_viewed_at',
        'm.id as readable_meeting_id',
        'm.title as meeting_title',
        sql<string | null>`m.text_retention_date::text`.as('meeting_text_day'),
      ])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.revoked_at', 'is', null)
      .where('l.expires_at', '>', now)
      .orderBy('l.created_at', 'desc')
      .orderBy('l.id', 'desc')
      .limit(ORG_MINUTES_LINKS_MAX)
      .execute();
    const creatorIds = [...new Set(rows.map((r) => r.created_by.toLowerCase()))];
    const names = new Map<string, string>();
    if (creatorIds.length > 0) {
      const { rows: profiles } = await sql<{ user_id: string; display_name: string | null }>`
        SELECT user_id, display_name FROM ludy_kernel.member_profiles(${creatorIds}::uuid[])
      `.execute(ctx.trx);
      for (const p of profiles) {
        const name = cleanName(p.display_name);
        if (name !== '') names.set(p.user_id.toLowerCase(), name);
      }
    }
    const items: OrgMinutesLinkItem[] = rows.map((r) => {
      const readable = r.readable_meeting_id !== null && r.meeting_title !== null && !textEnded(r.meeting_text_day, today);
      // A title with nothing visible shows as dots: null would tell an owner who may open the meeting that it is private.
      const title = readable ? stripUnsafeUnicode(r.meeting_title ?? '') || '...' : null;
      return {
        id: r.id,
        meetingId: r.meeting_id,
        meetingTitle: title,
        canOpenMeeting: readable,
        createdByName: names.get(r.created_by.toLowerCase()) ?? null,
        createdAt: isoOrNull(r.created_at) ?? '',
        expiresAt: isoOrNull(r.expires_at) ?? '',
        views: readable ? viewsOf(r.views) : null,
        firstViewedAt: readable ? isoOrNull(r.first_viewed_at) : null,
      };
    });
    return zOrgMinutesLinkList.parse({ items });
  },
});

export const minutesLinkCommands = [meetingMinutesLinkSwitchSet, meetingMinutesLinkCreate, meetingMinutesLinkRevoke];
export const minutesLinkQueries = [meetingMinutesLinkSwitchGet, meetingMinutesLinkList, meetingMinutesLinkOrgList];
