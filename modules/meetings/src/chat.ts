// SPDX-License-Identifier: AGPL-3.0-only
// Approved minutes posted to a Slack or Microsoft Teams channel (Meetings B4, #3168, plan docs/plan/meetings-integrations.md section 5.2), by a worker job like the minutes webhook's (A6). The org's
// channels are rows an owner or admin saves (the webhook address itself is sealed by the API route and kept in a definer-only table; the API never reads it back). The recorder of a meeting with a
// published result reads the exact message, picks a channel and presses "Gửi":
//   meetings.chat.preview   (the recorder; sensitive: it reads the published text) the message as it would go, the key of the facts it was built from, the channels and where this recorder's earlier posts of
//                           this meeting stand.
//   meetings.chat.post      (the recorder; R2, it is the click that sends) rebuilds the message from the PUBLISHED result at this moment, refuses it when the recorder read another version (STALE_CHAT),
//                           checks the tick for a repeat, the one post at a time and the day's limit, and QUEUES the post: the row (ids, hashes, never text) and its message, in the recorder's own transaction
//                           (the system context cannot read meetings). Nothing leaves in this request.
//   meetings.chat.status    (the recorder) how their newest post to a channel stands, for the dialog to poll: a state and a fixed code.
// The worker's side, all of the system actor (apps/kernel meeting-chat-job.ts, meeting-chat-sweep.ts, credential-reseal.ts): meetings.chat.delivery reads a queued post (the message), meetings.chat.target the
// sealed address of its channel (only while the channel stands), meetings.chat.queued notes a hand-over, meetings.chat.record records an outcome and DELETES the message, meetings.chat.reseal reseals an
// address after a credential key rotation. The log (ludy_meetings.chat_post) holds ids, a state, the status, a code, an attempt count and hashes, never the text. No model is involved.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  CHAT_CHANNELS_MAX,
  CHAT_LABEL_MAX,
  CHAT_POSTS_PER_MEETING_PER_DAY,
  buildChatMessage,
  chatMessageCanonical,
  chatMessageTooLong,
  zChatChannelList,
  zChatChannelRemove,
  zChatChannelRemoved,
  zChatChannelSave,
  zChatChannelSaved,
  zChatEmpty,
  zChatPostCommand,
  zChatPostRef,
  zChatPreview,
  zChatPosted,
  zChatRecord,
  zChatReseal,
  zChatStatus,
  zChatStatusInput,
  zChatTarget,
  zChatTargetInput,
  zMeetingRef,
  type ChatBody,
  type ChatChannelList,
  type ChatChannelSaved,
  type ChatDeliveryRow,
  type ChatMessage,
  type ChatPreview,
  type ChatPreviewChannel,
  type ChatPosted,
  type ChatStatus,
  type ChatTarget,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, sha256Hex, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockFollowup } from './followup-erase.ts';
import { publishedFacts } from './followup.ts';
import { dayText, vnDay } from './retention.ts';
import { lockMeeting } from './transcript.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
type Trx = QueryContext['trx'];

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00.000Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const INLINE_BREAK_WS_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
// Strip Unicode control (\p{Cc}), format/bidi/zero-width (\p{Cf}), tag chars (U+E0000..U+E007F), and U+034F (CGJ, kept outside [...] for lint).
const UNSAFE_LABEL_RE = /(?:[\p{Cc}\p{Cf}\u{e0000}-\u{e007f}]|\u034f)+/gu;

export const CHAT_CHANNEL_LOCK_PREFIX = 'meetings.chat_channel';
export const CHAT_POST_LOCK_PREFIX = 'meetings.chat';

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can post its minutes');
const staleChat = () => new DomainError('STALE_CHAT', 409, 'Biên bản của cuộc họp đã thay đổi từ lúc bạn mở hộp gửi; hãy mở lại để xem nội dung mới');
const systemOnly = (ctx: { actor: { type: string } }, what: string) => {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, `Only a system actor may ${what}`);
};

function isValidClockDate(value: Date): boolean {
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext (`ctx.now`) and QueryContext (`new Date()` fallback). */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidClockDate(ctx.now) ? ctx.now : new Date();
}

/** Canonical lowercase UUID normalizer preventing uppercase/mixed-case bypasses on string comparisons and return values. */
export function normalizeUuid(id: string): string {
  return id.trim().toLowerCase();
}

/** Require a direct authenticated user actor, rejecting system/agent actors and delegated MCP grants. */
export function directUserOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  const userId = typeof actor.userId === 'string' ? actor.userId.trim() : '';
  if (userId === '') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  return normalizeUuid(userId);
}

/**
 * Strips lone surrogates, control/format/bidi/zero-width/line-separator characters, collapses inline whitespace,
 * normalizes Vietnamese text to NFC, and rejects empty/invisible-only or over-limit labels with INVALID (422).
 */
export function normalizeChannelLabel(raw: string): string {
  const cleaned = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(INLINE_BREAK_WS_RE, ' ')
    .replace(UNSAFE_LABEL_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '') {
    throw new DomainError('INVALID', 422, 'Tên kênh nhận biên bản không được để trống');
  }
  if (Array.from(cleaned).length > CHAT_LABEL_MAX) {
    throw new DomainError('INVALID', 422, `Tên kênh nhận biên bản tối đa ${CHAT_LABEL_MAX} ký tự`);
  }
  return cleaned;
}

function clampNonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

function toIsoTimestamp(raw: unknown): string | null {
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }
  return null;
}

/** Canonical case-folded advisory lock key serializing org-scoped chat channel mutations. */
export function chatChannelLockKey(orgId: string): string {
  return `${CHAT_CHANNEL_LOCK_PREFIX}:${orgId.trim().toLowerCase()}`;
}

async function lockChatChannels(trx: Trx, orgId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${chatChannelLockKey(orgId)}, 0))`.execute(trx);
}

/** Canonical case-folded advisory lock key serializing per-meeting chat posts. */
export function chatPostLockKey(orgId: string, meetingId: string): string {
  return `${CHAT_POST_LOCK_PREFIX}:${orgId.trim().toLowerCase()}:${meetingId.trim().toLowerCase()}`;
}

// One post per meeting at a time, and the day's count read under the same lock, so two clicks cannot both pass the limit or both queue. Held to the end of the transaction.
async function lockChat(ctx: { trx: Trx; orgId: string }, meetingId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${chatPostLockKey(ctx.orgId, meetingId)}, 0))`.execute(ctx.trx);
}

// Loads meeting metadata under caller RLS without row locks, failing closed with 404 MEETING_NOT_FOUND
// when unreadable, deleted, or past its text retention date relative to `now`.
async function openChatMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined },
  meetingId: string,
  now = clockNow(ctx),
): Promise<{ id: string; recorder_user_id: string }> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return { id: meeting.id, recorder_user_id: meeting.recorder_user_id };
}

async function lockMeetingForRecorder(ctx: CommandContext, meetingId: string, userId: string, now: Date): Promise<void> {
  try {
    await lockMeeting(ctx.trx, ctx.orgId, meetingId);
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
      // FOR NO KEY UPDATE evaluates meeting_update RLS (recorder_user_id = ctx_user_id()).
      // Re-read unlocked to distinguish a concurrent recorder transfer (403) from deletion or expiry (404).
      const readable = await openChatMeeting(ctx, meetingId, now);
      if (normalizeUuid(readable.recorder_user_id) !== userId) throw recorderOnly();
    }
    throw error;
  }
}

// The message and the key of the facts it was built from. The key digests the published result (its id and time, so a result shared again or unpublished is a different key) with the title and the
// language and day the message states.
async function messageOf(trx: Trx, orgId: string, meetingId: string): Promise<{ message: ChatMessage; key: string }> {
  const published = await publishedFacts(trx, orgId, meetingId);
  const row = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['title', 'language', 'started_at', 'created_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!row) throw notFound();
  const lang = row.language === 'en' ? 'en' : 'vi';
  const day = vnDay(row.started_at ?? row.created_at);
  const message = buildChatMessage({ lang, title: row.title, day, facts: published.facts });
  return { message, key: sha256Hex(JSON.stringify([published.key, message.title, message.lang, message.day])) };
}

export const chatTextHash = (message: ChatMessage): string => sha256Hex(chatMessageCanonical(message));

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------
export const chatChannels = defineQuery({
  name: 'meetings.chat.channels',
  input: zChatEmpty,
  access: EDITORS,
  handler: async (ctx): Promise<ChatChannelList> => {
    directUserOf(ctx.actor);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.chat_channel')
      .select(['id', 'kind', 'label', 'host', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(CHAT_CHANNELS_MAX)
      .execute();
    return zChatChannelList.parse({
      channels: rows.map((r) => ({
        id: normalizeUuid(r.id),
        kind: r.kind,
        label: r.label,
        host: r.host,
        createdAt: toIsoTimestamp(r.created_at) ?? '',
      })),
    });
  },
});

// Saves a channel, or a new address for one. It receives the SEALED address (the route checked it and sealed it for the binding org, 'meeting-chat', this id); the address itself never gets here.
export const chatChannelSave = defineCommand({
  name: 'meetings.chat.channel_save',
  input: zChatChannelSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ChatChannelSaved> => {
    const userId = directUserOf(ctx.actor);
    const channelId = normalizeUuid(input.id);
    const label = normalizeChannelLabel(input.label);
    const now = clockNow(ctx);
    // Serialize channel saves/removals per org so concurrent inserts cannot exceed CHAT_CHANNELS_MAX or collide on duplicate IDs.
    await lockChatChannels(ctx.trx, ctx.orgId);
    const existing = await ctx.trx
      .selectFrom('ludy_meetings.chat_channel')
      .select(['id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', channelId)
      .forUpdate()
      .executeTakeFirst();
    if (existing && existing.kind !== input.kind) throw new DomainError('CHAT_KIND_FIXED', 409, 'Không đổi được loại kênh; hãy thêm một kênh mới');
    if (!existing) {
      const count = await ctx.trx
        .selectFrom('ludy_meetings.chat_channel')
        .select(sql<string>`count(*)::text`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow();
      if (clampNonNegativeInt(count.n) >= CHAT_CHANNELS_MAX) throw new DomainError('CHAT_CHANNELS_LIMIT', 422, `Tối đa ${CHAT_CHANNELS_MAX} kênh nhận biên bản`);
      await ctx.trx
        .insertInto('ludy_meetings.chat_channel')
        .values({ org_id: ctx.orgId, id: channelId, kind: input.kind, label, host: input.host, created_by: userId, created_at: now, updated_at: now })
        .execute();
    } else {
      await ctx.trx
        .updateTable('ludy_meetings.chat_channel')
        .set({ label, host: input.host, created_by: userId, updated_at: now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', channelId)
        .execute();
    }
    try {
      await sql`SELECT ludy_meetings.chat_target_put(${channelId}::uuid, ${input.keyId}, pg_catalog.decode(${input.envelope}, 'base64'))`.execute(ctx.trx);
    } catch (error) {
      if (error instanceof Error && /CREDENTIAL_FORBIDDEN/.test(error.message)) throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới thêm được kênh nhận biên bản');
      throw error;
    }
    // Ids and the kind: no address, no label.
    ctx.audit({ channelId, kind: input.kind, created: !existing });
    return zChatChannelSaved.parse({ id: channelId, kind: input.kind, label, host: input.host });
  },
});

// Removing a channel removes its sealed address, its queued posts (and their messages) and the log of posts to it (the rows cascade). What was already posted stays in the channel: a webhook cannot
// recall it.
export const chatChannelRemove = defineCommand({
  name: 'meetings.chat.channel_remove',
  input: zChatChannelRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    directUserOf(ctx.actor);
    const channelId = normalizeUuid(input.id);
    await lockChatChannels(ctx.trx, ctx.orgId);
    const removed = await ctx.trx.deleteFrom('ludy_meetings.chat_channel').where('org_id', '=', ctx.orgId).where('id', '=', channelId).returning('id').execute();
    if (removed.length === 0) throw new DomainError('CHAT_CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh này');
    ctx.audit({ channelId });
    return zChatChannelRemoved.parse({ id: channelId });
  },
});

// ---------------------------------------------------------------------------
// The dialog and the click
// ---------------------------------------------------------------------------
export interface ChannelPostSummaryRow {
  channel_id: string;
  state: string;
  created_at: Date | string;
  needs_tick: boolean;
}

export interface ChannelPostSummary {
  last: ChatPreviewChannel['last'];
  lastAt: string | null;
  needsTick: boolean;
}

/** Maps a stored chat_post state to the preview channel summary state (queued -> busy, dropped -> failed). */
export function previewLastOfState(state: string): ChatPreviewChannel['last'] {
  if (state === 'queued') return 'busy';
  if (state === 'dropped') return 'failed';
  if (state === 'sent' || state === 'ambiguous' || state === 'failed') return state;
  return 'failed';
}

/** Indexes bounded SQL per-channel summary rows by canonical lowercase channel UUID. */
export function buildChannelSummaryMap(rows: readonly ChannelPostSummaryRow[]): Map<string, ChannelPostSummary> {
  const byChannel = new Map<string, ChannelPostSummary>();
  for (const row of rows) {
    const channelId = normalizeUuid(row.channel_id);
    if (byChannel.has(channelId)) continue;
    byChannel.set(channelId, {
      last: previewLastOfState(row.state),
      lastAt: toIsoTimestamp(row.created_at),
      needsTick: row.needs_tick === true,
    });
  }
  return byChannel;
}

// Bounded per-channel summary for this recorder's meeting posts: newest post via DISTINCT ON (channel_id) and whether any post reached the channel (sent or ambiguous).
async function channelSummariesOf(
  trx: Trx,
  orgId: string,
  meetingId: string,
  userId: string,
  channelIds: readonly string[],
): Promise<Map<string, ChannelPostSummary>> {
  if (channelIds.length === 0) return new Map();
  const boundedIds = [...new Set(channelIds.map(normalizeUuid))].slice(0, CHAT_CHANNELS_MAX);
  const { rows } = await sql<ChannelPostSummaryRow>`
    WITH latest AS (
      SELECT DISTINCT ON (channel_id)
        channel_id,
        state,
        created_at
      FROM ludy_meetings.chat_post
      WHERE org_id = ${orgId}::uuid
        AND meeting_id = ${meetingId}::uuid
        AND user_id = ${userId}::uuid
        AND channel_id = ANY(${sql.val(boundedIds)}::uuid[])
      ORDER BY channel_id, created_at DESC, id DESC
    ),
    reached AS (
      SELECT DISTINCT channel_id
      FROM ludy_meetings.chat_post
      WHERE org_id = ${orgId}::uuid
        AND meeting_id = ${meetingId}::uuid
        AND user_id = ${userId}::uuid
        AND channel_id = ANY(${sql.val(boundedIds)}::uuid[])
        AND state IN ('sent', 'ambiguous')
    )
    SELECT
      l.channel_id,
      l.state,
      l.created_at,
      (r.channel_id IS NOT NULL) AS needs_tick
    FROM latest l
    LEFT JOIN reached r ON r.channel_id = l.channel_id
    LIMIT ${CHAT_CHANNELS_MAX}
  `.execute(trx);
  return buildChannelSummaryMap(rows);
}

// Channel-scoped aggregate counts for chatPost: queued rows (busy gate) and sent/ambiguous rows (repeat-confirmation gate).
async function channelPostCounts(
  trx: Trx,
  orgId: string,
  meetingId: string,
  channelId: string,
  userId: string,
): Promise<{ queued: number; reached: number }> {
  const row = await trx
    .selectFrom('ludy_meetings.chat_post')
    .select([
      sql<string>`count(*) filter (where state = 'queued')::text`.as('queued'),
      sql<string>`count(*) filter (where state in ('sent', 'ambiguous'))::text`.as('reached'),
    ])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('channel_id', '=', channelId)
    .where('user_id', '=', userId)
    .executeTakeFirstOrThrow();
  return { queued: clampNonNegativeInt(row.queued), reached: clampNonNegativeInt(row.reached) };
}

async function postsLast24h(trx: Trx, orgId: string, meetingId: string, userId: string, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - DAY_MS);
  const row = await trx
    .selectFrom('ludy_meetings.chat_post')
    .select(sql<string>`count(*)::text`.as('n'))
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('user_id', '=', userId)
    .where('state', 'in', ['queued', 'sent', 'ambiguous'])
    .where('created_at', '>', cutoff)
    .executeTakeFirstOrThrow();
  return clampNonNegativeInt(row.n);
}

export const chatPreview = defineQuery({
  name: 'meetings.chat.preview',
  input: zMeetingRef,
  access: EDITORS,
  // The message is the meeting's text, so a read of it leaves an audit row naming the meeting.
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: normalizeUuid(input.meetingId) }),
  handler: async (ctx, input): Promise<ChatPreview> => {
    const userId = directUserOf(ctx.actor);
    const meetingId = normalizeUuid(input.meetingId);
    const now = clockNow(ctx);
    const meeting = await openChatMeeting(ctx, meetingId, now);
    if (normalizeUuid(meeting.recorder_user_id) !== userId) throw recorderOnly();
    const { message, key } = await messageOf(ctx.trx, ctx.orgId, meetingId);
    const channels = await ctx.trx
      .selectFrom('ludy_meetings.chat_channel')
      .select(['id', 'kind', 'label', 'host'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(CHAT_CHANNELS_MAX)
      .execute();
    const summaries = await channelSummariesOf(
      ctx.trx,
      ctx.orgId,
      meetingId,
      userId,
      channels.map((c) => normalizeUuid(c.id)),
    );
    const usedLast24h = await postsLast24h(ctx.trx, ctx.orgId, meetingId, userId, now);
    return zChatPreview.parse({
      meetingId,
      factsKey: key,
      message,
      tooLong: chatMessageTooLong(message),
      // The route puts the address in (it holds the app's URL); the module has none.
      link: null,
      channels: channels.map((c): ChatPreviewChannel => {
        const channelId = normalizeUuid(c.id);
        const summary = summaries.get(channelId);
        return {
          id: channelId,
          kind: c.kind as ChatPreviewChannel['kind'],
          label: c.label,
          host: c.host,
          last: summary ? summary.last : 'none',
          lastAt: summary ? summary.lastAt : null,
          needsTick: summary ? summary.needsTick : false,
        };
      }),
      postsLeft: Math.max(0, CHAT_POSTS_PER_MEETING_PER_DAY - usedLast24h),
    });
  },
});

// The click. The route has the key of what the recorder read; this rebuilds the message from the published result itself and agrees only to the same version. The post and its message are stored in this
// transaction; the worker's job sends them.
export const chatPost = defineCommand({
  name: 'meetings.chat.post',
  input: zChatPostCommand,
  // It queues a message to a channel outside Ludy: an effect outside it (R2), always from the recorder's own click.
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'meetings.meeting', id: normalizeUuid(input.meetingId) }),
  handler: async (ctx: CommandContext, input): Promise<ChatPosted> => {
    const userId = directUserOf(ctx.actor);
    const meetingId = normalizeUuid(input.meetingId);
    const channelId = normalizeUuid(input.channelId);
    const now = clockNow(ctx);
    const preMeeting = await openChatMeeting(ctx, meetingId, now);
    if (normalizeUuid(preMeeting.recorder_user_id) !== userId) throw recorderOnly();
    // The locks of the follow-up send (#5923), in the same order: the follow-up lock a redaction takes (it drops what is queued under it), then the meeting row, so a redaction running at the same moment has
    // committed before the facts are read below (a changed text is refused as STALE_CHAT) and its drop has seen every post this one makes (#7588). An erasure takes the meeting rows first and only tries the
    // follow-up lock: while a post holds it, the erasure answers the retryable PERSONAL_DATA_BUSY and rolls back, and its retry drops the post the click committed. Either way no committed post outlives the erasure with the old text.
    await lockFollowup(ctx, meetingId);
    await lockMeetingForRecorder(ctx, meetingId, userId, now);
    await lockChat(ctx, meetingId);
    // Re-check retention and recorder ownership after acquiring locks.
    const lockedMeeting = await openChatMeeting(ctx, meetingId, now);
    if (normalizeUuid(lockedMeeting.recorder_user_id) !== userId) throw recorderOnly();
    const { message, key } = await messageOf(ctx.trx, ctx.orgId, meetingId);
    if (key !== input.factsKey) throw staleChat();
    if (chatMessageTooLong(message)) throw new DomainError('CHAT_MESSAGE_TOO_LONG', 422, 'Biên bản quá dài để gửi vào kênh; hãy rút gọn tóm tắt rồi chia sẻ lại');
    // Lock the channel FOR SHARE after lockFollowup -> lockMeeting -> lockChat so a concurrent channel removal waits rather than racing mid-enqueue.
    const channel = await ctx.trx
      .selectFrom('ludy_meetings.chat_channel')
      .select(['kind', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', channelId)
      .forShare()
      .executeTakeFirst();
    if (!channel) throw new DomainError('CHAT_CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh này');
    // The address belongs to the member who saved it: while they are not an owner or admin any more, nothing is posted to it (the database checks again, and also that they are not disabled).
    const saver = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('role').where('org_id', '=', ctx.orgId).where('user_id', '=', channel.created_by).executeTakeFirst();
    if (!saver || (saver.role !== 'owner' && saver.role !== 'admin')) {
      throw new DomainError('CHAT_CHANNEL_OWNER_LEFT', 409, 'Người đã thêm kênh này không còn là chủ sở hữu hoặc quản trị viên; hãy nhờ chủ sở hữu hoặc quản trị viên dán lại địa chỉ');
    }
    if ((await postsLast24h(ctx.trx, ctx.orgId, meetingId, userId, now)) >= CHAT_POSTS_PER_MEETING_PER_DAY) {
      throw new DomainError('CHAT_LIMIT', 429, `Cuộc họp này đã gửi biên bản ${CHAT_POSTS_PER_MEETING_PER_DAY} lần trong 24 giờ qua; hãy thử lại sau`);
    }
    const { queued, reached } = await channelPostCounts(ctx.trx, ctx.orgId, meetingId, channelId, userId);
    if (queued > 0) throw new DomainError('CHAT_POST_BUSY', 409, 'Biên bản đang chờ được gửi vào kênh này; hãy đợi một chút');
    // A post that went, or may have gone (sent, ambiguous), needs the recorder's tick to be repeated; one that failed or was dropped put nothing in the channel.
    if (reached > 0 && !input.confirmRepeat) {
      throw new DomainError('CHAT_ALREADY_POSTED', 409, 'Biên bản này đã được gửi (hoặc có thể đã được gửi) vào kênh này; gửi lại cần xác nhận', undefined, { audit: { repeats: reached } });
    }
    const inserted = await ctx.trx
      .insertInto('ludy_meetings.chat_post')
      .values({ org_id: ctx.orgId, meeting_id: meetingId, channel_id: channelId, user_id: userId, facts_key: key, text_hash: chatTextHash(message) })
      .returning('id')
      .executeTakeFirstOrThrow();
    const postId = normalizeUuid(inserted.id);
    // The message, kept only while the post is queued (the database deletes it when the post settles). The database refuses a body that does not fit, and a channel that no longer stands.
    const body: ChatBody = { ...message, link: input.link };
    try {
      await sql`SELECT ludy_meetings.chat_post_enqueue(${postId}::uuid, ${JSON.stringify(body)}::jsonb)`.execute(ctx.trx);
    } catch (error) {
      if (error instanceof Error && /CHAT_POST_NOT_FOUND/.test(error.message)) throw new DomainError('CHAT_CHANNEL_OWNER_LEFT', 409, 'Người đã thêm kênh này không còn là chủ sở hữu hoặc quản trị viên; hãy nhờ chủ sở hữu hoặc quản trị viên dán lại địa chỉ');
      throw error;
    }
    // Ids and counts: no word of the message, no address.
    ctx.audit({ meetingId, channelId, postId, kind: channel.kind, repeated: reached });
    return zChatPosted.parse({ postId, state: 'queued' });
  },
});

// How the recorder's newest post of this meeting to a channel stands (a state and a fixed code), for the dialog to poll after the click. Not sensitive: no text.
export const chatStatus = defineQuery({
  name: 'meetings.chat.status',
  input: zChatStatusInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<ChatStatus> => {
    const userId = directUserOf(ctx.actor);
    const meetingId = normalizeUuid(input.meetingId);
    const channelId = normalizeUuid(input.channelId);
    const now = clockNow(ctx);
    const meeting = await openChatMeeting(ctx, meetingId, now);
    if (normalizeUuid(meeting.recorder_user_id) !== userId) throw recorderOnly();
    const row = await ctx.trx
      .selectFrom('ludy_meetings.chat_post')
      .select(['state', 'code', 'http_status', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .where('channel_id', '=', channelId)
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return zChatStatus.parse(
      row ? { state: row.state, code: row.code, httpStatus: row.http_status, at: toIsoTimestamp(row.created_at) } : { state: 'none', code: null, httpStatus: null, at: null },
    );
  },
});

// ---------------------------------------------------------------------------
// The worker's side (the system actor)
// ---------------------------------------------------------------------------
// A queued post for the job that sends it: the kind of its channel, its state and its message. The owner's exception of 2026-11-15 names the function behind this (chat_post_get).
export const chatDelivery = defineQuery({
  name: 'meetings.chat.delivery',
  input: zChatPostRef,
  access: 'system',
  handler: async (ctx, input): Promise<ChatDeliveryRow | null> => {
    systemOnly(ctx, 'read a queued post');
    const postId = normalizeUuid(input.id);
    const { rows } = await sql<{ id: string; channel_id: string; kind: ChatDeliveryRow['kind']; status: ChatDeliveryRow['status']; body: ChatBody | null; attempts: number }>`
      SELECT id, channel_id, kind, status, body, attempts FROM ludy_meetings.chat_post_get(${ctx.orgId}::uuid, ${postId}::uuid)`.execute(ctx.trx);
    const r = rows[0];
    return r ? { id: normalizeUuid(r.id), channelId: normalizeUuid(r.channel_id), kind: r.kind, status: r.status, body: r.body, attempts: r.attempts } : null;
  },
});

// The sealed address of a channel (key id and sealed bytes), only while the channel stands; null otherwise. For the delivery job and the key rotation pass.
export const chatTarget = defineQuery({
  name: 'meetings.chat.target',
  runsWhenOff: 'reads the sealed chat targets for the key reseal that runs while the app is off',
  input: zChatTargetInput,
  access: 'system',
  handler: async (ctx, input): Promise<ChatTarget | null> => {
    systemOnly(ctx, 'read the address of a channel');
    const channelId = normalizeUuid(input.channelId);
    const { rows } = await sql<{ key_id: string; envelope: Buffer }>`SELECT key_id, envelope FROM ludy_meetings.chat_target_get(${channelId}::uuid)`.execute(ctx.trx);
    const r = rows[0];
    return r ? zChatTarget.parse({ keyId: r.key_id, envelope: Buffer.from(r.envelope).toString('base64') }) : null;
  },
});

// Notes that a queued post was handed to the queue now.
export const chatQueued = defineCommand({
  name: 'meetings.chat.queued',
  input: zChatPostRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    systemOnly(ctx, 'note a hand-over');
    const postId = normalizeUuid(input.id);
    const { rows } = await sql<{ ok: boolean }>`SELECT ludy_meetings.chat_touch(${postId}::uuid) AS ok`.execute(ctx.trx);
    return { id: postId, queued: rows[0]?.ok === true };
  },
});

// The outcome of one attempt: sent, failed or ambiguous settle the post (and delete its message); retry keeps it for the queue's next try; dropped and expired end a post that can no longer be sent.
export const chatRecord = defineCommand({
  name: 'meetings.chat.record',
  input: zChatRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    systemOnly(ctx, 'record the outcome of a post');
    const postId = normalizeUuid(input.id);
    const { rows } = await sql<{ ok: boolean }>`SELECT ludy_meetings.chat_record(${postId}::uuid, ${input.outcome}, ${input.httpStatus}::int, ${input.code}) AS ok`.execute(ctx.trx);
    // Ids, the outcome and a fixed code: no address, no word of the message.
    ctx.audit({ postId, outcome: input.outcome, status: input.httpStatus, code: input.code });
    return { id: postId, recorded: rows[0]?.ok === true };
  },
});

// Stores a resealed address after a credential key rotation, only if the stored envelope is still the one the worker read.
export const chatReseal = defineCommand({
  name: 'meetings.chat.reseal',
  runsWhenOff: 'rewraps the sealed chat targets under the current key while the app is off',
  input: zChatReseal,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    systemOnly(ctx, 'reseal the address of a channel');
    const channelId = normalizeUuid(input.channelId);
    const { rows } = await sql<{ ok: boolean }>`
      SELECT ludy_meetings.chat_target_reseal(${channelId}::uuid, ${input.fromKeyId}, ${input.fromSha256}, ${input.keyId}, pg_catalog.decode(${input.envelope}, 'base64')) AS ok`.execute(ctx.trx);
    ctx.audit({ channelId, keyId: input.keyId });
    return { channelId, resealed: rows[0]?.ok === true };
  },
});

export const chatQueries = [chatChannels, chatPreview, chatStatus, chatDelivery, chatTarget];
export const chatCommands = [chatChannelSave, chatChannelRemove, chatPost, chatQueued, chatRecord, chatReseal];
