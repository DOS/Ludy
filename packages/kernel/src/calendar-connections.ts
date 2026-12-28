// SPDX-License-Identifier: AGPL-3.0-only
// Outside calendars a member connects (issue #2123, part of #1374, plan docs/plan/calendar.md decision CAL-4): the busy
// times of a connected Google calendar block booking slots.
//
// Who may do what:
// - A member who edits (owner, admin, member) connects and disconnects their own calendar and lists their own
//   connections; nobody sees another member's (the table's row policy). No query returns a credential.
// - The connect command never sees a token: the OAuth callback seals it with the credential broker for the binding
//   (org, calendar provider, account) and passes the envelope, which the calendar_credential_put definer stores.
// - Only the worker reads a credential back (kernel.calendar.credential, system actor, calendar_credential_get granted
//   to ludy_worker alone), and only while the member is still in the org.
// - The worker's sync replaces the connection's busy blocks as a set (kernel.calendar.busy_replace). A block holds a
//   start and an end, never a title or an attendee.
import { sql } from 'kysely';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { CALENDAR_LINK_MAX_ATTEMPTS, CALENDAR_PROVIDERS, CALDAV_WRITE_SCOPE, GOOGLE_CALENDAR_EVENTS_SCOPE, MICROSOFT_CALENDAR_WRITE_SCOPE, canReadEventsWith, canWriteBackWith, zCalendarOAuthProvider, zId, type CalendarConnectionView } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, keyedHash, sha256Hex, type CommandContext, type CredentialBroker } from '@ludy/kernel-runtime';

const KEYED_HASH_ROOT_INFO = 'crove.keyed-hash.root.v1';
const CALDAV_URL_HASH_PURPOSE = 'calendar_connection.url';

// Org-scoped keyed HMAC-SHA256 of the normalized CalDAV calendar URL.
// Pre-hashes the normalized URL with SHA-256 so valid Unicode URLs (<= 500 chars before percent-encoding) never exceed
// KEYED_HASH_MAX_VALUE_BYTES, and returns all active/previous-key HMACs plus the legacy unsalted SHA-256 for matching.
export function caldavUrlHashes(
  broker: Pick<CredentialBroker, 'deriveKeys' | 'derive'>,
  orgId: string,
  url: string,
): { current: string; matchSet: string[] } {
  const scopedOrgId = orgId.toLowerCase();
  const urlDigest = sha256Hex(url);
  const roots = broker.deriveKeys?.(KEYED_HASH_ROOT_INFO);
  if (roots && roots.length > 0) {
    try {
      const hashes = roots.map((r) => keyedHash(r.key, scopedOrgId, CALDAV_URL_HASH_PURPOSE, urlDigest));
      return { current: hashes[0]!, matchSet: [...new Set([...hashes, urlDigest])] };
    } finally {
      for (const r of roots) r.key.fill(0);
    }
  }
  const single = broker.derive?.(KEYED_HASH_ROOT_INFO);
  if (single) {
    try {
      const hash = keyedHash(single, scopedOrgId, CALDAV_URL_HASH_PURPOSE, urlDigest);
      return { current: hash, matchSet: [...new Set([hash, urlDigest])] };
    } finally {
      single.fill(0);
    }
  }
  throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
}

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const zKeyId = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);
// The sealed envelope as base64; its size is checked again by the column (64 KiB).
const zEnvelope = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(90_000);
const zStateHash = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const zInstant = z.iso.datetime({ offset: true });
// 10 minutes, the longest a member takes in a provider's dialog.
const OAUTH_ATTEMPT_SECONDS = 600;
// A block is at most this long (the table allows 31 days); a longer busy interval is cut into pieces.
const PIECE_MS = 30 * 86_400_000;
const MAX_BUSY = 20_000;

function requireUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới kết nối được lịch');
  return ctx.actor.userId;
}

// Errors the calendar_* definers raise, as domain errors. Anything else goes through the runtime's mapping.
function calendarError(error: unknown): never {
  const message = (error as { message?: unknown } | null)?.message;
  switch (message) {
    case 'CALENDAR_NOT_FOUND':
      throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    case 'CALENDAR_NOT_ACTIVE':
      throw new DomainError('CALENDAR_NOT_ACTIVE', 409, 'Lịch này không còn hoạt động, hãy kết nối lại');
    case 'CALENDAR_OWNER_LEFT':
      throw new DomainError('CALENDAR_OWNER_LEFT', 409, 'Chủ của lịch này không còn là thành viên của tổ chức');
    case 'CALENDAR_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Bạn chỉ quản lý được lịch của chính mình');
    default:
      throw error;
  }
}

function oauthError(error: unknown): never {
  const message = (error as { message?: unknown } | null)?.message;
  switch (message) {
    case 'OAUTH_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Người xem không kết nối được lịch');
    case 'OAUTH_TOO_MANY':
      throw new DomainError('OAUTH_TOO_MANY', 429, 'Bạn đã mở quá nhiều lượt kết nối chưa hoàn tất, hãy thử lại sau ít phút');
    case 'OAUTH_STATE_INVALID':
      throw new DomainError('OAUTH_STATE_INVALID', 400, 'Lượt kết nối này không hợp lệ hoặc không phải của bạn, hãy bắt đầu lại');
    case 'OAUTH_STATE_USED':
      throw new DomainError('OAUTH_STATE_USED', 409, 'Lượt kết nối này đã được dùng, hãy bắt đầu lại');
    case 'OAUTH_STATE_EXPIRED':
      throw new DomainError('OAUTH_STATE_EXPIRED', 409, 'Lượt kết nối đã hết hạn, hãy bắt đầu lại');
    default:
      throw error;
  }
}

export const calendarOAuthBegin = defineCommand({
  name: 'kernel.calendar.oauth_begin',
  input: z.strictObject({ provider: zCalendarOAuthProvider, stateHash: zStateHash, codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/).nullable() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const { rows } = await sql<{ id: string }>`
      SELECT ludy_kernel.calendar_oauth_begin(${input.provider}, ${input.stateHash}, ${input.codeVerifier}, ${OAUTH_ATTEMPT_SECONDS}::integer) AS id`
      .execute(ctx.trx)
      .catch(oauthError);
    const attemptId = rows[0]?.id;
    if (!attemptId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    // The audit row names the attempt and provider only: never the hash or the verifier.
    ctx.audit({ attempt_id: attemptId, provider: input.provider });
    return { attemptId, expiresAt: new Date(ctx.now.getTime() + OAUTH_ATTEMPT_SECONDS * 1000).toISOString() };
  },
});

export const calendarOAuthConsume = defineCommand({
  name: 'kernel.calendar.oauth_consume',
  input: z.strictObject({ provider: zCalendarOAuthProvider, stateHash: zStateHash }),
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const { rows } = await sql<{ code_verifier: string | null }>`
      SELECT code_verifier FROM ludy_kernel.calendar_oauth_consume(${input.provider}, ${input.stateHash})`
      .execute(ctx.trx)
      .catch(oauthError);
    if (rows.length !== 1) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    ctx.audit({ provider: input.provider });
    return { codeVerifier: rows[0]?.code_verifier ?? null };
  },
});

export const zCalendarConnect = z
  .strictObject({
    provider: z.enum(CALENDAR_PROVIDERS),
    externalAccount: z.string().trim().toLowerCase().min(1).max(200),
    displayName: z.string().trim().min(1).max(200),
    scopes: z.array(z.string().min(1).max(200)).max(20),
    expiresAt: zInstant.nullable(),
    credential: z.strictObject({ keyId: zKeyId, envelope: zEnvelope }),
    urlHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    // Additional keyed (or legacy SHA-256) hashes accepted during key rotation or pre-upgrade migration.
    urlHashMatches: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(16).optional(),
  })
  .refine((v) => v.urlHashMatches === undefined || v.urlHash !== undefined, {
    message: 'urlHashMatches requires urlHash',
    path: ['urlHashMatches'],
  });

export const calendarConnect = defineCommand({
  name: 'kernel.calendar.connect',
  input: zCalendarConnect,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    // Lock the membership row FOR KEY SHARE before touching calendar_connection, matching removeMember's lock order
    // (tenant_member -> calendar_connection), so a concurrent removal either waits for commit and drops the new row
    // or commits first and causes this connect to fail closed (#2135).
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forKeyShare()
      .executeTakeFirst();
    if (!member || !EDITORS.includes(member.role)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có quyền chỉnh sửa mới kết nối được lịch');
    }
    // Serialize cross-org Google grant retirement/reconnect checks on the shared OAuth account before taking row locks.
    if (input.provider === 'google') {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.calendar.google:${input.externalAccount}`}, 0))`.execute(ctx.trx);
    }
    // Two connects of one account at once serialize here, so the second finds the first's row and reconnects
    // instead of failing on the unique index.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crove.calendar:${ctx.orgId}:${userId}:${input.provider}:${input.externalAccount}`}, 0))`.execute(ctx.trx);
    const values = { display_name: input.displayName, scopes: input.scopes, expires_at: input.expiresAt, status: 'active' as const, status_reason: null, updated_at: ctx.now };
    // For CalDAV (#5521 item 3), keep user-initiated or URL-switch disconnecting rows intact so the worker can delete
    // their ludy-*.ics events, while still enforcing #5839's member_removed reconnect guard across all providers.
    const accountRows = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['id', 'status', 'status_reason', 'write_back', 'read_events', 'url_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('provider', '=', input.provider)
      .where('external_account', '=', input.externalAccount)
      .forUpdate()
      .execute();
    if (accountRows.some((r) => r.status === 'disconnecting' && r.status_reason === 'member_removed')) {
      throw new DomainError('CALENDAR_DISCONNECT_PENDING', 409, 'Đang thu hồi kết nối lịch cũ; vui lòng thử lại sau ít phút');
    }
    if (input.provider === 'google') {
      const { rows } = await sql<{ pending: boolean }>`
        SELECT ludy_kernel.calendar_google_disconnect_pending(${input.externalAccount}) AS pending`
        .execute(ctx.trx)
        .catch(calendarError);
      if (rows[0]?.pending) {
        throw new DomainError('CALENDAR_DISCONNECT_PENDING', 409, 'Đang thu hồi kết nối lịch cũ; vui lòng thử lại sau ít phút');
      }
    }
    const existing = input.provider === 'caldav' ? accountRows.find((r) => r.status !== 'disconnecting') : accountRows[0];
    let id: string;
    let reconnected = Boolean(existing);
    let retiredId: string | null = null;
    if (existing) {
      // Only treat CalDAV URL as changed when a prior url_hash is known (legacy NULL rows learn their hash on first
      // reconnect without deleting existing events on a password rotation). Whenever the URL did change, always retire
      // the old connection to disconnecting (never reuse connectionId, even if no link is committed yet so an in-flight
      // PUT cannot record onto the new URL's row).
      const acceptedHashes =
        input.urlHash !== undefined
          ? [...new Set([input.urlHash, ...(input.urlHashMatches ?? [])])]
          : [];
      const urlChanged =
        input.provider === 'caldav' &&
        input.urlHash !== undefined &&
        existing.url_hash !== null &&
        !acceptedHashes.includes(existing.url_hash);
      if (urlChanged) {
        await ctx.trx.deleteFrom('ludy_kernel.calendar_event').where('org_id', '=', ctx.orgId).where('source_id', '=', existing.id).execute();
        await ctx.trx
          .updateTable('ludy_kernel.calendar_connection')
          .set({ status: 'disconnecting', status_reason: null, write_back: false, write_back_todos: false, todo_write_back_titles: false, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
        const row = await ctx.trx
          .insertInto('ludy_kernel.calendar_connection')
          .values({
            org_id: ctx.orgId,
            user_id: userId,
            provider: input.provider,
            external_account: input.externalAccount,
            read_events: existing.read_events && canReadEventsWith(input.provider, input.scopes),
            url_hash: input.urlHash ?? null,
            ...values,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        id = row.id;
        retiredId = existing.id;
      } else {
        await resetErrorLinkAttempts(ctx, userId, existing.id);
        // The read of the member's meetings stays on only if the new grant still carries its scope (a grant is exactly what was asked for this time: connecting again for
        // write-back alone drops it), so the switch never reads on without the grant.
        await ctx.trx
          .updateTable('ludy_kernel.calendar_connection')
          .set({
            ...values,
            read_events: existing.read_events && canReadEventsWith(input.provider, input.scopes),
            ...(input.urlHash !== undefined ? { url_hash: input.urlHash } : {}),
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
        id = existing.id;
      }
    } else {
      const row = await ctx.trx
        .insertInto('ludy_kernel.calendar_connection')
        .values({
          org_id: ctx.orgId,
          user_id: userId,
          provider: input.provider,
          external_account: input.externalAccount,
          ...(input.urlHash !== undefined ? { url_hash: input.urlHash } : {}),
          ...values,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      id = row.id;
      reconnected = false;
    }
    await sql`SELECT ludy_kernel.calendar_credential_put(${id}::uuid, ${input.credential.keyId}, decode(${input.credential.envelope}, 'base64'))`
      .execute(ctx.trx)
      .catch(calendarError);
    ctx.audit({ connection_id: id, provider: input.provider, reconnected, ...(retiredId ? { retired_connection_id: retiredId } : {}) });
    return { connectionId: id, reconnected };
  },
});

// Retires the non-disconnecting calendar connections of a removed or disabled member in the context's org (#2135, #5839):
// transitions non-expired credentialed connections to 'disconnecting' (wiping busy blocks, event links, and agenda
// rows immediately so the worker revokes the OAuth grant at the provider before deleting the row), and directly deletes
// expired or credential-less connections. Called in kernel.member.remove right after deleting the tenant_member row;
// the definer bypasses own_calendar_connection RLS while refusing calls against still-active enabled members.
export async function dropMemberCalendarConnections(ctx: Pick<CommandContext, 'trx'>, userId: string): Promise<number> {
  const { rows } = await sql<{ n: string | number }>`
    SELECT ludy_kernel.calendar_connections_drop_for_member(${userId}::uuid) AS n`
    .execute(ctx.trx)
    .catch(calendarError);
  return Number(rows[0]?.n ?? 0);
}

export const calendarDisconnect = defineCommand({
  name: 'kernel.calendar.disconnect',
  input: z.strictObject({ connectionId: zId }),
  risk: 'R2',
  sideEffect: 'external',
  // Every role, a viewer included: a member demoted after connecting can still take their own calendar away.
  access: ['owner', 'admin', 'member', 'viewer'],
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    // The row policy shows a member only their own, so another member's connection is not found.
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['provider', 'user_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.user_id !== userId) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    // Asked twice: already on its way out.
    if (row.status === 'disconnecting') return { connectionId: input.connectionId, disconnected: true as const };
    if (row.status === 'expired') {
      // The provider refused the grant already and the token is gone: nothing to revoke. The tokens first, then the
      // row: its foreign keys delete the busy blocks it made.
      await sql`SELECT ludy_kernel.calendar_credential_drop(${input.connectionId}::uuid)`.execute(ctx.trx).catch(calendarError);
      await ctx.trx.deleteFrom('ludy_kernel.calendar_connection').where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).execute();
    } else {
      // The API cannot open the sealed token, so it cannot revoke the grant at the provider: the connection is marked, its
      // busy blocks go now (the slots are free at once) and the worker revokes the grant and finishes the removal
      // (kernel.calendar.finish_disconnect). It no longer shows in the member's list.
      await ctx.trx.deleteFrom('ludy_kernel.calendar_event').where('org_id', '=', ctx.orgId).where('source_id', '=', input.connectionId).execute();
      await ctx.trx
        .updateTable('ludy_kernel.calendar_connection')
        .set({ status: 'disconnecting', status_reason: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
    }
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, revoke_pending: row.status !== 'expired' });
    return { connectionId: input.connectionId, disconnected: true as const };
  },
});

// The worker revoked the grant at the provider (or could not, and says why): the sealed token goes and the connection
// with it. Only for a connection that is disconnecting, so a member who connected the same account again meanwhile
// keeps it. revoked=false names the reason (the member left, the token cannot be opened, the provider kept refusing
// the revoke for days): the grant may still be live at the provider and the member can remove it in their account.
export const calendarFinishDisconnect = defineCommand({
  name: 'kernel.calendar.finish_disconnect',
  input: z.strictObject({ connectionId: zId, revoked: z.boolean(), reason: z.string().min(1).max(100).optional(), ifVersion: zInstant.optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['status', 'provider', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return { connectionId: input.connectionId, finished: false };
    if (row.status !== 'disconnecting') {
      // The member connected the same account again after the worker read this disconnect, and the provider's revoke ended
      // the whole grant, the new tokens too: the new connection is expired now, so the member connects again at once and
      // does not find out at the next sync.
      const reconnected = row.status === 'active' && input.revoked && input.ifVersion !== undefined && Math.floor(row.updated_at.getTime()) !== Date.parse(input.ifVersion);
      if (reconnected) {
        await ctx.trx
          .updateTable('ludy_kernel.calendar_connection')
          .set({ status: 'expired', status_reason: 'grant revoked while reconnecting: connect again', updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.connectionId)
          .execute();
        await sql`SELECT ludy_kernel.calendar_credential_drop(${input.connectionId}::uuid)`.execute(ctx.trx).catch(calendarError);
        ctx.audit({ connection_id: input.connectionId, provider: row.provider, expired_by_revoke: true });
      }
      return { connectionId: input.connectionId, finished: false };
    }
    // Disconnected again after the worker read the older disconnect, which ended without a revoke (it gave up, or could
    // not open the old token): the new disconnect has a newer token the worker has yet to try, so it is left for the next
    // sweep. After a revoke the whole grant is gone, the newer token's too, and it finishes.
    if (!input.revoked && input.ifVersion !== undefined && Math.floor(row.updated_at.getTime()) !== Date.parse(input.ifVersion)) {
      return { connectionId: input.connectionId, finished: false };
    }
    await sql`SELECT ludy_kernel.calendar_credential_drop(${input.connectionId}::uuid)`.execute(ctx.trx).catch(calendarError);
    await ctx.trx.deleteFrom('ludy_kernel.calendar_connection').where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).execute();
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, revoked: input.revoked, ...(input.reason ? { reason: input.reason } : {}) });
    return { connectionId: input.connectionId, finished: true };
  },
});

// The worker's sync could not go on: the provider refused the token (expired: the member revoked the app and reconnects)
// or failed in some other way (retry: the connection stays active, says why, and the next sweep tries again). An
// expired connection loses its sealed token, which is dead anyway; its busy blocks stay until the member reconnects or
// disconnects, so time that may still be busy is not offered meanwhile. ifVersion: the connection's updated_at the caller saw; a connection changed since
// (reconnected with a new token) is left alone.
export const calendarMarkFailed = defineCommand({
  name: 'kernel.calendar.mark_failed',
  input: z.strictObject({ connectionId: zId, status: z.enum(['expired', 'retry']), reason: z.string().min(1).max(200), ifVersion: zInstant.optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['status', 'provider', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    // A connection on its way out is not marked: the member took it away.
    if (row.status === 'disconnecting') return { connectionId: input.connectionId, marked: false };
    if (input.ifVersion !== undefined && Math.floor(row.updated_at.getTime()) !== Date.parse(input.ifVersion)) return { connectionId: input.connectionId, marked: false };
    await ctx.trx
      .updateTable('ludy_kernel.calendar_connection')
      .set(input.status === 'expired' ? { status: 'expired', status_reason: input.reason, updated_at: ctx.now } : { status_reason: input.reason })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    if (input.status === 'expired') await sql`SELECT ludy_kernel.calendar_credential_drop(${input.connectionId}::uuid)`.execute(ctx.trx).catch(calendarError);
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, status: input.status, reason: input.reason });
    return { connectionId: input.connectionId, marked: true };
  },
});

// A sync renewed a connection's access token: the new credential is sealed in and the expiry moves, in one transaction.
// ifVersion is the connection's updated_at the refresh started from; a connection changed since is left alone, and the
// answer says so: the caller then drops the new tokens.
export const calendarRefresh = defineCommand({
  name: 'kernel.calendar.refresh',
  input: z.strictObject({
    connectionId: zId,
    ifVersion: zInstant,
    expiresAt: zInstant.nullable(),
    credential: z.strictObject({ keyId: zKeyId, envelope: zEnvelope }),
    urlHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['status', 'provider', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    // Compared at millisecond precision, the precision the caller read it at.
    if (row.status !== 'active' || Math.floor(row.updated_at.getTime()) !== Date.parse(input.ifVersion)) return { connectionId: input.connectionId, refreshed: false };
    await sql`SELECT ludy_kernel.calendar_credential_put(${input.connectionId}::uuid, ${input.credential.keyId}, decode(${input.credential.envelope}, 'base64'))`
      .execute(ctx.trx)
      .catch(calendarError);
    await ctx.trx
      .updateTable('ludy_kernel.calendar_connection')
      .set({
        expires_at: input.expiresAt,
        updated_at: ctx.now,
        ...(row.provider === 'caldav' && input.urlHash !== undefined ? { url_hash: input.urlHash } : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, provider: row.provider });
    return { connectionId: input.connectionId, refreshed: true, updatedAt: ctx.now.toISOString() };
  },
});

// Stores a calendar credential sealed again with the current key after a rotation (#2134, #776), for the worker's
// reseal sweep. The envelope is replaced only while it is still the one the worker read (its key id and the sha256
// of its bytes): a reconnect, refresh or disconnect finish in between sealed a newer one or removed it, and the
// answer says nothing was changed. The connection's updated_at is left alone so an in-flight refresh or disconnect
// version check is not turned away.
export const calendarReseal = defineCommand({
  name: 'kernel.calendar.reseal',
  input: z.strictObject({
    connectionId: zId,
    fromKeyId: zKeyId,
    fromEnvelopeSha256: z.string().regex(/^[0-9a-f]{64}$/),
    credential: z.strictObject({ keyId: zKeyId, envelope: zEnvelope }),
    urlHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['status', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || (row.status !== 'active' && row.status !== 'disconnecting')) {
      return { connectionId: input.connectionId, resealed: false };
    }
    const { rows } = await sql<{ key_id: string; envelope_sha256: string }>`
      SELECT key_id, pg_catalog.encode(pg_catalog.sha256(envelope), 'hex') AS envelope_sha256
      FROM ludy_kernel.calendar_credential_get(${input.connectionId}::uuid)`
      .execute(ctx.trx)
      .catch(calendarError);
    const stored = rows[0];
    if (!stored || stored.key_id !== input.fromKeyId || stored.envelope_sha256 !== input.fromEnvelopeSha256 || input.fromKeyId === input.credential.keyId) {
      return { connectionId: input.connectionId, resealed: false };
    }
    await sql`SELECT ludy_kernel.calendar_credential_put(${input.connectionId}::uuid, ${input.credential.keyId}, pg_catalog.decode(${input.credential.envelope}, 'base64'))`
      .execute(ctx.trx)
      .catch(calendarError);
    if (row.provider === 'caldav' && input.urlHash !== undefined) {
      await ctx.trx
        .updateTable('ludy_kernel.calendar_connection')
        .set({ url_hash: input.urlHash })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
    }
    // Key ids only: they name a key without revealing it.
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, from_key_id: input.fromKeyId, key_id: input.credential.keyId });
    return { connectionId: input.connectionId, resealed: true };
  },
});

export interface BusyPiece {
  start: number;
  end: number;
}

/**
 * The busy intervals a provider answered as the blocks to keep: clipped to the window, empty ones dropped, overlapping
 * or touching ones merged, and any longer than a block may be cut into pieces.
 */
export function busyPieces(busy: ReadonlyArray<{ start: number; end: number }>, from: number, to: number): BusyPiece[] {
  const clipped = busy
    .map((b) => ({ start: Math.max(b.start, from), end: Math.min(b.end, to) }))
    .filter((b) => b.end > b.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: BusyPiece[] = [];
  for (const b of clipped) {
    const last = merged[merged.length - 1];
    if (last && b.start <= last.end) last.end = Math.max(last.end, b.end);
    else merged.push({ ...b });
  }
  const out: BusyPiece[] = [];
  for (const m of merged) for (let s = m.start; s < m.end; s += PIECE_MS) out.push({ start: s, end: Math.min(m.end, s + PIECE_MS) });
  return out;
}

const pieceKey = (p: BusyPiece) => `${p.start}-${p.end}`;

/** `busy` with the time of every cut taken out: what is left of an interval that a cut overlaps is the part outside it. */
export function cutOut(busy: ReadonlyArray<BusyPiece>, cuts: ReadonlyArray<BusyPiece>): BusyPiece[] {
  let rest = busy.map((b) => ({ ...b }));
  for (const cut of cuts) {
    const next: BusyPiece[] = [];
    for (const b of rest) {
      if (cut.end <= b.start || cut.start >= b.end) next.push(b);
      else {
        if (b.start < cut.start) next.push({ start: b.start, end: cut.start });
        if (b.end > cut.end) next.push({ start: cut.end, end: b.end });
      }
    }
    rest = next;
  }
  return rest;
}

type TrxContext = { trx: CommandContext['trx']; orgId: string };

export const TODO_WRITEBACK_GENERIC_SUMMARY = 'Bận - Việc cá nhân';
const MANUAL_WRITEBACK_DEFAULT_SUMMARY = 'Sự kiện cá nhân';

async function todoWriteBackTitlesOf(ctx: TrxContext, connectionId: string, eventIds: readonly string[]): Promise<Map<string, string>> {
  if (eventIds.length === 0) return new Map();
  const { rows } = await sql<{ event_id: string; title: string }>`
    SELECT event_id, title FROM ludy_notes.todo_writeback_titles(${ctx.orgId}::uuid, ${connectionId}::uuid, ${eventIds}::uuid[])`
    .execute(ctx.trx);
  return new Map(rows.map((r) => [r.event_id, r.title]));
}

// The time of every booking or personal to-do written to the connection's calendar and unchanged since (state written,
// its hash matching the written event) that ends after `from`: the provider's busy answer holds their copies, which the
// local events already cover.
async function writtenCopyCuts(ctx: TrxContext, connectionId: string, from: number, to?: number): Promise<BusyPiece[]> {
  const copies = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event_link as l')
    .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.event_id'))
    .select(['l.synced_hash', 'e.id', 'e.kind', 'e.starts_at', 'e.ends_at', 'e.title', 'e.all_day', 'e.time_zone'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.connection_id', '=', connectionId)
    .where('l.state', '=', 'written')
    .where('l.synced_hash', '<>', DELETED_HASH)
    .where('e.status', '=', 'active')
    .where('e.ends_at', '>', new Date(from))
    .$if(to !== undefined, (q) => q.where('e.starts_at', '<', new Date(to as number)))
    .execute();
  const todoIds = copies.filter((c) => c.kind === 'todo').map((c) => c.id);
  const todoTitles = await todoWriteBackTitlesOf(ctx, connectionId, todoIds);
  const cuts: BusyPiece[] = [];
  for (const c of copies) {
    const s = new Date(c.starts_at);
    const e = new Date(c.ends_at);
    if (c.kind === 'todo') {
      const realTitle = todoTitles.get(c.id);
      if (
        c.synced_hash === writeBackHash(s, e, TODO_WRITEBACK_GENERIC_SUMMARY) ||
        (realTitle !== undefined && c.synced_hash === writeBackHash(s, e, realTitle))
      ) {
        cuts.push({ start: s.getTime(), end: e.getTime() });
      }
      continue;
    }
    if (c.kind === 'manual') {
      const summary = c.title ?? MANUAL_WRITEBACK_DEFAULT_SUMMARY;
      const hashOpts = c.all_day ? { allDay: true, timeZone: c.time_zone } : undefined;
      if (c.synced_hash === writeBackHash(s, e, summary, hashOpts) || c.synced_hash === writeBackHash(s, e, c.title, hashOpts)) {
        cuts.push({ start: s.getTime(), end: e.getTime() });
      }
      continue;
    }
    if (c.synced_hash === writeBackHash(s, e, c.title)) cuts.push({ start: s.getTime(), end: e.getTime() });
  }
  return cuts;
}
// The sync's answer: the connection's busy blocks over [from, to) become exactly these intervals. Blocks that are
// not in the answer go, new ones come in, the rest stay; one transaction, so slot computation never sees half a sync.
export const calendarBusyReplace = defineCommand({
  name: 'kernel.calendar.busy_replace',
  input: z.strictObject({
    connectionId: zId,
    from: zInstant,
    to: zInstant,
    busy: z.array(z.strictObject({ start: zInstant, end: zInstant })).max(MAX_BUSY),
    // When the sync began reading the provider: a block added after that (a live check of a slot, #2139) is newer than the
    // answer and is kept; the next sync, which reads later, settles it.
    readStartedAt: zInstant.optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['status', 'provider', 'user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!conn) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    if (conn.status !== 'active') return { connectionId: input.connectionId, replaced: false, added: 0, removed: 0 };
    const from = Date.parse(input.from);
    const to = Date.parse(input.to);
    // The event the write-back put in the member's calendar comes back in the provider's busy answer. The booking's own
    // calendar event already covers that time, and its copy must not stand in the way of moving the booking (nor of the
    // booking next to it), so the time of every written, unchanged booking is cut out of the answer. A genuine event that
    // overlaps a booking keeps the part outside it; the part under it is covered by the booking until the next sweep.
    const cuts = await writtenCopyCuts(ctx, input.connectionId, from);
    const answered = input.busy.map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
    const wanted = new Map(busyPieces(cuts.length > 0 ? cutOut(answered, cuts) : answered, from, to).map((p) => [pieceKey(p), p]));
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['id', 'external_id', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('source_id', '=', input.connectionId)
      .where('ends_at', '>', new Date(from))
      .execute();
    const have = new Set(existing.map((e) => e.external_id));
    const readStarted = input.readStartedAt === undefined ? null : Date.parse(input.readStartedAt);
    const stale = existing
      .filter((e) => (e.external_id === null || !wanted.has(e.external_id)) && (readStarted === null || new Date(e.created_at).getTime() <= readStarted))
      .map((e) => e.id);
    if (stale.length > 0) await ctx.trx.deleteFrom('ludy_kernel.calendar_event').where('org_id', '=', ctx.orgId).where('id', 'in', stale).execute();
    // Blocks that ended before the window are history nobody reads: they go with the sync that moved past them.
    await ctx.trx.deleteFrom('ludy_kernel.calendar_event').where('org_id', '=', ctx.orgId).where('source_id', '=', input.connectionId).where('ends_at', '<=', new Date(from)).execute();
    const fresh = [...wanted.entries()].filter(([key]) => !have.has(key));
    for (let i = 0; i < fresh.length; i += 500) {
      await ctx.trx
        .insertInto('ludy_kernel.calendar_event')
        .values(
          fresh.slice(i, i + 500).map(([key, p]) => ({
            org_id: ctx.orgId,
            user_id: conn.user_id,
            starts_at: new Date(p.start),
            ends_at: new Date(p.end),
            time_zone: 'UTC',
            title: null,
            kind: conn.provider,
            source_id: input.connectionId,
            external_id: key,
            created_by: conn.user_id,
            created_at: ctx.now,
          })),
        )
        .execute();
    }
    await ctx.trx
      .updateTable('ludy_kernel.calendar_connection')
      .set({ last_synced_at: ctx.now, status_reason: null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    // Counts only: never the intervals.
    ctx.audit({ connection_id: input.connectionId, provider: conn.provider, added: fresh.length, removed: stale.length });
    return { connectionId: input.connectionId, replaced: true, added: fresh.length, removed: stale.length };
  },
});

// A live read of a slot at the provider found it busy (#2139): the intervals it saw are added to the connection's stored
// blocks, under the keys the sync uses, so slot computation takes them away at once and the next sync reconciles them. Never
// removes a block. The time of a written booking is cut out first, like in the sync's answer.
export const calendarBusyAdd = defineCommand({
  name: 'kernel.calendar.busy_add',
  input: z.strictObject({
    connectionId: zId,
    busy: z.array(z.strictObject({ start: zInstant, end: zInstant })).min(1).max(100),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['status', 'provider', 'user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!conn) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    if (conn.status !== 'active') return { connectionId: input.connectionId, added: 0 };
    const answered = input.busy.map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
    const from = Math.min(...answered.map((b) => b.start));
    const to = Math.max(...answered.map((b) => b.end));
    // The copy of a booking or to-do that was cancelled or moved and whose event the write-back has not deleted or moved yet is still at
    // the provider: an interval that is exactly such a copy (same times and title as its link recorded) is not a busy time.
    const copies = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event_link as l')
      .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.event_id'))
      .select(['l.state', 'l.synced_hash', 'e.id', 'e.kind', 'e.status', 'e.starts_at', 'e.ends_at', 'e.title', 'e.all_day', 'e.time_zone'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.connection_id', '=', input.connectionId)
      .where('l.state', '=', 'written')
      .where('l.synced_hash', '<>', DELETED_HASH)
      .orderBy('l.updated_at', 'desc')
      .limit(500)
      .execute();
    const activeTodoIds = copies.filter((c) => c.kind === 'todo' && c.status === 'active').map((c) => c.id);
    const todoTitles = await todoWriteBackTitlesOf(ctx, input.connectionId, activeTodoIds);
    const isWrittenCopy = (b: { start: number; end: number }) =>
      copies.some((c) => {
        if (c.kind === 'todo') {
          const bs = new Date(b.start);
          const be = new Date(b.end);
          const realTitle = todoTitles.get(c.id);
          return (
            writeBackHash(bs, be, TODO_WRITEBACK_GENERIC_SUMMARY) === c.synced_hash ||
            (realTitle !== undefined && writeBackHash(bs, be, realTitle) === c.synced_hash) ||
            (c.state === 'written' &&
              c.synced_hash !== DELETED_HASH &&
              c.status === 'cancelled' &&
              new Date(c.starts_at).getTime() === b.start &&
              new Date(c.ends_at).getTime() === b.end)
          );
        }
        if (c.kind === 'manual') {
          const bs = new Date(b.start);
          const be = new Date(b.end);
          const hashOpts = c.all_day ? { allDay: true, timeZone: c.time_zone } : undefined;
          return (
            writeBackHash(bs, be, c.title ?? MANUAL_WRITEBACK_DEFAULT_SUMMARY, hashOpts) === c.synced_hash ||
            writeBackHash(bs, be, c.title, hashOpts) === c.synced_hash
          );
        }
        return writeBackHash(new Date(b.start), new Date(b.end), c.title) === c.synced_hash;
      });
    const seen = copies.length === 0 ? answered : answered.filter((b) => !isWrittenCopy(b));
    if (seen.length === 0) return { connectionId: input.connectionId, added: 0 };
    const cuts = await writtenCopyCuts(ctx, input.connectionId, from, to);
    const wanted = busyPieces(cuts.length > 0 ? cutOut(seen, cuts) : seen, from, to);
    if (wanted.length === 0) return { connectionId: input.connectionId, added: 0 };
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select('external_id')
      .where('org_id', '=', ctx.orgId)
      .where('source_id', '=', input.connectionId)
      .where('ends_at', '>', new Date(from))
      .where('starts_at', '<', new Date(to))
      .execute();
    const have = new Set(existing.map((e) => e.external_id));
    const fresh = wanted.filter((p) => !have.has(pieceKey(p)));
    if (fresh.length > 0) {
      await ctx.trx
        .insertInto('ludy_kernel.calendar_event')
        .values(
          fresh.map((p) => ({
            org_id: ctx.orgId,
            user_id: conn.user_id,
            starts_at: new Date(p.start),
            ends_at: new Date(p.end),
            time_zone: 'UTC',
            title: null,
            kind: conn.provider,
            source_id: input.connectionId,
            external_id: pieceKey(p),
            created_by: conn.user_id,
            created_at: ctx.now,
          })),
        )
        .execute();
    }
    // Counts only: never the intervals.
    ctx.audit({ connection_id: input.connectionId, provider: conn.provider, added: fresh.length });
    return { connectionId: input.connectionId, added: fresh.length };
  },
});

// The budget of live calls (#2139): a public booking page can trigger a live read of a host's calendar, so each org gets at most
// LIVE_ORG_PER_MINUTE of them in any minute and each connection at most LIVE_CONNECTION_PER_MINUTE. The count is the audit
// rows of this command that allowed a call in the last minute, read and written in one transaction under a lock per org, so it
// is shared by every worker process (and by anything else that runs the command); the limits are fixed here, not the caller's.
// A call over a budget is answered allowed: false, and the caller falls back to the stored blocks: it never refuses a booking.
export const LIVE_ORG_PER_MINUTE = 60;
export const LIVE_CONNECTION_PER_MINUTE = 12;
export const calendarLiveTake = defineCommand({
  name: 'kernel.calendar.live_take',
  input: z.strictObject({ connectionId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ allowed: boolean; limit?: 'connection' | 'org' }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_kernel.calendar_live:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const conn = await ctx.trx.selectFrom('ludy_kernel.calendar_connection').select('status').where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).executeTakeFirst();
    if (!conn || conn.status !== 'active') throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    const { rows } = await sql<{ org: string; connection: string }>`
      SELECT count(*) AS org, count(*) FILTER (WHERE target_id = ${input.connectionId}::uuid) AS connection
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid AND command = 'kernel.calendar.live_take' AND outcome = 'ok'
        AND occurred_at > now() - interval '1 minute' AND detail->>'allowed' = 'true'`.execute(ctx.trx);
    const used = { org: Number(rows[0]?.org ?? 0), connection: Number(rows[0]?.connection ?? 0) };
    // The connection's cap first: a connection over it does not spend the org's budget (a refused call is not counted).
    const limit = used.connection >= LIVE_CONNECTION_PER_MINUTE ? ('connection' as const) : used.org >= LIVE_ORG_PER_MINUTE ? ('org' as const) : undefined;
    ctx.audit({ connection_id: input.connectionId, allowed: limit === undefined, ...(limit ? { limit } : {}) });
    return limit === undefined ? { allowed: true } : { allowed: false, limit };
  },
});

// The active connections of these members, for the live check of a slot before a booking is decided (#2139): the worker's,
// as the system. Only what the check needs; the credential is read separately.
export const calendarConnectionsOf = defineQuery({
  name: 'kernel.calendar.connections_of',
  input: z.strictObject({ userIds: z.array(zId).min(1).max(20) }),
  access: 'system',
  handler: async (ctx, input): Promise<Array<{ connectionId: string; userId: string; provider: string; expiresAt: string | null; updatedAt: string }>> => {
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['id', 'user_id', 'provider', 'expires_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'active')
      .where('user_id', 'in', input.userIds)
      .orderBy('id')
      .execute();
    return rows.map((r) => ({ connectionId: r.id, userId: r.user_id, provider: r.provider, expiresAt: r.expires_at === null ? null : new Date(r.expires_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() }));
  },
});

export interface SealedCalendarCredential {
  provider: string;
  externalAccount: string;
  keyId: string;
  // base64
  envelope: string;
}

// The sealed credential of an active connection, for the sync in the worker. The caller opens it with the credential
// broker for the binding returned here and drops the plaintext after the call.
export const calendarCredential = defineQuery({
  name: 'kernel.calendar.credential',
  input: z.strictObject({ connectionId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<SealedCalendarCredential> => {
    const { rows } = await sql<{ key_id: string; envelope: Buffer; provider: string; external_account: string }>`
      SELECT key_id, envelope, provider, external_account FROM ludy_kernel.calendar_credential_get(${input.connectionId}::uuid)`
      .execute(ctx.trx)
      .catch(calendarError);
    const row = rows[0];
    if (!row) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    return { provider: row.provider, externalAccount: row.external_account, keyId: row.key_id, envelope: row.envelope.toString('base64') };
  },
});

// The connection as the sync sees it (its version for the guards above); null when it is gone.
export const calendarConnectionState = defineQuery({
  name: 'kernel.calendar.connection_state',
  input: z.strictObject({ connectionId: zId }),
  access: 'system',
  handler: async (ctx, input) => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['status', 'provider', 'expires_at', 'updated_at', 'write_back', 'write_back_todos', 'todo_write_back_titles', 'read_events', 'scopes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!row) return null;
    const canWrite = canWriteBackWith(row.provider, row.scopes);
    let hasOwedTodoDeletes = false;
    let hasOwedManualDeletes = false;
    if (canWrite && !row.write_back_todos) {
      const owedTodo = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event_link as l')
        .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.event_id'))
        .select('l.id')
        .where('l.org_id', '=', ctx.orgId)
        .where('l.connection_id', '=', input.connectionId)
        .where('e.kind', '=', 'todo')
        .where((eb) =>
          eb.or([
            eb('l.state', '=', 'pending'),
            eb.and([eb('l.state', '=', 'written'), eb('l.synced_hash', '<>', DELETED_HASH)]),
            eb.and([
              eb('l.state', '=', 'error'),
              eb.or([eb('l.synced_hash', '<>', DELETED_HASH), eb('l.attempts', '<', CALENDAR_LINK_MAX_ATTEMPTS)]),
            ]),
          ]),
        )
        .limit(1)
        .executeTakeFirst();
      hasOwedTodoDeletes = Boolean(owedTodo);
    }
    if (canWrite && !row.write_back && row.provider === 'google') {
      const owedManual = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event_link as l')
        .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.event_id'))
        .select('l.id')
        .where('l.org_id', '=', ctx.orgId)
        .where('l.connection_id', '=', input.connectionId)
        .where('e.kind', '=', 'manual')
        .where((eb) => eb.or([eb('e.status', '=', 'cancelled'), eb('e.sync_external', '=', false)]))
        .where((eb) =>
          eb.or([
            eb('l.state', '=', 'pending'),
            eb.and([eb('l.state', '=', 'written'), eb('l.synced_hash', '<>', DELETED_HASH)]),
            eb.and([
              eb('l.state', '=', 'error'),
              eb.or([eb('l.synced_hash', '<>', DELETED_HASH), eb('l.attempts', '<', CALENDAR_LINK_MAX_ATTEMPTS)]),
            ]),
          ]),
        )
        .limit(1)
        .executeTakeFirst();
      hasOwedManualDeletes = Boolean(owedManual);
    }
    return {
      status: row.status,
      provider: row.provider,
      expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
      updatedAt: row.updated_at.toISOString(),
      // Bookings and opted-in manual event write-back toggle; to-do write-back and owed external deletions are exposed separately.
      writeBack: canWrite && row.write_back,
      writeBackTodos: canWrite && row.write_back_todos,
      todoWriteBackTitles: canWrite && row.write_back_todos && row.todo_write_back_titles,
      hasOwedTodoDeletes,
      hasOwedManualDeletes,
      hasWriteBackWork: canWrite && (row.write_back || row.write_back_todos || hasOwedTodoDeletes || hasOwedManualDeletes),
      // The member's meetings are read through this connection (B1): the member turned it on and the grant carries the events-read scope.
      readEvents: row.read_events && canReadEventsWith(row.provider, row.scopes),
    };
  },
});

// The member's own connections (the row policy hides everyone else's).
export const calendarConnections = defineQuery({
  name: 'kernel.calendar.connections',
  input: z.strictObject({}),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx): Promise<CalendarConnectionView[]> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xem được lịch đã kết nối');
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['id', 'provider', 'display_name', 'status', 'status_reason', 'last_synced_at', 'write_back', 'write_back_todos', 'todo_write_back_titles', 'read_events', 'scopes', 'connected_at'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', ctx.actor.userId)
      // One on its way out (the worker has yet to revoke its grant) is already gone for the member.
      .where('status', '<>', 'disconnecting')
      .orderBy('connected_at')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      displayName: r.display_name,
      status: r.status === 'expired' ? ('expired' as const) : ('active' as const),
      statusReason: r.status_reason,
      lastSyncedAt: r.last_synced_at ? r.last_synced_at.toISOString() : null,
      writeBack: r.write_back,
      canWriteBack: canWriteBackWith(r.provider, r.scopes),
      writeBackTodos: r.write_back_todos,
      todoWriteBackTitles: r.write_back_todos && r.todo_write_back_titles,
      readEvents: r.read_events && canReadEventsWith(r.provider, r.scopes),
      canReadEvents: canReadEventsWith(r.provider, r.scopes),
      connectedAt: r.connected_at.toISOString(),
    }));
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Write-back of bookings to the connected calendar (#2124). The booking's own calendar event (kind booking, its title
// already "<event type>: <visitor name>") is what is written; the kernel reads nothing of the crm module.
// ---------------------------------------------------------------------------------------------------------------------

const base32hex = (bytes: Buffer): string => {
  const alphabet = '0123456789abcdefghijklmnopqrstuv';
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += alphabet[(acc << (5 - bits)) & 31];
  return out;
};

/** The provider's event id for a booking event on a connection: the same every time, so a retry cannot make a second event (Google's ids are base32hex, 5 to 1024 characters). */
export function writeBackEventId(orgId: string, eventId: string, connectionId: string): string {
  return base32hex(createHash('sha256').update(`${orgId}:${eventId}:${connectionId}`).digest());
}

/** A fingerprint of what is written for an event: the link keeps it, so an unchanged event costs no call. */
export function writeBackHash(
  startsAt: Date,
  endsAt: Date,
  title: string | null,
  options?: { allDay?: boolean; timeZone?: string },
): string {
  const suffix = options?.allDay ? `|allDay|${options.timeZone ?? 'UTC'}` : '';
  return `sha256:${createHash('sha256').update(`${startsAt.getTime()}|${endsAt.getTime()}|${title ?? ''}${suffix}`).digest('hex')}`;
}
const DELETED_HASH = 'deleted';
const PENDING_HASH = 'pending';
// How far back a booking still matters (a day), and the most actions one plan holds.
const WRITE_BACK_BACK_MS = 86_400_000;
const PLAN_LIMIT = 100;
// The events one query of the plan reads, and the most queries one plan makes.
const PLAN_PAGE = 1000;
const PLAN_MAX_PAGES = 50;
const LINK_BACKOFF_BASE_MS = 20 * 60_000;
const LINK_BACKOFF_MAX_MS = 4 * 3_600_000;

/** How long an unchanged error link waits before its next write-back attempt, so failing links do not hold back healthy bookings or burn six attempts during a brief outage. */
export function writeBackBackoffMs(attempts: number): number {
  if (attempts <= 0) return 0;
  return Math.min(LINK_BACKOFF_MAX_MS, LINK_BACKOFF_BASE_MS * 2 ** (attempts - 1));
}

async function resetErrorLinkAttempts(ctx: TrxContext & { now: Date }, userId: string, connectionId: string): Promise<void> {
  await ctx.trx
    .updateTable('ludy_kernel.calendar_event_link')
    .set({ attempts: 0, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('connection_id', '=', connectionId)
    .where('user_id', '=', userId)
    .where('state', '=', 'error')
    .where('attempts', '>', 0)
    .execute();
}

export const calendarWriteBackSet = defineCommand({
  name: 'kernel.calendar.write_back.set',
  input: z.strictObject({ connectionId: zId, enabled: z.boolean() }),
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['user_id', 'status', 'scopes', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.user_id !== userId) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    if (input.enabled) {
      if (row.status !== 'active') throw new DomainError('CALENDAR_NOT_ACTIVE', 409, 'Lịch này không còn hoạt động, hãy kết nối lại');
      // The grant must carry the events scope: the member connects again, asking for it.
      if (!canWriteBackWith(row.provider, row.scopes)) throw new DomainError('CALENDAR_SCOPE_MISSING', 409, 'Hãy kết nối lại lịch này và cho phép ghi lịch hẹn');
    }
    await ctx.trx.updateTable('ludy_kernel.calendar_connection').set({ write_back: input.enabled }).where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).execute();
    if (input.enabled) await resetErrorLinkAttempts(ctx, userId, input.connectionId);
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, write_back: input.enabled });
    return { connectionId: input.connectionId, writeBack: input.enabled };
  },
});

export const calendarWriteBackTodosSet = defineCommand({
  name: 'kernel.calendar.write_back_todos.set',
  input: z
    .strictObject({
      connectionId: zId,
      writeBackTodos: z.boolean().optional(),
      todoWriteBackTitles: z.boolean().optional(),
    })
    .refine((v) => v.writeBackTodos !== undefined || v.todoWriteBackTitles !== undefined),
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['user_id', 'status', 'scopes', 'provider', 'write_back_todos', 'todo_write_back_titles'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.user_id !== userId) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    const nextWriteBackTodos = input.writeBackTodos ?? row.write_back_todos;
    if (!nextWriteBackTodos && input.todoWriteBackTitles === true) {
      throw new DomainError('CALENDAR_TODO_WRITEBACK_DISABLED', 409, 'Hãy bật đồng bộ khung giờ việc cá nhân trước khi hiển thị tên việc');
    }
    const nextTodoWriteBackTitles = nextWriteBackTodos ? (input.todoWriteBackTitles ?? row.todo_write_back_titles) : false;
    if (nextWriteBackTodos) {
      if (row.status !== 'active') throw new DomainError('CALENDAR_NOT_ACTIVE', 409, 'Lịch này không còn hoạt động, hãy kết nối lại');
      if (!canWriteBackWith(row.provider, row.scopes)) throw new DomainError('CALENDAR_SCOPE_MISSING', 409, 'Hãy kết nối lại lịch này và cho phép ghi lịch hẹn');
    }
    await ctx.trx
      .updateTable('ludy_kernel.calendar_connection')
      .set({ write_back_todos: nextWriteBackTodos, todo_write_back_titles: nextTodoWriteBackTitles })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (nextWriteBackTodos) await resetErrorLinkAttempts(ctx, userId, input.connectionId);
    ctx.audit({
      connection_id: input.connectionId,
      provider: row.provider,
      write_back_todos: nextWriteBackTodos,
      todo_write_back_titles: nextTodoWriteBackTitles,
    });
    await ctx.emit('kernel.calendar.write_back_changed', {
      connectionId: input.connectionId,
      writeBackTodos: nextWriteBackTodos,
      todoWriteBackTitles: nextTodoWriteBackTitles,
    });
    return { connectionId: input.connectionId, writeBackTodos: nextWriteBackTodos, todoWriteBackTitles: nextTodoWriteBackTitles };
  },
});

// The member's switch for reading the names and times of their own meetings (Meetings B1, #3165). Turning it on needs an active connection whose grant carries the events-read scope: the
// member connects again, asking for it (a refusal on Google's consent screen leaves the connection as it was). Turning it off is always allowed. The cache this reads into belongs to the
// meetings module, whose command (`meetings.agenda.set_read_events`) calls this one and deletes the member's cached rows in the same transaction when the switch goes off.
export const calendarReadEventsSet = defineCommand({
  name: 'kernel.calendar.read_events.set',
  input: z.strictObject({ connectionId: zId, enabled: z.boolean() }),
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['user_id', 'status', 'scopes', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.user_id !== userId) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    if (input.enabled) {
      if (row.status !== 'active') throw new DomainError('CALENDAR_NOT_ACTIVE', 409, 'Lịch này không còn hoạt động, hãy kết nối lại');
      if (!canReadEventsWith(row.provider, row.scopes)) throw new DomainError('CALENDAR_READ_SCOPE_MISSING', 409, 'Hãy kết nối lại lịch này và cho phép Ludy đọc tên và giờ cuộc họp trong lịch');
    }
    await ctx.trx.updateTable('ludy_kernel.calendar_connection').set({ read_events: input.enabled }).where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).execute();
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, read_events: input.enabled });
    return { connectionId: input.connectionId, readEvents: input.enabled };
  },
});

export interface WriteBackAction {
  eventId: string;
  externalId: string;
  kind: 'upsert' | 'delete';
  // For an upsert: what to write.
  summary: string | null;
  startsAt: string | null;
  endsAt: string | null;
  // Optional date-only all-day flag + IANA time zone for Google Calendar manual event write-back (#13257).
  allDay?: boolean;
  timeZone?: string;
  // For an upsert: the event asks the provider to make a conference (a Google Meet) for it (C7, #1375). The fingerprint does not include it: a
  // conference is asked for when an event is first written, and the outcome is the booking's (crm.booking.meeting_settle).
  conference: boolean;
  // The fingerprint the link keeps after the call (a delete keeps 'deleted').
  hash: string;
}

// What the worker has to make true at the provider for a connection with write-back on: the member's booking events
// that are new or changed since they were written (insert or patch), and the links whose booking was cancelled
// (delete). An unchanged booking, a link in error that used up its attempts and has not changed, and an event the
// member deleted by hand and that has not changed since, produce nothing.
export const calendarWriteBackPlan = defineQuery({
  name: 'kernel.calendar.writeback_plan',
  input: z.strictObject({ connectionId: zId, now: zInstant.optional(), eventId: zId.optional() }),
  access: 'system',
  handler: async (ctx, input): Promise<{ actions: WriteBackAction[] }> => {
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['user_id', 'status', 'write_back', 'write_back_todos', 'todo_write_back_titles', 'scopes', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!conn || conn.status !== 'active' || !canWriteBackWith(conn.provider, conn.scopes)) return { actions: [] };
    const nowMs = input.now === undefined ? Date.now() : Date.parse(input.now);
    const since = new Date(nowMs - WRITE_BACK_BACK_MS);
    // Slice 2 (#13257): opt-in manual event write-back targets Google Calendar connections only.
    const manualWriteBack = conn.provider === 'google';
    type PlanEvent = { id: string; kind: string; starts_at: Date | string; ends_at: Date | string; time_zone: string; title: string | null; status: string; conference: boolean; all_day: boolean; sync_external: boolean };
    type PlanLink = { event_id: string; external_id: string; state: string; synced_hash: string; attempts: number; updated_at: Date | string };
    // Fast path (#13426): re-check a single planned event immediately before an outbound provider write so an event
    // opted out (sync_external = false), cancelled, removed, or edited mid-batch never sends stale data.
    let singleEvent: PlanEvent | undefined;
    if (input.eventId !== undefined) {
      singleEvent = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event')
        .select(['id', 'kind', 'starts_at', 'ends_at', 'time_zone', 'title', 'status', 'conference', 'all_day', 'sync_external'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.eventId)
        .where('user_id', '=', conn.user_id)
        .where('kind', 'in', ['booking', 'todo', 'manual'])
        .executeTakeFirst();
      if (!singleEvent) return { actions: [] };
      if (singleEvent.kind === 'booking' && !conn.write_back) return { actions: [] };
      if (singleEvent.kind === 'manual' && (!manualWriteBack || (!conn.write_back && singleEvent.status === 'active' && singleEvent.sync_external))) {
        return { actions: [] };
      }
    }
    const needMeetCheck =
      conn.write_back &&
      (singleEvent === undefined || (singleEvent.conference && singleEvent.status === 'active' && (singleEvent.kind === 'booking' || singleEvent.kind === 'manual')));
    // A host with two Google connections that write back has the event written to both, but only one asks for the Meet (C7, #1375): the one connected first, so a
    // booking has one join link and the one the booking records is the one its event holds.
    const meetConnection = needMeetCheck
      ? await ctx.trx
          .selectFrom('ludy_kernel.calendar_connection')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('user_id', '=', conn.user_id)
          .where('provider', '=', 'google')
          .where('status', '=', 'active')
          .where('write_back', '=', true)
          .where(sql<boolean>`scopes @> ARRAY[${GOOGLE_CALENDAR_EVENTS_SCOPE}]::text[]`)
          .orderBy('connected_at')
          .orderBy('id')
          .limit(1)
          .executeTakeFirst()
      : undefined;
    const asksForMeet = meetConnection?.id === input.connectionId;
    const needNotesCheck = conn.write_back_todos && (singleEvent === undefined || (singleEvent.kind === 'todo' && singleEvent.status === 'active'));
    const notesAppOn = needNotesCheck
      ? (await sql<{ on: boolean }>`SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'notes') AS on`.execute(ctx.trx)).rows[0]?.on === true
      : false;
    const actions: WriteBackAction[] = [];
    const linksOf = async (ids: string[]): Promise<Map<string, PlanLink>> => {
      if (ids.length === 0) return new Map();
      const rows = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event_link')
        .select(['event_id', 'external_id', 'state', 'synced_hash', 'attempts', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('connection_id', '=', input.connectionId)
        .where('event_id', 'in', ids)
        .execute();
      return new Map(rows.map((l) => [l.event_id, l]));
    };
    const inBackoff = (link: PlanLink | undefined): boolean => {
      if (!link || link.state !== 'error' || link.attempts <= 0) return false;
      const updatedMs = new Date(link.updated_at).getTime();
      return nowMs - updatedMs < writeBackBackoffMs(link.attempts);
    };
    const deleteNeeded = (link: PlanLink | undefined, window: boolean): boolean => {
      // No link: a write may have reached the provider without its record (a crash between the two), so a booking, todo, or opted-in manual event cancelled
      // in the window is deleted by its derived id; the provider's "not there" is recorded and ends it. Outside the window
      // only a link that says something is there (or a pending pre-write intent) is looked at.
      if (!link) return window;
      if (link.state === 'pending') return true;
      if (link.state === 'written') return link.synced_hash !== DELETED_HASH;
      if (link.state === 'error') {
        if (link.synced_hash !== DELETED_HASH) return true;
        return link.attempts < CALENDAR_LINK_MAX_ATTEMPTS && !inBackoff(link);
      }
      return false;
    };
    const planEvents = (events: PlanEvent[], links: Map<string, PlanLink>, window: boolean, todoTitles: Map<string, string>) => {
      for (const e of events) {
        if (actions.length >= PLAN_LIMIT) return;
        const link = links.get(e.id);
        const externalId = link?.external_id ?? writeBackEventId(ctx.orgId, e.id, input.connectionId);
        if (e.kind === 'manual') {
          if (e.status === 'cancelled') {
            if (deleteNeeded(link, window && manualWriteBack && e.sync_external)) {
              actions.push({ eventId: e.id, externalId, kind: 'delete', summary: null, startsAt: null, endsAt: null, conference: false, hash: DELETED_HASH });
            }
            continue;
          }
          if (!manualWriteBack || !e.sync_external || !conn.write_back) {
            if (deleteNeeded(link, false)) {
              actions.push({ eventId: e.id, externalId, kind: 'delete', summary: null, startsAt: null, endsAt: null, conference: false, hash: DELETED_HASH });
            }
            continue;
          }
          if (!window && (!link || link.state === 'removed')) continue;
          const summary = e.title ?? MANUAL_WRITEBACK_DEFAULT_SUMMARY;
          const hashOpts = e.all_day ? { allDay: true, timeZone: e.time_zone } : undefined;
          const hash = writeBackHash(new Date(e.starts_at), new Date(e.ends_at), summary, hashOpts);
          const unchanged = link !== undefined && link.synced_hash === hash;
          const wantsManualConference = e.conference && asksForMeet;
          // Preserve error attempt cap, backoff, and removed state even while conference is pending so persistent provider refusals never retry unboundedly.
          if (
            unchanged &&
            (link.state === 'removed' ||
              (link.state === 'error' && (link.attempts >= CALENDAR_LINK_MAX_ATTEMPTS || inBackoff(link))) ||
              (!wantsManualConference && link.state === 'written'))
          ) {
            continue;
          }
          actions.push({
            eventId: e.id,
            externalId,
            kind: 'upsert',
            summary,
            startsAt: new Date(e.starts_at).toISOString(),
            endsAt: new Date(e.ends_at).toISOString(),
            ...(e.all_day ? { allDay: true, timeZone: e.time_zone } : {}),
            conference: wantsManualConference,
            hash,
          });
          continue;
        }
        if (e.status === 'cancelled' || (e.kind === 'todo' && !conn.write_back_todos)) {
          if (deleteNeeded(link, window)) actions.push({ eventId: e.id, externalId, kind: 'delete', summary: null, startsAt: null, endsAt: null, conference: false, hash: DELETED_HASH });
          continue;
        }
        if (!window) continue;
        let summary: string | null;
        let wantsMeet = false;
        if (e.kind === 'todo') {
          if (!notesAppOn) continue;
          if (conn.todo_write_back_titles) {
            const title = todoTitles.get(e.id);
            if (title === undefined) continue;
            summary = title;
          } else {
            summary = TODO_WRITEBACK_GENERIC_SUMMARY;
          }
        } else {
          summary = e.title ?? 'Lịch hẹn';
          wantsMeet = e.conference && asksForMeet;
        }
        const hash = writeBackHash(new Date(e.starts_at), new Date(e.ends_at), summary);
        const unchanged = link !== undefined && link.synced_hash === hash;
        // An event that still asks for a conference from this connection is written again, whatever its link says: the connection may have become the elected one after it wrote
        // the event without (the first one went away), or Google had not finished the Meet. The request names the event, so a repeat makes no second Meet, and the settle clears the
        // flag (a settled booking is never asked again).
        if (unchanged && !wantsMeet && (link.state === 'written' || link.state === 'removed' || (link.state === 'error' && (link.attempts >= CALENDAR_LINK_MAX_ATTEMPTS || inBackoff(link))))) continue;
        actions.push({ eventId: e.id, externalId, kind: 'upsert', summary, startsAt: new Date(e.starts_at).toISOString(), endsAt: new Date(e.ends_at).toISOString(), conference: wantsMeet, hash });
      }
    };
    if (singleEvent !== undefined) {
      const inWindow = new Date(singleEvent.ends_at).getTime() > since.getTime();
      const window = inWindow && (singleEvent.kind === 'todo' ? conn.write_back_todos : conn.write_back);
      const links = await linksOf([singleEvent.id]);
      const todoTitles =
        singleEvent.kind === 'todo' && singleEvent.status === 'active' && window && conn.todo_write_back_titles && notesAppOn
          ? await todoWriteBackTitlesOf(ctx, input.connectionId, [singleEvent.id])
          : new Map<string, string>();
      planEvents([singleEvent], links, window, todoTitles);
      return { actions: actions.slice(0, PLAN_LIMIT) };
    }
    const activeKinds: Array<'booking' | 'todo' | 'manual'> = [
      ...(conn.write_back ? (manualWriteBack ? (['booking', 'manual'] as const) : (['booking'] as const)) : []),
      ...(conn.write_back_todos ? (['todo'] as const) : []),
    ];
    // The member's booking, opted-in Google manual, and opted-in to-do events of the last day and ahead, in pages by (start, id), until the plan is full:
    // non-opted-in manual events (sync_external = false) are excluded here so they are never written back.
    let cursor: { startsAt: Date; id: string } | null = null;
    for (let page = 0; page < PLAN_MAX_PAGES && activeKinds.length > 0 && actions.length < PLAN_LIMIT; page++) {
      const after: { startsAt: Date; id: string } | null = cursor;
      const events: PlanEvent[] = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event')
        .select(['id', 'kind', 'starts_at', 'ends_at', 'time_zone', 'title', 'status', 'conference', 'all_day', 'sync_external'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', conn.user_id)
        .where('kind', 'in', activeKinds)
        .where((eb) => eb.or([eb('kind', '<>', 'manual'), eb('sync_external', '=', true)]))
        .where('ends_at', '>', since)
        .$if(after !== null, (q) => q.where((eb) => eb.or([eb('starts_at', '>', (after as { startsAt: Date }).startsAt), eb.and([eb('starts_at', '=', (after as { startsAt: Date }).startsAt), eb('id', '>', (after as { id: string }).id)])])))
        .orderBy('starts_at')
        .orderBy('id')
        .limit(PLAN_PAGE)
        .execute();
      if (events.length === 0) break;
      const activeTodoIds =
        conn.write_back_todos && conn.todo_write_back_titles && notesAppOn
          ? events.filter((e) => e.kind === 'todo' && e.status === 'active').map((e) => e.id)
          : [];
      const todoTitles = await todoWriteBackTitlesOf(ctx, input.connectionId, activeTodoIds);
      planEvents(events, await linksOf(events.map((e) => e.id)), true, todoTitles);
      const last = events[events.length - 1] as PlanEvent;
      cursor = { startsAt: new Date(last.starts_at), id: last.id };
      if (events.length < PLAN_PAGE) break;
    }
    // A written event whose booking/manual/to-do was cancelled and whose delete is still open (however long ago it ended),
    // plus any external manual copies whose sync_external was turned off, and external to-do copies left behind after write_back_todos was switched off: paginate by (ends_at, id).
    type OwedRow = PlanEvent & { external_id: string; state: string; synced_hash: string; attempts: number; updated_at: Date | string };
    let owedCursor: { endsAt: Date; id: string } | null = null;
    for (let page = 0; page < PLAN_MAX_PAGES && actions.length < PLAN_LIMIT; page++) {
      const after: { endsAt: Date; id: string } | null = owedCursor;
      const owed: OwedRow[] = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event_link as l')
        .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.event_id'))
        .select(['e.id', 'e.kind', 'e.starts_at', 'e.ends_at', 'e.time_zone', 'e.title', 'e.status', 'e.conference', 'e.all_day', 'e.sync_external', 'l.external_id', 'l.state', 'l.synced_hash', 'l.attempts', 'l.updated_at'])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.connection_id', '=', input.connectionId)
        .where((eb) =>
          eb.or([
            ...(conn.write_back
              ? [
                  eb.and([eb('e.kind', '=', 'booking'), eb('e.status', '=', 'cancelled'), eb('e.ends_at', '<=', since)]),
                  ...(manualWriteBack
                    ? [
                        eb.and([eb('e.kind', '=', 'manual'), eb('e.status', '=', 'cancelled'), eb('e.ends_at', '<=', since)]),
                        eb.and([
                          eb('e.kind', '=', 'manual'),
                          eb('e.status', '=', 'active'),
                          eb('e.sync_external', '=', true),
                          eb('e.ends_at', '<=', since),
                          eb.or([eb('e.updated_at', '>', eb.ref('l.updated_at')), eb('l.state', 'in', ['error', 'pending'])]),
                        ]),
                        eb.and([eb('e.kind', '=', 'manual'), eb('e.sync_external', '=', false)]),
                      ]
                    : []),
                ]
              : manualWriteBack
                ? [
                    eb.and([
                      eb('e.kind', '=', 'manual'),
                      eb.or([eb('e.status', '=', 'cancelled'), eb('e.sync_external', '=', false)]),
                    ]),
                  ]
                : []),
            ...(conn.write_back_todos
              ? [eb.and([eb('e.kind', '=', 'todo'), eb('e.status', '=', 'cancelled'), eb('e.ends_at', '<=', since)])]
              : [eb('e.kind', '=', 'todo')]),
          ]),
        )
        .where((eb) =>
          eb.or([
            eb('l.state', '=', 'pending'),
            eb.and([eb('l.state', '=', 'written'), eb('l.synced_hash', '<>', DELETED_HASH)]),
            eb.and([
              eb('l.state', '=', 'error'),
              eb.or([eb('l.synced_hash', '<>', DELETED_HASH), eb('l.attempts', '<', CALENDAR_LINK_MAX_ATTEMPTS)]),
            ]),
          ]),
        )
        .$if(after !== null, (q) => q.where((eb) => eb.or([eb('e.ends_at', '>', (after as { endsAt: Date }).endsAt), eb.and([eb('e.ends_at', '=', (after as { endsAt: Date }).endsAt), eb('e.id', '>', (after as { id: string }).id)])])))
        .orderBy('e.ends_at')
        .orderBy('e.id')
        .limit(PLAN_PAGE)
        .execute();
      if (owed.length === 0) break;
      const owedLinks = new Map<string, PlanLink>(owed.map((r) => [r.id, { event_id: r.id, external_id: r.external_id, state: r.state, synced_hash: r.synced_hash, attempts: r.attempts, updated_at: r.updated_at }]));
      planEvents(owed, owedLinks, false, new Map());
      const last = owed[owed.length - 1];
      if (!last || owed.length < PLAN_PAGE) break;
      owedCursor = { endsAt: new Date(last.ends_at), id: last.id };
    }
    return { actions: actions.slice(0, PLAN_LIMIT) };
  },
});

// Records durable write-back intent before calling the external calendar provider (#13427): if the worker crashes
// between external event creation and kernel.calendar.link.record, the deterministic external_id is already persisted
// as a 'pending' link row so both retries (idempotent upsert with zero duplicates) and opt-out/cancellation cleanup
// (remote deletion even after sync_external = false) find it reliably.
export const calendarLinkPrepare = defineCommand({
  name: 'kernel.calendar.link.prepare',
  input: z.strictObject({
    connectionId: zId,
    eventId: zId,
    externalId: z.string().min(5).max(1024),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['user_id', 'status', 'provider', 'scopes', 'write_back', 'write_back_todos'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!conn) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    if (conn.status !== 'active' || !canWriteBackWith(conn.provider, conn.scopes)) {
      return { connectionId: input.connectionId, eventId: input.eventId, prepared: false as const };
    }
    const event = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['id', 'kind', 'status', 'sync_external'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .where('user_id', '=', conn.user_id)
      .where('kind', 'in', ['booking', 'todo', 'manual'])
      .forKeyShare()
      .executeTakeFirst();
    if (!event || event.status !== 'active') {
      return { connectionId: input.connectionId, eventId: input.eventId, prepared: false as const };
    }
    if (event.kind === 'booking' && !conn.write_back) {
      return { connectionId: input.connectionId, eventId: input.eventId, prepared: false as const };
    }
    if (event.kind === 'todo') {
      if (!conn.write_back_todos) {
        return { connectionId: input.connectionId, eventId: input.eventId, prepared: false as const };
      }
      const notesOn = (await sql<{ on: boolean }>`SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'notes') AS on`.execute(ctx.trx)).rows[0]?.on === true;
      if (!notesOn) {
        return { connectionId: input.connectionId, eventId: input.eventId, prepared: false as const };
      }
    }
    if (event.kind === 'manual' && (conn.provider !== 'google' || !conn.write_back || !event.sync_external)) {
      return { connectionId: input.connectionId, eventId: input.eventId, prepared: false as const };
    }
    if (input.externalId !== writeBackEventId(ctx.orgId, input.eventId, input.connectionId)) {
      throw new DomainError('VALIDATION', 422, 'Mã sự kiện trên lịch ngoài không khớp với lịch hẹn này');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event_link')
      .select(['id', 'state', 'synced_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', input.connectionId)
      .where('event_id', '=', input.eventId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      await ctx.trx
        .insertInto('ludy_kernel.calendar_event_link')
        .values({
          org_id: ctx.orgId,
          connection_id: input.connectionId,
          event_id: input.eventId,
          user_id: conn.user_id,
          external_id: input.externalId,
          state: 'pending',
          synced_hash: PENDING_HASH,
          attempts: 0,
          last_error: null,
          updated_at: sql<Date>`pg_catalog.clock_timestamp()`,
        })
        .execute();
    } else if (existing.state === 'removed' || existing.synced_hash === DELETED_HASH) {
      await ctx.trx
        .updateTable('ludy_kernel.calendar_event_link')
        .set({
          state: 'pending',
          synced_hash: PENDING_HASH,
          attempts: 0,
          last_error: null,
          updated_at: sql<Date>`pg_catalog.clock_timestamp()`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }
    ctx.audit({ connection_id: input.connectionId, event_id: input.eventId, prepared: true });
    return { connectionId: input.connectionId, eventId: input.eventId, prepared: true as const };
  },
});

// What the worker did for one booking event on one connection: the link row, its state, the fingerprint it now matches,
// the attempts and a short error code. Audits ids and the state only.
export const calendarLinkRecord = defineCommand({
  name: 'kernel.calendar.link.record',
  input: z.strictObject({
    connectionId: zId,
    eventId: zId,
    externalId: z.string().min(5).max(1024),
    state: z.enum(['written', 'removed', 'error']),
    syncedHash: z.string().min(1).max(100),
    error: z.string().min(1).max(100).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['user_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!conn) throw new DomainError('CALENDAR_NOT_FOUND', 404, 'Không tìm thấy lịch đã kết nối này');
    // Late write-back outcomes after the connection started disconnecting (including member removal/disable) must
    // not recreate links that were already cleared; only CalDAV disconnect cleanup marking an existing link 'removed'
    // updates the row in place, while expired rows still record links so reconnect can clean them up.
    if (conn.status === 'disconnecting' && input.state !== 'removed') {
      return { connectionId: input.connectionId, eventId: input.eventId, state: input.state, skipped: true as const };
    }
    // Only a booking, personal to-do, or manual event of the connection's own member is linked.
    const event = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .where('user_id', '=', conn.user_id)
      .where('kind', 'in', ['booking', 'todo', 'manual'])
      .executeTakeFirst();
    if (!event) throw new DomainError('CALENDAR_EVENT_NOT_FOUND', 404, 'Không tìm thấy sự kiện này trên lịch của bạn');
    // The provider's event id is the one derived from the org, the booking event and the connection, so a link can only name an
    // event Ludy made: the worker deletes events by this id, and the database holds the rule, not just the worker.
    if (input.externalId !== writeBackEventId(ctx.orgId, input.eventId, input.connectionId)) throw new DomainError('VALIDATION', 422, 'Mã sự kiện trên lịch ngoài không khớp với lịch hẹn này');
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event_link')
      .select(['id', 'attempts', 'synced_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', input.connectionId)
      .where('event_id', '=', input.eventId)
      .forUpdate()
      .executeTakeFirst();
    if (conn.status === 'disconnecting' && !existing) {
      return { connectionId: input.connectionId, eventId: input.eventId, state: input.state, skipped: true as const };
    }
    const error = input.state === 'error' ? (input.error ?? 'failed') : null;
    if (existing) {
      // Attempts count failures of one thing to write: a booking that changed (or went from written to deleted) starts again.
      const sameWork = existing.synced_hash === input.syncedHash;
      await ctx.trx
        .updateTable('ludy_kernel.calendar_event_link')
        .set({ state: input.state, synced_hash: input.syncedHash, attempts: input.state === 'error' ? Math.min((sameWork ? existing.attempts : 0) + 1, 1000) : 0, last_error: error, updated_at: sql<Date>`pg_catalog.clock_timestamp()` })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_kernel.calendar_event_link')
        .values({
          org_id: ctx.orgId,
          connection_id: input.connectionId,
          event_id: input.eventId,
          user_id: conn.user_id,
          external_id: input.externalId,
          state: input.state,
          synced_hash: input.syncedHash,
          attempts: input.state === 'error' ? 1 : 0,
          last_error: error,
          updated_at: sql<Date>`pg_catalog.clock_timestamp()`,
        })
        .execute();
    }
    ctx.audit({ connection_id: input.connectionId, event_id: input.eventId, state: input.state, ...(error ? { error } : {}) });
    return { connectionId: input.connectionId, eventId: input.eventId, state: input.state };
  },
});

// The active connections of the org in the context that write bookings or to-dos to the provider (or owe cleanup of external
// to-do copies after opt-out), for the job outbox events queue (kernel.calendar.writeback_plan then plans each). The worker's, as the system.
export const calendarWriteBackConnections = defineQuery({
  name: 'kernel.calendar.writeback_connections',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx): Promise<string[]> => {
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection as c')
      .select('c.id')
      .where('c.org_id', '=', ctx.orgId)
      .where('c.status', '=', 'active')
      .where((eb) =>
        eb.or([
          eb('c.write_back', '=', true),
          eb('c.write_back_todos', '=', true),
          eb.exists(
            eb
              .selectFrom('ludy_kernel.calendar_event_link as l')
              .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.event_id'))
              .select('l.id')
              .whereRef('l.org_id', '=', 'c.org_id')
              .whereRef('l.connection_id', '=', 'c.id')
              .where((ebKind) =>
                ebKind.or([
                  ebKind('e.kind', '=', 'todo'),
                  ebKind.and([
                    ebKind('c.provider', '=', 'google'),
                    ebKind('e.kind', '=', 'manual'),
                    ebKind.or([ebKind('e.status', '=', 'cancelled'), ebKind('e.sync_external', '=', false)]),
                  ]),
                ]),
              )
              .where((eb2) =>
                eb2.or([
                  eb2('l.state', '=', 'pending'),
                  eb2('l.state', '=', 'written'),
                  eb2.and([
                    eb2('l.state', '=', 'error'),
                    eb2.or([eb2('l.synced_hash', '<>', DELETED_HASH), eb2('l.attempts', '<', CALENDAR_LINK_MAX_ATTEMPTS)]),
                  ]),
                ]),
              ),
          ),
        ]),
      )
      .where(
        sql<boolean>`((c.provider = 'google' AND c.scopes @> ARRAY[${GOOGLE_CALENDAR_EVENTS_SCOPE}]::text[]) OR (c.provider = 'microsoft' AND c.scopes @> ARRAY[${MICROSOFT_CALENDAR_WRITE_SCOPE}]::text[]) OR (c.provider = 'caldav' AND c.scopes @> ARRAY[${CALDAV_WRITE_SCOPE}]::text[]))`,
      )
      .orderBy('c.id')
      // Far more than an org has; a connection beyond it is covered by the 15 minute sweep alone.
      .limit(200)
      .execute();
    return rows.map((r) => r.id);
  },
});
// Links of a disconnecting connection whose events may still exist at a CalDAV server (#5521 item 3). Includes both
// written links and error links (even after regular write-back attempts were exhausted), returning an id cursor so the
// worker can skip any single-file permanent error without stalling cleanup of the rest.
export const calendarDisconnectLinks = defineQuery({
  name: 'kernel.calendar.disconnect_links',
  input: z.strictObject({ connectionId: zId, afterId: zId.optional() }),
  access: 'system',
  handler: async (ctx, input): Promise<Array<{ id: string; eventId: string; externalId: string }>> => {
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!conn || conn.status !== 'disconnecting') return [];
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event_link')
      .select(['id', 'event_id', 'external_id'])
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', input.connectionId)
      .where('state', 'in', ['pending', 'written', 'error'])
      .$if(input.afterId !== undefined, (q) => q.where('id', '>', input.afterId as string))
      .orderBy('id')
      .limit(PLAN_LIMIT)
      .execute();
    return rows.map((r) => ({ id: r.id, eventId: r.event_id, externalId: r.external_id }));
  },
});

export interface InboundTodoLink {
  eventId: string;
  externalId: string;
  startsAt: string;
  endsAt: string;
  syncedHash: string;
}

// Active written kind = 'todo' links on an active connection opted into 2-way inbound todo sync:
// - Google/Microsoft (#7086): write_back_todos + read_events + matching write/read scopes;
// - CalDAV (#7763): write_back_todos + caldav.write scope (XML-free GET ludy-<externalId>.ics only).
const INBOUND_TODO_LINKS_LIMIT = 200;
const calendarInboundTodoLinks = defineQuery({
  name: 'kernel.calendar.inbound_todo_links',
  input: z.strictObject({ connectionId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<InboundTodoLink[]> => {
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.calendar_connection')
      .select(['user_id', 'status', 'provider', 'write_back_todos', 'read_events', 'scopes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (
      !conn ||
      conn.status !== 'active' ||
      !conn.write_back_todos ||
      !canWriteBackWith(conn.provider, conn.scopes)
    ) {
      return [];
    }
    if (conn.provider === 'google' || conn.provider === 'microsoft') {
      if (!conn.read_events || !canReadEventsWith(conn.provider, conn.scopes)) return [];
    } else if (conn.provider !== 'caldav') {
      return [];
    }
    const notesAppOn = (await sql<{ on: boolean }>`SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'notes') AS on`.execute(ctx.trx)).rows[0]?.on === true;
    if (!notesAppOn) return [];
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event_link as l')
      .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.event_id'))
      .select(['l.event_id', 'l.external_id', 'l.synced_hash', 'e.starts_at', 'e.ends_at'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.connection_id', '=', input.connectionId)
      .where('l.user_id', '=', conn.user_id)
      .where('l.state', '=', 'written')
      .where('l.synced_hash', '<>', DELETED_HASH)
      .where('e.user_id', '=', conn.user_id)
      .where('e.kind', '=', 'todo')
      .where('e.status', '=', 'active')
      .orderBy('e.starts_at')
      .orderBy('e.id')
      .limit(INBOUND_TODO_LINKS_LIMIT)
      .execute();
    return rows.map((r) => ({
      eventId: r.event_id,
      externalId: r.external_id,
      startsAt: new Date(r.starts_at).toISOString(),
      endsAt: new Date(r.ends_at).toISOString(),
      syncedHash: r.synced_hash,
    }));
  },
});

export const calendarConnectionCommands = [calendarOAuthBegin, calendarOAuthConsume, calendarConnect, calendarDisconnect, calendarFinishDisconnect, calendarWriteBackSet, calendarWriteBackTodosSet, calendarReadEventsSet, calendarLinkPrepare, calendarLinkRecord, calendarMarkFailed, calendarRefresh, calendarReseal, calendarBusyReplace, calendarBusyAdd, calendarLiveTake];
export const calendarConnectionQueries = [calendarCredential, calendarConnectionState, calendarConnections, calendarWriteBackPlan, calendarWriteBackConnections, calendarDisconnectLinks, calendarInboundTodoLinks, calendarConnectionsOf];
