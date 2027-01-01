// Channel connections (ADR-0025, Social plan step S2, issue #232): an org connects a page or account once, and the
// kernel keeps its sealed tokens for every module that publishes to it or reads from it.
//
// Who may do what:
// - Owners and admins connect and disconnect (R2, permission kernel.connection.bind in plan §7.4 terms); every member
//   lists the org's connections. No query ever returns a credential.
// - The command never sees a token: the caller (the OAuth callback, the sandbox route) seals it with the credential
//   broker for the binding (org, provider, account) and passes the envelope, which the credential_put definer
//   stores. Connecting an account that is already connected replaces its tokens on the same connection row.
// - Only the worker reads a credential back (kernel.channel.credential, system actor, credential_get granted to
//   ludy_worker alone), and only while the member who connected the account is still in the org.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  AD_PROVIDERS,
  GOOGLE_PLACE_ID_RE,
  googleReviewLinkOf,
  isAdProviderId,
  isAdWriteProviderId,
  likePattern,
  OTHER_MODULE_PROVIDER_PREFIXES,
  plainLine,
  POS_PROVIDER_KEYS,
  zId,
  zMcpReviewLinks,
  zPosTestState,
  type McpReviewLinks,
  type PosProviderKey,
  type PosTestState,
  type ReviewLinkItem,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  acquireAdvisoryXactLock,
  acquireChannelLocks,
  acquireChannelLocksForStoredRow,
  acquireHubGrantLock,
  acquireOrgChannelHubLock,
  advisoryLockKey,
} from './advisory-lock.ts';
import { eraseConnectionConversations } from './conversation-erase.ts';
import { notifyMembers, ownersAndAdmins, TELEGRAM_CHAT_DISPLACED } from './notifications.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

// One character is enough: X's id is x (#784).
const zProvider = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const zKeyId = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);
// The sealed envelope as base64; its size is checked again by the column (64 KiB).
const zEnvelope = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(90_000);

// Errors the credential_* definers raise, as domain errors. Anything else goes through the runtime's mapping.
function credentialError(error: unknown): never {
  const message = (error as { message?: unknown } | null)?.message;
  switch (message) {
    case 'CHANNEL_NOT_FOUND':
      throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    case 'CHANNEL_NOT_ACTIVE':
      throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
    case 'CHANNEL_OWNER_LEFT':
      throw new DomainError('CHANNEL_OWNER_LEFT', 409, 'Người đã kết nối kênh này không còn quyền quản lý kênh trong tổ chức, hãy kết nối lại');
    case 'CREDENTIAL_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới quản lý được kênh kết nối');
    default:
      throw error;
  }
}

// A fresh hook for a Telegram connection's webhook (#3132): 32 random bytes, base64url, 43 characters.
const newChatHook = (): string => randomBytes(32).toString('base64url');

function requireUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới kết nối được kênh');
  return ctx.actor.userId;
}

// Finance connector channels are bound to one legal entity via external_account_id: accounting_<product> and einvoice_<adapter>
// use `<legalEntityId>`, and marketplace_<adapter> uses `<legalEntityId>:<platform>` (#3910). Returns null for org-wide channels.
function channelLegalEntityId(provider: string, externalAccountId: string): string | null {
  if (provider.startsWith('accounting_') || provider.startsWith('einvoice_')) return externalAccountId.toLowerCase();
  if (provider.startsWith('marketplace_')) {
    const colon = externalAccountId.indexOf(':');
    return (colon === -1 ? externalAccountId : externalAccountId.slice(0, colon)).toLowerCase();
  }
  return null;
}

export const zChannelConnect = z
  .strictObject({
    provider: zProvider,
    // Trimmed before the checks so surrounding whitespace never reaches `channel_connection.external_account_id` and every pod
    // derives the same advisoryLockKey for the account (#5091); a blank value fails `min(1)` after the trim.
    externalAccountId: z.string().trim().min(1, 'External account id must not be blank').max(200),
    displayName: z.string().trim().min(1).max(200),
    scopes: z.array(z.string().min(1).max(200)).max(100),
    expiresAt: z.iso.datetime({ offset: true }).nullable(),
    credential: z.strictObject({ keyId: zKeyId, envelope: zEnvelope }),
    // Keyed hash of the platform user who granted the connection (CV6 #2305, CV2 #2307: Meta's data-deletion callback).
    grantedByHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
    // Public Google Maps Place ID returned by Google Business Profile location metadata (#8180).
    placeId: z.string().regex(GOOGLE_PLACE_ID_RE).nullable().optional(),
    // External OAuth hub reference for disconnect revocation of non-Ads channels (#9255).
    oauthHub: z.strictObject({ slug: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), connectionId: zId }).nullable().optional(),
    // When true, verify under lock before writing that the caller org still holds an active, non-revoking
    // Facebook Page Hub grant with an active owner/admin connector (#13678).
    requireActiveHubGrant: z.boolean().optional(),
  })
  .refine((v) => v.placeId === undefined || v.placeId === null || v.provider === 'google_business', {
    path: ['placeId'],
    message: 'placeId is only allowed for google_business connections',
  })
  .refine((v) => v.oauthHub === undefined || v.oauthHub === null || !isAdProviderId(v.provider), {
    path: ['oauthHub'],
    message: 'oauthHub is only tracked on non-Ads connections',
  });
export type ChannelConnectInput = z.infer<typeof zChannelConnect>;

async function readPostLockTimestamp(trx: CommandContext['trx']): Promise<Date> {
  const { rows } = await sql<{ now: Date }>`SELECT pg_catalog.clock_timestamp() AS now`.execute(trx);
  const raw = rows[0]?.now;
  if (!raw) throw new Error('pg_catalog.clock_timestamp() returned no row');
  return raw instanceof Date ? raw : new Date(raw);
}

// Preserve full PostgreSQL microsecond precision when stamping connected_at after lock release so JS Date ms truncation
// cannot shift connected_at earlier than an inbound notice parked in the same millisecond (#5047).
async function readPostLockTimestampIso(trx: CommandContext['trx']): Promise<string> {
  const { rows } = await sql<{ now: string }>`SELECT pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`.execute(trx);
  const raw = rows[0]?.now;
  if (!raw) throw new Error('pg_catalog.clock_timestamp() returned no row');
  return raw;
}

export const channelConnect = defineCommand({
  name: 'kernel.channel.connect',
  input: zChannelConnect,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    // For Ads write providers, lock the caller's membership row FOR SHARE before acquiring channel locks so
    // concurrent kernel.member.change_role / kernel.member.remove (tenant_member FOR UPDATE -> channel advisory
    // lock -> channel_connection FOR UPDATE) shares the exact tenant_member -> channel lock order and cannot miss
    // an uncommitted connect/reconnect, without stalling member management during cross-org WhatsApp/GitHub App
    // handover waits (#5970).
    if (isAdWriteProviderId(input.provider)) {
      const member = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .forShare()
        .executeTakeFirst();
      if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
      }
    }
    if (!isAdProviderId(input.provider) && input.oauthHub) {
      await acquireHubGrantLock(ctx.trx, input.oauthHub.slug, input.oauthHub.connectionId);
    }
    await acquireChannelLocks(ctx.trx, ctx.orgId, input.provider, input.externalAccountId);
    if (input.provider === 'disbursement_tingee') {
      // Serialize concurrent Tingee disbursement connects per org inside the write transaction so two different
      // clientIds cannot both pass the active-connection check and coexist in ludy_kernel.channel_connection.
      await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('ludy.disbursement_tingee', ctx.orgId.toLowerCase()));
      const activeOther = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['id', 'external_account_id'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', 'disbursement_tingee')
        .where('status', '=', 'active')
        .where('external_account_id', '<>', input.externalAccountId)
        .limit(1)
        .executeTakeFirst();
      if (activeOther) {
        throw new DomainError(
          'DISBURSEMENT_CONNECTION_EXISTS',
          409,
          'Tổ chức đã có kết nối chi hộ Tingee đang hoạt động với Client ID khác; hãy ngắt kết nối cũ trước khi kết nối tài khoản mới',
        );
      }
    }
    // Reconnecting a live connection of the same account keeps its row; a revoked one is history and stays. The
    // member who reconnects becomes its connector, so the credential lives on their membership from now on.
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'status', 'display_name', 'chat_state', 'oauth_hub_slug', 'oauth_hub_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', input.provider)
      .where('external_account_id', '=', input.externalAccountId)
      .where('status', '<>', 'revoked')
      .forUpdate()
      .executeTakeFirst();
    // Re-verify the source Hub grant strictly after acquiring locks and before any write so a concurrent
    // disconnect, connector demotion, or non-grantor admin cannot hijack another admin's unshared Pages (#13678).
    let preservedHubGrantorId: string | null = null;
    if (input.requireActiveHubGrant) {
      if (!input.oauthHub || input.provider !== 'facebook_page' || input.oauthHub.slug !== 'facebook-page') {
        throw new DomainError('CHANNEL_HUB_GRANT_NOT_FOUND', 404, 'Không tìm thấy kết nối Facebook OAuth Hub hợp lệ trong tổ chức này');
      }
      const candidates = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['connected_by', 'oauth_hub_grantor_id'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', 'facebook_page')
        .where('status', '<>', 'revoked')
        .where('oauth_hub_slug', '=', input.oauthHub.slug)
        .where('oauth_hub_connection_id', '=', input.oauthHub.connectionId)
        .where('oauth_hub_revoke_pending', '=', false)
        .limit(50)
        .execute();
      const activeRows = await filterActiveHubGrantRows(ctx.trx, candidates);
      if (activeRows.length === 0) {
        throw new DomainError('CHANNEL_HUB_GRANT_NOT_FOUND', 404, 'Kết nối Facebook OAuth Hub không còn hoạt động trong tổ chức này');
      }
      if (!existing) {
        // Adding a brand-new (not_connected) Page from a Hub grant is strictly limited to the original grantor.
        if (!activeRows.some((r) => r.oauth_hub_grantor_id === userId)) {
          throw new DomainError('CHANNEL_HUB_GRANT_NOT_FOUND', 404, 'Chỉ người đã cấp quyền Facebook này mới thêm được Trang mới từ kết nối này');
        }
        preservedHubGrantorId = userId;
      } else {
        // Reconnecting an existing org Page preserves the original grantor so another admin cannot take it over.
        preservedHubGrantorId =
          activeRows.find((r) => r.oauth_hub_grantor_id === userId)?.oauth_hub_grantor_id ??
          activeRows.find((r) => r.oauth_hub_grantor_id !== null)?.oauth_hub_grantor_id ??
          null;
      }
    }
    const nextHubSlug = isAdProviderId(input.provider) ? null : (input.oauthHub?.slug ?? null);
    const nextHubConnId = isAdProviderId(input.provider) ? null : (input.oauthHub?.connectionId ?? null);
    const nextHubGrantorId =
      isAdProviderId(input.provider) || !input.oauthHub
        ? null
        : input.requireActiveHubGrant
          ? preservedHubGrantorId
          : userId;
    const supersededHub =
      existing &&
      !isAdProviderId(input.provider) &&
      existing.oauth_hub_slug !== null &&
      existing.oauth_hub_connection_id !== null &&
      (existing.oauth_hub_slug !== nextHubSlug || existing.oauth_hub_connection_id !== nextHubConnId)
        ? { slug: existing.oauth_hub_slug, connectionId: existing.oauth_hub_connection_id }
        : null;
    // Read clock_timestamp() strictly after acquiring locks (and, for a new WhatsApp row, strictly after INSERT clears
    // any unique-index wait against an uncommitted org_purge delete) so connected_at cannot predate the previous holder (#3152).
    const now = existing && input.provider === 'whatsapp' ? await readPostLockTimestamp(ctx.trx) : ctx.now;
    const values = {
      display_name: input.displayName,
      scopes: input.scopes,
      expires_at: input.expiresAt,
      status: 'active' as const,
      status_reason: null,
      connected_by: userId,
      // A reconnect is a takeover: the Meta user who granted the connection before no longer holds it, so Meta's data deletion callback
      // (CV6, #2305) does not reach this connection's conversations through them. The connector that knows the new grantor sets it again
      // (Ads connections keep their hash on the ad account table instead).
      granted_by_hash: isAdProviderId(input.provider) ? null : (input.grantedByHash ?? null),
      oauth_hub_slug: nextHubSlug,
      oauth_hub_connection_id: nextHubConnId,
      oauth_hub_grantor_id: nextHubGrantorId,
      oauth_hub_revoke_pending: false,
      oauth_hub_revoke_attempts: 0,
      oauth_hub_revoke_next_at: null,
      // A reconnect is read again at once for what the webhook missed (CV5b, #2329).
      history_synced_at: null,
      // ... also a YouTube channel, whose due time is its own interval (#3134): a reconnect after a refused token must not wait out the hold.
      history_next_at: null,
      refresh_failures: 0,
      refresh_last_error: null,
      refresh_next_at: null,
      updated_at: now,
    };
    let id: string;
    let supersededRevokeQueued = false;
    if (existing) {
      if ((POS_PROVIDER_KEYS as readonly string[]).includes(input.provider)) {
        const prevPosRow = await ctx.trx
          .selectFrom('ludy_kernel.channel_connection')
          .select(['status', 'status_reason'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .executeTakeFirst();
        if (prevPosRow) {
          const prevPos = decodePosStatusState(prevPosRow.status, prevPosRow.status_reason);
          if (prevPos.previewSha256) {
            await unlinkPosPreviewFileIfUnreferenced(ctx.trx, ctx.orgId, existing.id, prevPos.previewSha256);
          }
        }
      }
      const patch: typeof values & { status_changed_at?: Date; place_id?: string | null } = { ...values };
      if (existing.status !== 'active') patch.status_changed_at = now;
      // On a google_business reconnect, overwrite place_id (including null) so a stale Place ID
      // is cleared if Google no longer returns a valid metadata.placeId (#8180).
      if (input.provider === 'google_business') patch.place_id = input.placeId ?? null;
      await ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      id = existing.id;
      // Record a revoked tombstone when replacing an external OAuth hub grant (or switching to direct OAuth)
      // so the worker can revoke the orphaned hub grant after checking cross-org sharing (#9255).
      if (supersededHub) {
        const supersededPatch = await hubRevokePatchOnClose(ctx.trx, ctx.orgId, existing.id, input.provider, supersededHub.slug, supersededHub.connectionId);
        if (supersededPatch.oauth_hub_revoke_pending) {
          supersededRevokeQueued = true;
          await ctx.trx
            .insertInto('ludy_kernel.channel_connection')
            .values({
              org_id: ctx.orgId,
              provider: input.provider,
              external_account_id: input.externalAccountId,
              display_name: existing.display_name,
              scopes: [],
              status: 'revoked',
              status_reason: 'superseded',
              connected_by: userId,
              expires_at: null,
              connected_at: now,
              updated_at: now,
              status_changed_at: now,
              ...supersededPatch,
            })
            .execute();
        }
      }
      // A Telegram connection that answers chats gets a new hook, and so a new secret, with its new token (#3132): the webhook is set again by a job,
      // with the token that was just sealed, and the old hook stays valid until then. A connection being turned off stays as it is.
      if (input.provider === 'telegram' && (existing.chat_state === 'on' || existing.chat_state === 'enabling')) {
        await ctx.trx
          .updateTable('ludy_kernel.channel_connection')
          .set({ chat_hook_next: newChatHook(), chat_state: 'enabling', chat_error: null, chat_changed_at: now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', id)
          .execute();
        await ctx.emit(TELEGRAM_CHAT_QUEUED, { connectionId: id, action: 'enable' });
      }
    } else {
      const row = await ctx.trx
        .insertInto('ludy_kernel.channel_connection')
        .values({
          org_id: ctx.orgId,
          provider: input.provider,
          external_account_id: input.externalAccountId,
          ...values,
          status_changed_at: now,
          place_id: input.provider === 'google_business' ? (input.placeId ?? null) : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((error: unknown) => {
          // A WhatsApp number is connected by a pasted token, which proves no more than that its holder may call the number, so one org holds it at a time:
          // a second org would otherwise receive every message the first org's customers send (the intake finds each connection of the account).
          const pg = error as { code?: string; constraint?: string } | null;
          if (pg?.code === '23505' && pg.constraint === 'channel_connection_whatsapp_account_uq') {
            throw new DomainError('CHANNEL_ACCOUNT_TAKEN', 409, 'Số WhatsApp này đang được một tổ chức khác kết nối. Hãy ngắt kết nối ở đó trước khi kết nối lại ở đây');
          }
          if (pg?.code === '23505' && pg.constraint === 'channel_connection_github_app_installation_uq') {
            throw new DomainError('CHANNEL_ACCOUNT_TAKEN', 409, 'Cài đặt GitHub App này đang được một tổ chức khác sử dụng. Hãy ngắt kết nối ở đó trước khi kết nối lại ở đây');
          }
          throw error;
        });
      id = row.id;
      if (input.provider === 'whatsapp') {
        const postInsertIso = await readPostLockTimestampIso(ctx.trx);
        await ctx.trx
          .updateTable('ludy_kernel.channel_connection')
          .set({
            connected_at: sql<Date>`${postInsertIso}::timestamptz`,
            updated_at: sql<Date>`${postInsertIso}::timestamptz`,
            status_changed_at: sql<Date>`${postInsertIso}::timestamptz`,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', id)
          .execute();
      }
    }
    await sql`SELECT ludy_kernel.credential_put(${id}::uuid, ${input.credential.keyId}, decode(${input.credential.envelope}, 'base64'))`
      .execute(ctx.trx)
      .catch(credentialError);
    if (!isAdProviderId(input.provider) && input.oauthHub) {
      await ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        .set({
          oauth_hub_slug: null,
          oauth_hub_connection_id: null,
          oauth_hub_grantor_id: null,
          oauth_hub_revoke_pending: false,
          oauth_hub_revoke_attempts: 0,
          oauth_hub_revoke_next_at: null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'revoked')
        .where('oauth_hub_revoke_pending', '=', true)
        .where('oauth_hub_slug', '=', input.oauthHub.slug)
        .where('oauth_hub_connection_id', '=', input.oauthHub.connectionId)
        .execute();
    }
    ctx.audit({ connection_id: id, provider: input.provider, reconnected: Boolean(existing), ...(supersededRevokeQueued ? { superseded_hub_revoke: true } : {}) });
    await ctx.emit('kernel.channel.connected', { connection_id: id, provider: input.provider, reconnected: Boolean(existing) });
    return { connectionId: id, reconnected: Boolean(existing) };
  },
});

async function hubRevokePatchOnClose(
  trx: CommandContext['trx'],
  orgId: string,
  connectionId: string,
  provider: string,
  hubSlug: string | null,
  hubConnectionId: string | null,
): Promise<{
  oauth_hub_slug: string | null;
  oauth_hub_connection_id: string | null;
  oauth_hub_grantor_id: string | null;
  oauth_hub_revoke_pending: boolean;
  oauth_hub_revoke_attempts: number;
  oauth_hub_revoke_next_at: Date | null;
}> {
  const cleared = {
    oauth_hub_slug: null,
    oauth_hub_connection_id: null,
    oauth_hub_grantor_id: null,
    oauth_hub_revoke_pending: false,
    oauth_hub_revoke_attempts: 0,
    oauth_hub_revoke_next_at: null,
  };
  if (isAdProviderId(provider) || !hubSlug || !hubConnectionId) return cleared;
  const sibling = await trx
    .selectFrom('ludy_kernel.channel_connection')
    .select('id')
    .where('org_id', '=', orgId)
    .where('id', '<>', connectionId)
    .where('status', '<>', 'revoked')
    .where('oauth_hub_slug', '=', hubSlug)
    .where('oauth_hub_connection_id', '=', hubConnectionId)
    .limit(1)
    .executeTakeFirst();
  if (sibling) return cleared;
  return {
    oauth_hub_slug: hubSlug,
    oauth_hub_connection_id: hubConnectionId,
    oauth_hub_grantor_id: null,
    oauth_hub_revoke_pending: true,
    oauth_hub_revoke_attempts: 0,
    oauth_hub_revoke_next_at: null,
  };
}

export const channelDisconnect = defineCommand({
  name: 'kernel.channel.disconnect',
  // `reason` is for a command that closes a connection for a reason the screen has words for (Ads closes a reading connection whose
  // token can also change campaigns when running ads is switched off, #2294): it becomes the status reason. The API never passes it.
  input: z.strictObject({ connectionId: zId, reason: z.literal('spend_scopes').optional() }),
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    requireUser(ctx);
    // Plain read first (no FOR UPDATE) so the handover and per-org advisory locks are always acquired before any row lock (#3152).
    const target = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'external_account_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!target) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    // An admin/caller limited to specific legal entities (ctx_le_scope without '*') cannot revoke another entity's
    // accounting, e-invoice or marketplace channel via generic channels.disconnect (#3910). Checked before acquiring locks.
    const entityId = channelLegalEntityId(target.provider, target.external_account_id);
    if (entityId !== null) {
      const { rows: scopeRows } = await sql<{ scope: string[] | null }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(ctx.trx);
      const scope = (scopeRows[0]?.scope ?? []).map((entry) => entry.toLowerCase());
      if (!scope.includes('*') && !scope.includes(entityId)) {
        throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
      }
    }
    // Skip cross-org handover locks for an already-revoked row so idempotent disconnect/credential drop never stalls a new holder.
    if (target.status !== 'revoked') {
      await acquireChannelLocksForStoredRow(ctx.trx, ctx.orgId, target.provider, target.external_account_id);
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'status_reason', 'chat_state', 'oauth_hub_slug', 'oauth_hub_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    // A Telegram connection that still receives chats is turned off first (#3132): turning off is what removes the webhook at Telegram, which
    // needs the token this disconnect forgets.
    // One that is no longer active (its token was refused) cannot be asked, so it may go: the webhook is then removed in BotFather.
    if (row.status === 'active' && row.chat_state !== 'off') {
      throw new DomainError('CHAT_IS_ON', 409, 'Hãy tắt nhận tin nhắn của khách trước khi ngắt kết nối kênh này, để Ludy gỡ webhook ở Telegram');
    }
    if (row.status !== 'revoked') {
      if ((POS_PROVIDER_KEYS as readonly string[]).includes(row.provider)) {
        const prevPos = decodePosStatusState(row.status, row.status_reason);
        if (prevPos.previewSha256) {
          await unlinkPosPreviewFileIfUnreferenced(ctx.trx, ctx.orgId, input.connectionId, prevPos.previewSha256);
        }
      }
      const updatedAt = row.provider === 'whatsapp' ? await readPostLockTimestamp(ctx.trx) : ctx.now;
      const hubPatch = await hubRevokePatchOnClose(ctx.trx, ctx.orgId, input.connectionId, row.provider, row.oauth_hub_slug, row.oauth_hub_connection_id);
      await ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        // A Telegram connection that answered chats gives its hook up too (#3132): the webhook at Telegram is left to be removed in BotFather, and a
        // notice that still comes in on it finds no connection and is dropped.
        .set({ status: 'revoked', status_reason: input.reason ?? 'disconnected', refresh_next_at: null, updated_at: updatedAt, status_changed_at: updatedAt, ...hubPatch, chat_state: 'off', chat_hook: null, chat_hook_next: null, chat_bot_id: null, chat_hook_key_id: null, chat_displace_pending: false, chat_hook_rekey_after: null, chat_business: '[]', chat_business_order: '{}' })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
      await ctx.emit('kernel.channel.disconnected', { connection_id: input.connectionId, provider: row.provider });
    }
    // Forget the tokens even when the row was already revoked: a disconnect leaves nothing to decrypt.
    await sql`SELECT ludy_kernel.credential_drop(${input.connectionId}::uuid)`.execute(ctx.trx).catch(credentialError);
    // TikTok Shop buyer chat (#8186): platform buyer-data rule mandates automatic deletion of all threads, messages, and orphan buyer identities on disconnect.
    if (row.provider === 'tiktok_shop') {
      const erased = await eraseConnectionConversations(ctx, input.connectionId);
      ctx.audit({ connection_id: input.connectionId, provider: row.provider, erased_threads: erased.threads, erased_messages: erased.messages, erased_identities: erased.identities });
    }
    // Website live chat widget (#12307): disconnecting an active/non-revoked web_chat channel disables the public widget immediately
    // and invalidates visitor sessions attached to this connection so a later reconnect never desyncs client seq cursors across a new conversation,
    // while repeated disconnect of an already-revoked row stays idempotent.
    if (row.provider === 'web_chat' && row.status !== 'revoked') {
      await ctx.trx
        .updateTable('ludy_kernel.web_chat_widget')
        .set({ enabled: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('enabled', '=', true)
        .execute();
      const convRows = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', '=', input.connectionId)
        .execute();
      if (convRows.length > 0) {
        const ids = convRows.map((r) => r.id);
        await sql`SELECT ludy_kernel.web_chat_sessions_erase_for_conversations(${ids}::uuid[])`.execute(ctx.trx);
      }
    }
    return { connectionId: input.connectionId, status: 'revoked' as const };
  },
});

// A provider refused a connection's token (expired or revoked on the platform): the connection becomes 'expired' until
// an owner or admin reconnects it. Run by provider jobs (system actor) in their own transaction, through ctx.run.
export const channelMarkExpired = defineCommand({
  name: 'kernel.channel.mark_expired',
  // ifVersion: the connection's updated_at the caller saw; a connection changed since (reconnected with a new token)
  // is left alone.
  input: z.strictObject({ connectionId: zId, reason: z.string().min(1).max(200), ifVersion: z.iso.datetime({ offset: true }).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'status_reason', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    if (row.status !== 'active') return { connectionId: input.connectionId, status: row.status };
    // Compared at millisecond precision, the precision the caller read it at.
    if (input.ifVersion && Math.floor(row.updated_at.getTime()) !== Date.parse(input.ifVersion)) return { connectionId: input.connectionId, status: row.status };
    if ((POS_PROVIDER_KEYS as readonly string[]).includes(row.provider)) {
      const prevPos = decodePosStatusState(row.status, row.status_reason);
      if (prevPos.previewSha256) {
        await unlinkPosPreviewFileIfUnreferenced(ctx.trx, ctx.orgId, input.connectionId, prevPos.previewSha256);
      }
    }
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ status: 'expired', status_reason: input.reason, refresh_next_at: null, updated_at: ctx.now, status_changed_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    await ctx.emit('kernel.channel.expired', { connection_id: input.connectionId, provider: row.provider, reason: input.reason });
    return { connectionId: input.connectionId, status: 'expired' as const };
  },
});

// A platform's own data deletion request (Meta's callback for Ads, plan docs/plan/ads.md section 9, #2219): the connection is
// closed as a disconnect closes it, and its tokens are forgotten, but by the worker as the system, not by a member. Run once
// per connection; one already closed only has its credential dropped again.
export const channelRevokeByPlatform = defineCommand({
  name: 'kernel.channel.revoke_by_platform',
  // `reason` 'account_erased' is for the erasure of an ad account whose write grant is another person's than the requester's: the platform's deletion request
  // is not that person's, so the connection is closed under its own reason and the revoke at the platform is held for it (ads W2-1, #2296).
  input: z.strictObject({ connectionId: zId, reason: z.literal('account_erased').optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    // Plain read first (no FOR UPDATE) so the handover and per-org advisory locks are always acquired before any row lock (#3152).
    const target = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'external_account_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!target) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    // Skip cross-org handover locks for an already-revoked row so idempotent disconnect/credential drop never stalls a new holder.
    if (target.status !== 'revoked') {
      await acquireChannelLocksForStoredRow(ctx.trx, ctx.orgId, target.provider, target.external_account_id);
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'oauth_hub_slug', 'oauth_hub_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    if (row.status !== 'revoked') {
      const updatedAt = row.provider === 'whatsapp' ? await readPostLockTimestamp(ctx.trx) : ctx.now;
      const hubPatch = await hubRevokePatchOnClose(ctx.trx, ctx.orgId, input.connectionId, row.provider, row.oauth_hub_slug, row.oauth_hub_connection_id);
      await ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        // The ad account's name and the permissions its token held go with the token: what a revoked connection keeps is its
        // platform id and the time it closed.
        .set({ status: 'revoked', status_reason: input.reason ?? 'platform_deletion', display_name: 'Deleted', scopes: [], refresh_next_at: null, updated_at: updatedAt, status_changed_at: updatedAt, ...hubPatch })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
      await ctx.emit('kernel.channel.disconnected', { connection_id: input.connectionId, provider: row.provider });
    }
    await sql`SELECT ludy_kernel.credential_drop(${input.connectionId}::uuid)`.execute(ctx.trx).catch(credentialError);
    if (row.provider === 'tiktok_shop') {
      const erased = await eraseConnectionConversations(ctx, input.connectionId);
      ctx.audit({ connection_id: input.connectionId, provider: row.provider, erased_threads: erased.threads, erased_messages: erased.messages, erased_identities: erased.identities });
    }
    // Website live chat widget (#12307): disconnecting an active/non-revoked web_chat channel disables the public widget immediately
    // and invalidates visitor sessions attached to this connection so a later reconnect never desyncs client seq cursors across a new conversation,
    // while repeated disconnect of an already-revoked row stays idempotent.
    if (row.provider === 'web_chat' && row.status !== 'revoked') {
      await ctx.trx
        .updateTable('ludy_kernel.web_chat_widget')
        .set({ enabled: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('enabled', '=', true)
        .execute();
      const convRows = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', '=', input.connectionId)
        .execute();
      if (convRows.length > 0) {
        const ids = convRows.map((r) => r.id);
        await sql`SELECT ludy_kernel.web_chat_sessions_erase_for_conversations(${ids}::uuid[])`.execute(ctx.trx);
      }
    }
    return { connectionId: input.connectionId, status: 'revoked' as const };
  },
});

// An ads write connection whose connector is no longer an owner or admin of the org (removed, demoted or disabled), closed by the revoke sweep as the
// system (ads W2-1, #2296): its token can no longer be used (credential_get refuses it), so it would sit in Ludy for ever while the person's permission at
// the platform stays valid. Closing it drops the credential, which the ads module's trigger on that table copies into the sealed holding of the revoke, in
// the same transaction; the revoke runs from there. Only ads write connections are closed this way, and only while the connector is gone, as the
// database says under the row's lock (channel_connector_gone): a connector who is still an owner or admin leaves the connection as it is.
export const channelCloseOrphan = defineCommand({
  name: 'kernel.channel.close_orphan',
  input: z.strictObject({ connectionId: zId }),
  // R2 and external like the member's own disconnect: closing it feeds the revoke sweep, which calls the platform.
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    if (!isAdWriteProviderId(row.provider)) throw new DomainError('CHANNEL_NOT_ORPHAN', 409, 'Chỉ kết nối chạy quảng cáo mới đóng được theo cách này');
    if (row.status === 'revoked') return { connectionId: input.connectionId, closed: false };
    const { rows } = await sql<{ gone: boolean }>`SELECT ludy_kernel.channel_connector_gone(${input.connectionId}::uuid) AS gone`.execute(ctx.trx);
    if (rows[0]?.gone !== true) return { connectionId: input.connectionId, closed: false };
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ status: 'revoked', status_reason: 'member_left', refresh_next_at: null, updated_at: ctx.now, status_changed_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    await ctx.emit('kernel.channel.disconnected', { connection_id: input.connectionId, provider: row.provider });
    await sql`SELECT ludy_kernel.credential_drop(${input.connectionId}::uuid)`.execute(ctx.trx).catch(credentialError);
    ctx.audit({ connection_id: input.connectionId, provider: row.provider });
    return { connectionId: input.connectionId, closed: true };
  },
});

// Connecting through a provider's OAuth dialog (Social plan §3.5, S6.1): the API hashes a fresh state and starts an
// attempt for the signed-in owner or admin; the browser comes back with the state, and the same member finishes the
// attempt once, which hands out its PKCE verifier. Both run in the oauth_state_* definers, which bind the attempt to
// the org and user in context; the commands never see the state itself, only its hash.
const zStateHash = z.string().regex(/^sha256:[0-9a-f]{64}$/);
// 10 minutes, the longest a user takes in a provider's dialog.
const OAUTH_ATTEMPT_SECONDS = 600;

function oauthError(error: unknown): never {
  const message = (error as { message?: unknown } | null)?.message;
  switch (message) {
    case 'OAUTH_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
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

export const channelOAuthBegin = defineCommand({
  name: 'kernel.channel.oauth_begin',
  input: z.strictObject({ provider: zProvider, stateHash: zStateHash, codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/).nullable() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const { rows } = await sql<{ id: string }>`
      SELECT ludy_kernel.oauth_state_create(${input.provider}, ${input.stateHash}, ${input.codeVerifier}, ${OAUTH_ATTEMPT_SECONDS}::integer) AS id`
      .execute(ctx.trx)
      .catch(oauthError);
    const attemptId = rows[0]?.id;
    if (!attemptId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    // The audit row names the attempt and provider only: never the hash or the verifier.
    ctx.audit({ attempt_id: attemptId, provider: input.provider });
    return { attemptId, expiresAt: new Date(ctx.now.getTime() + OAUTH_ATTEMPT_SECONDS * 1000).toISOString() };
  },
});

export const channelOAuthConsume = defineCommand({
  name: 'kernel.channel.oauth_consume',
  input: z.strictObject({ provider: zProvider, stateHash: zStateHash }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const { rows } = await sql<{ code_verifier: string | null }>`
      SELECT code_verifier FROM ludy_kernel.oauth_state_consume(${input.provider}, ${input.stateHash})`
      .execute(ctx.trx)
      .catch(oauthError);
    if (rows.length !== 1) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    ctx.audit({ provider: input.provider });
    return { codeVerifier: rows[0]?.code_verifier ?? null };
  },
});

export const CHANNEL_REFRESH_BACKOFF_THRESHOLD = 3;
export const CHANNEL_REFRESH_BACKOFF_SECONDS = [3600, 6 * 3600, 24 * 3600] as const;
const HTTP_STATUS_ERROR_CODE = /^(?:[45]\d{2}|HTTP_[45]\d{2})$/;
const KNOWN_REFRESH_ERROR_CODES = new Set([
  'NETWORK',
  'BAD_ANSWER',
  'UNKNOWN',
  'UNEXPECTED_ERROR',
  'NO_ACCESS_TOKEN',
  'CHANNEL_OWNER_LEFT',
  '-32',
  '-124',
  '-201',
  '-216',
  '-230',
  '-9999',
  '-14001',
  '-14005',
  '-14014',
  '-14020',
  '1',
  '2',
  '4',
  '10',
  '17',
  '32',
  '102',
  '200',
  '613',
  '10000',
  '10002',
  '99999',
  '105001',
  '105002',
  '36004004',
  'invalid_client',
  'invalid_request',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'temporarily_unavailable',
  'server_error',
  'rate_limit_exceeded',
  'too_many_requests',
  'access_denied',
  'internal_error',
  'service_unavailable',
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'dailyLimitExceeded',
  'backendError',
  'internalError',
  'authError',
  'AUTH_TYPE_UNSUPPORTED',
  'IncompleteSignature',
  'InvalidParameter',
  'InvalidAppKey',
  'IllegalAppKey',
  'AppKeyNotFound',
  'InvalidTimestamp',
  'ApiCallLimit',
  'AppCallLimit',
  'Isp.MissingParameter',
  'Isv.MissingParameter',
  'UnknownError',
  'error_auth',
  'common.error_auth',
  'error_permission',
  'error_server',
  'error_param',
  'error_network',
  'error_sign',
  'error_data',
  'error_busi',
  'error_not_found',
  'error_rate_limit',
  'error_too_many_requests',
]);

/** Maps HTTP 4xx/5xx and known provider/internal failure codes to themselves, collapsing anything else to 'UNKNOWN' so provider payloads or tokens cannot leak. */
export function sanitizeChannelRefreshError(raw: string): string {
  const trimmed = raw.trim();
  if (HTTP_STATUS_ERROR_CODE.test(trimmed) || KNOWN_REFRESH_ERROR_CODES.has(trimmed)) return trimmed;
  return 'UNKNOWN';
}

/** Returns the backoff delay in seconds for a consecutive failure count, 0 before the threshold. */
export function channelRefreshBackoffSeconds(consecutiveFailures: number): number {
  if (consecutiveFailures < CHANNEL_REFRESH_BACKOFF_THRESHOLD) return 0;
  const idx = Math.min(consecutiveFailures - CHANNEL_REFRESH_BACKOFF_THRESHOLD, CHANNEL_REFRESH_BACKOFF_SECONDS.length - 1);
  return CHANNEL_REFRESH_BACKOFF_SECONDS[idx] ?? 24 * 3600;
}

// A provider job renewed a connection's tokens (Social plan S6.4): the new credential is sealed in and the expiry
// moves, in one transaction, so a rotated single-use refresh token is never lost to a half-done write. ifVersion is the
// connection's updated_at the refresh started from; a connection changed since (reconnected, disconnected, expired) is
// left alone, and the answer says so: the caller then drops the new tokens.
export const channelRefresh = defineCommand({
  name: 'kernel.channel.refresh',
  input: z.strictObject({
    connectionId: zId,
    ifVersion: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }).nullable(),
    credential: z.strictObject({ keyId: zKeyId, envelope: zEnvelope }),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    // Compared at millisecond precision, the precision the caller read it at.
    if (row.status !== 'active' || Math.floor(row.updated_at.getTime()) !== Date.parse(input.ifVersion)) {
      return { connectionId: input.connectionId, refreshed: false };
    }
    await sql`SELECT ludy_kernel.credential_put(${input.connectionId}::uuid, ${input.credential.keyId}, decode(${input.credential.envelope}, 'base64'))`
      .execute(ctx.trx)
      .catch(credentialError);
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({
        expires_at: input.expiresAt,
        updated_at: ctx.now,
        refresh_failures: 0,
        refresh_last_error: null,
        refresh_next_at: null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, provider: row.provider });
    return { connectionId: input.connectionId, refreshed: true };
  },
});

// Records a transient or unknown channel token refresh failure (#4251, #5094): increments the consecutive failure
// counter across alternating sanitized codes, schedules exponential backoff (1h -> 6h -> 24h cap) once
// consecutiveFailures reaches 3, and leaves updated_at untouched so concurrent authorize/mark_expired ifVersion checks
// are not disrupted.
export const channelRefreshFail = defineCommand({
  name: 'kernel.channel.refresh_fail',
  input: z.strictObject({
    connectionId: zId,
    ifVersion: z.iso.datetime({ offset: true }),
    code: z.string().refine((v) => v === v.trim() && sanitizeChannelRefreshError(v) === v, 'Unsupported refresh error code'),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'updated_at', 'expires_at', 'refresh_failures', 'refresh_last_error', 'refresh_next_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    if (row.status !== 'active' || Math.floor(row.updated_at.getTime()) !== Date.parse(input.ifVersion)) {
      return { connectionId: input.connectionId, recorded: false, failures: row.refresh_failures, backoffSeconds: 0, nextAt: null, enteredBackoff: false };
    }
    const failures = row.refresh_failures + 1;
    let backoffSeconds = channelRefreshBackoffSeconds(failures);
    let nextAt: string | null = null;
    if (backoffSeconds > 0) {
      const nowMs = ctx.now.getTime();
      let nextMs = nowMs + backoffSeconds * 1000;
      let skipBackoff = false;
      // Threads (7-day horizon) refreshes with its access token itself (no separate refresh token): keep at least one
      // sweep window (15m before expiry) whenever backoff would land past or too close to an unexpired token's end.
      // Providers with separate refresh tokens and short horizons (Zalo 6h, TikTok 2h, X 30m, GBP 15m) keep full backoff.
      if (row.provider === 'threads' && row.expires_at !== null) {
        const expMs = new Date(row.expires_at).getTime();
        const windowEnd = expMs - 15 * 60_000;
        if (expMs > nowMs && nextMs > windowEnd) {
          if (windowEnd > nowMs) {
            nextMs = windowEnd;
            backoffSeconds = Math.max(1, Math.round((nextMs - nowMs) / 1000));
          } else {
            // Inside the final 15 minutes before expiry: leave next_at null so the next 10-minute sweep gets one
            // last attempt before expiry; once expired, normal backoff applies.
            skipBackoff = true;
            backoffSeconds = 0;
          }
        }
      }
      nextAt = skipBackoff ? null : new Date(nextMs).toISOString();
    }
    const enteredBackoff = row.refresh_next_at === null && nextAt !== null;
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({
        refresh_failures: failures,
        refresh_last_error: input.code,
        refresh_next_at: nextAt,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, code: input.code, failures, backoff_seconds: backoffSeconds });
    return { connectionId: input.connectionId, recorded: true, failures, backoffSeconds, nextAt, enteredBackoff };
  },
});

// Stores a credential sealed again with the current key after a rotation (#776), for the worker's reseal sweep. The
// envelope is replaced only while it is still the one the worker read (its key id and the sha256 of its bytes): a
// reconnect or refresh in between sealed a newer one, even with the old key on a replica not yet restarted, and the
// answer says nothing was changed. The connection's version is left alone,
// so a refresh about to compare it is not turned away.
export const channelReseal = defineCommand({
  name: 'kernel.channel.reseal',
  input: z.strictObject({ connectionId: zId, fromKeyId: zKeyId, fromEnvelopeSha256: z.string().regex(/^[0-9a-f]{64}$/), credential: z.strictObject({ keyId: zKeyId, envelope: zEnvelope }) }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status !== 'active') return { connectionId: input.connectionId, resealed: false };
    const { rows } = await sql<{ key_id: string; envelope_sha256: string }>`
      SELECT key_id, encode(sha256(envelope), 'hex') AS envelope_sha256 FROM ludy_kernel.credential_get(${input.connectionId}::uuid)`
      .execute(ctx.trx)
      .catch(credentialError);
    const stored = rows[0];
    if (!stored || stored.key_id !== input.fromKeyId || stored.envelope_sha256 !== input.fromEnvelopeSha256 || input.fromKeyId === input.credential.keyId) {
      return { connectionId: input.connectionId, resealed: false };
    }
    await sql`SELECT ludy_kernel.credential_put(${input.connectionId}::uuid, ${input.credential.keyId}, decode(${input.credential.envelope}, 'base64'))`
      .execute(ctx.trx)
      .catch(credentialError);
    // Key ids only: they name a key without revealing it.
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, from_key_id: input.fromKeyId, key_id: input.credential.keyId });
    return { connectionId: input.connectionId, resealed: true };
  },
});

export interface ChannelConnectionView {
  id: string;
  provider: string;
  externalAccountId: string;
  displayName: string;
  scopes: string[];
  status: 'active' | 'expired' | 'revoked' | 'error';
  statusReason: string | null;
  connectedBy: string;
  expiresAt: string | null;
  connectedAt: string;
  // Whether the connection also answers customers' private chats (Telegram, #3132): off, enabling, on or disabling; and the code of the last
  // attempt that failed (only while off), for the screen to word.
  chatState: 'off' | 'enabling' | 'on' | 'disabling';
  chatError: string | null;
  // When the state last changed: a switch standing for minutes was lost, and the screen offers it again.
  chatChangedAt: string | null;
  // The business accounts a Telegram bot is connected to (#3191), for the screen to name: `ref` is a short fingerprint a member of the org may name to
  // allow or stop an account, never the platform's id.
  chatBusiness: Array<{ ref: string; name: string | null; username: string | null; enabled: boolean; canReply: boolean; approved: boolean }>;
  // Last sanitized refresh failure code, consecutive failure count, and next retry timestamp when in backoff (#4251).
  refreshError: string | null;
  refreshFailures: number;
  refreshNextAt: string | null;
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

// The org's connections, live ones first. Never a credential: the columns are listed, not selected with *.
export const channelsList = defineQuery({
  name: 'kernel.channel.list',
  input: z.object({
    includeRevoked: z.boolean().optional(),
    includeEmail: z.boolean().optional(),
    includeMessaging: z.boolean().optional(),
    provider: zProvider.optional(),
    connectionId: zId.optional(),
  }),
  access: ALL,
  handler: async (ctx: QueryContext, input): Promise<ChannelConnectionView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'external_account_id', 'display_name', 'scopes', 'status', 'status_reason', 'connected_by', 'expires_at', 'connected_at', 'chat_state', 'chat_error', 'chat_changed_at', 'chat_business', 'refresh_last_error', 'refresh_failures', 'refresh_next_at'])
      .where('org_id', '=', ctx.orgId);
    if (input.provider) q = q.where('provider', '=', input.provider);
    if (input.connectionId) q = q.where('id', '=', input.connectionId);
    // Social and messaging channels only: the connections of other modules are left out before the limit, so they never crowd a channel out (the one list of their provider prefixes, with the reason for each, is
    // OTHER_MODULE_PROVIDER_PREFIXES in @ludy/kernel-contract, shared with Social's own channel lists).
    for (const prefix of OTHER_MODULE_PROVIDER_PREFIXES) q = q.where('provider', 'not like', likePattern(prefix));
    q = q
      // Nor an ad account's (AD_PROVIDERS, ADR-0040 / ADR-0043): the ads module lists it with its settings; using the
      // explicit list instead of `%\_ads` keeps any Social provider whose id ends in `_ads` visible (#2249).
      .where('provider', 'not in', [...AD_PROVIDERS])
      // Nor the Inbox's email connection (#2439): it is made by the first customer mail and is not a place to publish. The screen that limits which
      // channels a member may read (includeEmail) lists it, since reading email is one of those channels.
      .where('provider', input.includeEmail ? 'is not' : '<>', input.includeEmail ? null : 'email')
      // Nor a messaging-only channel's (WhatsApp #3131, bio inquiry #6828, TikTok Shop buyer chat #8186), which never publishes: the composer and every Social picker would offer a channel nothing can post to.
      // The Channels screen and the Inbox ask for it (includeMessaging), and a member's channel access list (includeEmail) has it with the rest.
      .where('provider', input.includeEmail || input.includeMessaging ? 'is not' : '<>', input.includeEmail || input.includeMessaging ? null : 'whatsapp')
      .where('provider', input.includeEmail || input.includeMessaging ? 'is not' : '<>', input.includeEmail || input.includeMessaging ? null : 'bio_inquiry')
      .where('provider', input.includeEmail || input.includeMessaging ? 'is not' : '<>', input.includeEmail || input.includeMessaging ? null : 'web_inquiry')
      .where('provider', input.includeEmail || input.includeMessaging ? 'is not' : '<>', input.includeEmail || input.includeMessaging ? null : 'landing_page')
      .where('provider', input.includeEmail || input.includeMessaging ? 'is not' : '<>', input.includeEmail || input.includeMessaging ? null : 'web_chat')
      .where('provider', input.includeEmail || input.includeMessaging ? 'is not' : '<>', input.includeEmail || input.includeMessaging ? null : 'tiktok_shop');
    if (!input.includeRevoked) q = q.where('status', '<>', 'revoked');
    const rows = await q.orderBy(sql`status = 'revoked'`).orderBy('connected_at', 'desc').limit(500).execute();
    const seesBusiness = ctx.actor.type === 'user' && (ctx.role === 'owner' || ctx.role === 'admin');
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      externalAccountId: r.external_account_id,
      displayName: r.display_name,
      scopes: r.scopes,
      status: r.status,
      statusReason: r.status_reason,
      connectedBy: r.connected_by,
      expiresAt: iso(r.expires_at),
      connectedAt: iso(r.connected_at) ?? '',
      chatState: r.chat_state as ChannelConnectionView['chatState'],
      chatError: r.chat_error,
      chatChangedAt: iso(r.chat_changed_at),
      chatBusiness: seesBusiness
        ? parseBusinessAccounts(r.chat_business).map((a) => ({ ref: businessRef(a.id), name: a.name, username: a.username, enabled: a.enabled, canReply: a.canReply, approved: a.approved }))
        : [],
      refreshError: r.refresh_last_error,
      refreshFailures: r.refresh_failures,
      refreshNextAt: iso(r.refresh_next_at),
    }));
  },
});

export interface SealedChannelCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  // base64
  envelope: string;
}

// The sealed credential of an active connection, for provider jobs in the worker. The caller opens it with the
// credential broker for the binding returned here and drops the plaintext after the call.
// Note (#5970): ludy_kernel.credential_get intentionally checks `status = 'active'` and NOT `expires_at < now()`
// because channel_connection.expires_at records access-token expiry for refreshable channels while the sealed
// credential holds the longer-lived refresh token (channel_refresh_due / channel-refresh.ts / credential-reseal.ts).
// Ads and other non-refreshable connections transition `status` to `'expired'` via kernel.channel.mark_expired.
export const channelCredential = defineQuery({
  name: 'kernel.channel.credential',
  input: z.strictObject({ connectionId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<SealedChannelCredential> => {
    const { rows } = await sql<{ key_id: string; envelope: Buffer; provider: string; external_account_id: string }>`
      SELECT key_id, envelope, provider, external_account_id FROM ludy_kernel.credential_get(${input.connectionId}::uuid)`
      .execute(ctx.trx)
      .catch(credentialError);
    const row = rows[0];
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    return { provider: row.provider, externalAccountId: row.external_account_id, keyId: row.key_id, envelope: row.envelope.toString('base64') };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Telegram bot chats (#3132, plan docs/plan/conversations-channels.md section 4.2). A Telegram connection already holds the bot token (to
// post to a channel); an owner or admin may also turn on "answer chats", which points the bot's webhook at this deployment. The platform call
// is the worker's (it alone opens the token); these commands say what to do and record what came of it. The hook (the connection's address in
// the webhook path) is a capability: it is never in an audit row, an event or a command result, only in the one query the worker reads.
//
// The state machine (channel_connection.chat_state): off, enabling (chat_hook_next is being set at Telegram by a job), on (chat_hook is live),
// disabling (a job is deleting the webhook). A new hook (a first turn on, or a reconnect with a new token) is put in chat_hook_next and replaces
// chat_hook only once the worker has set it at Telegram, so the old webhook stays valid meanwhile and no message in between is lost. A job that was
// lost leaves a switch standing: after CHAT_RETRY_AFTER_MS the same command asks again, so the screen never stays stuck.
// ---------------------------------------------------------------------------------------------------------------------

export const TELEGRAM_CHAT_QUEUED = 'kernel.channel.chat_queued';
const zChatAction = z.enum(['enable', 'disable']);
const zChatCode = z.string().regex(/^[A-Za-z0-9_.:-]{1,60}$/);
const zHookFp = z.string().regex(/^[0-9a-f]{16}$/);
// A switch whose job has not recorded its answer after this long is asked again.
const CHAT_RETRY_AFTER_MS = 2 * 60_000;
// A short fingerprint of a hook: lets a job say which hook it set without the hook travelling back in a command's input.
const hookFp = (hook: string): string => createHash('sha256').update(hook).digest('hex').slice(0, 16);
type ChatState = ChannelConnectionView['chatState'];

// Turns the chats of a Telegram connection on or off. On puts a fresh hook in chat_hook_next (so turning off and on again rotates the address)
// and hands the worker the setWebhook call; off keeps the hooks until the worker has deleted the webhook. A connection that is no longer active
// (its token was refused) cannot be asked of Telegram: turning it off is done here, and the webhook is left to be removed in BotFather.
// R2 and external: the call it leads to reaches Telegram.
export const channelTelegramChatSet = defineCommand({
  name: 'kernel.channel.telegram_chat_set',
  input: z.strictObject({ connectionId: zId, on: z.boolean() }),
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ chatState: ChatState }> => {
    requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'chat_state', 'chat_changed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    if (row.provider !== 'telegram') throw new DomainError('CHAT_NOT_SUPPORTED', 409, 'Kênh này không nhận tin nhắn riêng của khách');
    const state = row.chat_state as ChatState;
    const stale = row.chat_changed_at === null || ctx.now.getTime() - row.chat_changed_at.getTime() > CHAT_RETRY_AFTER_MS;
    const update = (set: Record<string, unknown>) =>
      ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        .set({ ...set, chat_changed_at: ctx.now } as never)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
    if (input.on) {
      if (row.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
      if (state === 'on' || (state === 'enabling' && !stale)) return { chatState: state };
      if (state === 'disabling' && !stale) throw new DomainError('CHAT_BUSY', 409, 'Đang tắt nhận tin nhắn, hãy thử lại sau ít giây');
      await update({ chat_hook_next: newChatHook(), chat_state: 'enabling', chat_error: null, chat_bot_id: null });
      await ctx.emit(TELEGRAM_CHAT_QUEUED, { connectionId: input.connectionId, action: 'enable' });
      ctx.audit({ connection_id: input.connectionId, action: 'enable' });
      return { chatState: 'enabling' };
    }
    if (state === 'off') {
      // Nothing is set at Telegram: only a failed attempt's message is cleared.
      await ctx.trx.updateTable('ludy_kernel.channel_connection').set({ chat_error: null }).where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).execute();
      return { chatState: 'off' };
    }
    if (row.status !== 'active') {
      await update({ chat_hook: null, chat_hook_next: null, chat_state: 'off', chat_bot_id: null, chat_hook_key_id: null, chat_displace_pending: false, chat_hook_rekey_after: null, chat_error: null });
      ctx.audit({ connection_id: input.connectionId, action: 'disable', local: true });
      return { chatState: 'off' };
    }
    if (state === 'disabling' && !stale) return { chatState: state };
    await update({ chat_state: 'disabling' });
    await ctx.emit(TELEGRAM_CHAT_QUEUED, { connectionId: input.connectionId, action: 'disable' });
    ctx.audit({ connection_id: input.connectionId, action: 'disable' });
    return { chatState: 'disabling' };
  },
});

export interface TelegramChatWork {
  action: 'call' | 'none';
  // The hook to set (an enable), for the worker to build the webhook address and its secret from. In memory only: never logged or stored.
  hook?: string;
  // Pending next hook when disabling mid-rotation (`chat_hook` and `chat_hook_next` both set), so getWebhookInfo matches either hook of this connection.
  alternateHook?: string;
  // Its fingerprint, which the worker hands back to say which hook it set.
  hookFp?: string;
  // Latest persisted chat_changed_at read alongside rekey/reconcile work under lock.
  changedAt?: string;
  // Expected bot id recorded on the connection when rekeying, used to skip if the channel reconnected to another bot while acquiring the lock.
  expectedBotId?: string;
  // The bots the org's other connections already answer chats with: the same bot cannot have two webhooks.
  takenBotIds?: string[];
}

// What the worker's job is to do for a connection. An enable sets the hook being set (chat_hook_next); when the live hook changed while the worker
// was at it (`usedHookFp` is the one it set), it is to set the live one again. A disable needs no hook. `none` when the connection moved on since
// the event (turned off again, disconnected, inactive). A query, so its answer (the hook) is never an audit row.
export const channelTelegramChatWork = defineQuery({
  name: 'kernel.channel.telegram_chat_work',
  input: z.strictObject({ connectionId: zId, action: zChatAction, usedHookFp: zHookFp.optional(), rekey: z.boolean().optional() }),
  access: 'system',
  handler: async (ctx, input): Promise<TelegramChatWork> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'chat_state', 'chat_hook', 'chat_hook_next', 'chat_bot_id', 'chat_changed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!row || row.provider !== 'telegram' || row.status !== 'active') return { action: 'none' };
    if (input.action === 'disable') {
      if (row.chat_state !== 'disabling') return { action: 'none' };
      const hook = row.chat_hook ?? row.chat_hook_next;
      const alternateHook = row.chat_hook && row.chat_hook_next && row.chat_hook !== row.chat_hook_next ? row.chat_hook_next : undefined;
      return { action: 'call', ...(hook ? { hook, hookFp: hookFp(hook) } : {}), ...(alternateHook ? { alternateHook } : {}) };
    }
    const hook = input.rekey
      ? row.chat_state === 'on' && row.chat_hook
        ? row.chat_hook
        : null
      : row.chat_state === 'enabling' && row.chat_hook_next
        ? row.chat_hook_next
        : row.chat_state === 'on' && row.chat_hook && input.usedHookFp && hookFp(row.chat_hook) !== input.usedHookFp
          ? row.chat_hook
          : null;
    if (!hook) return { action: 'none' };
    const others = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('chat_bot_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '<>', input.connectionId)
      .where('provider', '=', 'telegram')
      .where('status', '=', 'active')
      .where('chat_state', 'in', ['enabling', 'on'])
      .where('chat_bot_id', 'is not', null)
      .execute();
    return {
      action: 'call',
      hook,
      hookFp: hookFp(hook),
      ...(input.rekey && row.chat_changed_at ? { changedAt: row.chat_changed_at.toISOString() } : {}),
      ...(input.rekey && row.chat_bot_id ? { expectedBotId: row.chat_bot_id } : {}),
      takenBotIds: others.flatMap((o) => (o.chat_bot_id ? [o.chat_bot_id] : [])),
    };
  },
});

// What came of the worker's call. An enable that worked makes the hook being set the live one (and remembers the bot); one that failed leaves the
// old live hook (a reconnect that did not take) or none, with the code for the screen to word. A disable ends with no hook, failed or not: nothing
// is received any more either way. Applies only while the connection is still in the state the call was for, and an enable only if the hook it set is
// still the one wanted (`hookFp`): `hookChanged` tells the job to look again. The code is code-shaped: what Telegram says in words never lands in a row.
export const channelTelegramChatRecord = defineCommand({
  name: 'kernel.channel.telegram_chat_record',
  input: z.strictObject({ connectionId: zId, action: zChatAction, outcome: z.enum(['done', 'failed']), botId: z.string().regex(/^[0-9]{3,20}$/).optional(), code: zChatCode.optional(), hookFp: zHookFp.optional(), hookKeyId: zKeyId.optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ applied: boolean; hookChanged: boolean; chatState: ChatState | null; changedAt: string | null }> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['chat_state', 'chat_hook', 'chat_hook_next'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    const state = (row?.chat_state ?? null) as ChatState | null;
    const skipped = (hookChanged = false) => ({ applied: false, hookChanged, chatState: state, changedAt: null });
    if (!row) return skipped();
    const set = (values: Record<string, unknown>) =>
      ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        .set({ ...values, chat_changed_at: ctx.now } as never)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
    const failure = input.outcome === 'failed' ? (input.code ?? 'FAILED') : null;
    if (input.action === 'disable') {
      if (state !== 'disabling') return skipped();
      await set({ chat_hook: null, chat_hook_next: null, chat_state: 'off', chat_bot_id: null, chat_hook_key_id: null, chat_displace_pending: false, chat_hook_rekey_after: null, chat_error: failure });
      ctx.audit({ connection_id: input.connectionId, action: 'disable', outcome: input.outcome, ...(failure ? { code: failure } : {}) });
      return { applied: true, hookChanged: false, chatState: 'off', changedAt: ctx.now.toISOString() };
    }
    if (state === 'enabling' && row.chat_hook_next) {
      if (input.hookFp && hookFp(row.chat_hook_next) !== input.hookFp) return skipped(true);
      if (input.outcome === 'done') {
        await set({ chat_hook: row.chat_hook_next, chat_hook_next: null, chat_state: 'on', chat_error: null, chat_bot_id: input.botId ?? null, chat_hook_key_id: input.hookKeyId ?? null, chat_displace_pending: true, chat_hook_rekey_after: null });
      } else if (row.chat_hook) {
        await set({ chat_hook_next: null, chat_state: 'on', chat_error: failure });
      } else {
        await set({ chat_hook: null, chat_hook_next: null, chat_state: 'off', chat_bot_id: null, chat_hook_key_id: null, chat_displace_pending: false, chat_hook_rekey_after: null, chat_error: failure });
      }
      ctx.audit({ connection_id: input.connectionId, action: 'enable', outcome: input.outcome, ...(failure ? { code: failure } : {}) });
      return { applied: true, hookChanged: false, chatState: input.outcome === 'done' || row.chat_hook ? 'on' : 'off', changedAt: ctx.now.toISOString() };
    }
    // The worker set a hook that is no longer the live one (a newer enable finished first): it is to set the live one again.
    return skipped(state === 'on' && row.chat_hook !== null && input.hookFp !== undefined && hookFp(row.chat_hook) !== input.hookFp);
  },
});

// Records that a live Telegram webhook's secret was re-registered under the deployment's current credential key
// without changing the hook id (#3150 item 1). Only applies while the connection is active, on and still holds that hook.
export const channelTelegramChatRekeyRecord = defineCommand({
  name: 'kernel.channel.telegram_chat_rekey_record',
  input: z.strictObject({ connectionId: zId, hookFp: zHookFp, hookKeyId: zKeyId, botId: z.string().regex(/^[0-9]{3,20}$/).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ applied: boolean; displaceAt: string | null }> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'chat_state', 'chat_hook', 'chat_bot_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.provider !== 'telegram' || row.status !== 'active' || row.chat_state !== 'on' || !row.chat_hook || hookFp(row.chat_hook) !== input.hookFp) {
      return { applied: false, displaceAt: null };
    }
    if (input.botId && row.chat_bot_id && row.chat_bot_id !== input.botId) {
      return { applied: false, displaceAt: null };
    }
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ chat_hook_key_id: input.hookKeyId, chat_hook_rekey_after: null, chat_displace_pending: true, chat_changed_at: ctx.now, ...(input.botId ? { chat_bot_id: input.botId } : {}) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, action: 'rekey' });
    return { applied: true, displaceAt: ctx.now.toISOString() };
  },
});

// Records the timestamp of a transient rekey failure so subsequent sweeps put failed rows behind untouched ones
// without starving the fleet (#3150 item 1).
export const channelTelegramChatRekeyRetry = defineCommand({
  name: 'kernel.channel.telegram_chat_rekey_retry',
  input: z.strictObject({ connectionId: zId, hookFp: zHookFp }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ marked: boolean }> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'chat_state', 'chat_hook'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.provider !== 'telegram' || row.status !== 'active' || row.chat_state !== 'on' || !row.chat_hook || hookFp(row.chat_hook) !== input.hookFp) {
      return { marked: false };
    }
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ chat_hook_rekey_after: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, action: 'rekey_retry' });
    return { marked: true };
  },
});

// Marks a Telegram connection off when another org registered a webhook for the same bot (#3150 item 2), notifying
// owners and admins without exposing anything about the other org. Skips if this org switched the bot on later than takenAt.
export const channelTelegramChatDisplaced = defineCommand({
  name: 'kernel.channel.telegram_chat_displaced',
  input: z.strictObject({ connectionId: zId, botId: z.string().regex(/^[0-9]{3,20}$/), takenAt: z.iso.datetime({ offset: true }).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ displaced: boolean; conflictState?: 'on' | 'enabling' | 'disabling'; conflictChangedAt?: string }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'chat_state', 'chat_bot_id', 'chat_changed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (
      !row ||
      row.provider !== 'telegram' ||
      row.status !== 'active' ||
      (row.chat_bot_id !== input.botId && !(row.chat_bot_id === null && row.chat_state === 'on')) ||
      (row.chat_state !== 'on' && row.chat_state !== 'enabling' && row.chat_state !== 'disabling')
    ) {
      return { displaced: false };
    }
    if (input.takenAt && row.chat_changed_at && row.chat_changed_at.getTime() > Date.parse(input.takenAt)) {
      return {
        displaced: false,
        conflictState: row.chat_state as 'on' | 'enabling' | 'disabling',
        conflictChangedAt: row.chat_changed_at.toISOString(),
      };
    }
    const disabling = row.chat_state === 'disabling';
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ chat_hook: null, chat_hook_next: null, chat_state: 'off', chat_bot_id: null, chat_hook_key_id: null, chat_displace_pending: false, chat_hook_rekey_after: null, chat_error: disabling ? null : 'BOT_TAKEN_OVER', chat_changed_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, action: 'displaced', code: disabling ? 'DISABLED' : 'BOT_TAKEN_OVER' });
    if (!disabling) {
      await notifyMembers(ctx, {
        kind: TELEGRAM_CHAT_DISPLACED,
        users: await ownersAndAdmins(ctx),
        // Each displacement notifies admins even if re-enabled and displaced again inside the same millisecond (#3150).
        key: `telegram_chat_displaced:${input.connectionId}:${ctx.now.toISOString()}:${randomUUID()}`,
        subject: { type: 'kernel.channel_connection', id: input.connectionId },
        detail: {},
        required: true,
      });
    }
    return { displaced: true };
  },
});

// Clears chat_displace_pending once every displaced peer org connection for this bot has been notified (#3150 item 2).
export const channelTelegramChatDisplacedAck = defineCommand({
  name: 'kernel.channel.telegram_chat_displaced_ack',
  input: z.strictObject({ connectionId: zId, botId: z.string().regex(/^[0-9]{3,20}$/), checkedAt: z.iso.datetime({ offset: true }).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ cleared: boolean }> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'chat_state', 'chat_bot_id', 'chat_changed_at', 'chat_displace_pending'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || !row.chat_displace_pending || row.provider !== 'telegram' || row.status !== 'active' || row.chat_state !== 'on' || row.chat_bot_id !== input.botId) {
      return { cleared: false };
    }
    if (input.checkedAt && row.chat_changed_at && row.chat_changed_at.getTime() > Date.parse(input.checkedAt)) {
      return { cleared: false };
    }
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ chat_displace_pending: false })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, action: 'displace_ack' });
    return { cleared: true };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Telegram Business mode (#3191, plan section 4.2). An owner with Telegram Premium connects the bot to their own account in Telegram's settings; Telegram
// then sends `business_connection` updates (connected, edited, disconnected), and the bot receives that account's customer chats. The connections a
// bot has are kept on the connection as a small list, written only from such an update the webhook route verified; the core stores a business message
// only while the list says its business connection is enabled.
// ---------------------------------------------------------------------------------------------------------------------

const zBusinessAccount = z.strictObject({
  // Telegram's business connection id: printable ASCII, no space.
  id: z.string().regex(/^[!-~]{1,100}$/),
  // The business account's own Telegram user id.
  userId: z.string().regex(/^-?\d{1,20}$/),
  name: z.string().max(200).nullable(),
  // The account's @username, unique on Telegram: what lets an owner tell their own account from a stranger who wears the same name.
  username: z.string().regex(/^[A-Za-z0-9_]{1,64}$/).nullable(),
  canReply: z.boolean(),
  enabled: z.boolean(),
  // An owner or admin of the org allowed this account's chats in. Telegram lets any Premium user connect a bot that has Business Mode on, so an account
  // Telegram reports is not yet one the org chose: nothing of it is stored until a person allows it, and only a person can.
  approved: z.boolean(),
});
export type TelegramBusinessAccount = z.infer<typeof zBusinessAccount>;
// What Telegram tells of an account; ordering metadata (updateId, date) lives separately in chat_business_order so
// chat_business keeps its strict historical shape for rolling upgrades and rollbacks (#3150).
const zBusinessReport = zBusinessAccount.omit({ approved: true }).extend({
  date: z.number().int().nonnegative().max(10_000_000_000).optional(),
  updateId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
const zBusinessOrderEntry = z.strictObject({
  updateId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  date: z.number().int().nonnegative().max(10_000_000_000).optional(),
  seenAt: z.number().int().nonnegative().max(10_000_000_000).optional(),
  removedAt: z.number().int().nonnegative().max(10_000_000_000).optional(),
});
type BusinessOrderEntry = z.infer<typeof zBusinessOrderEntry>;
// A short fingerprint of an account's id for the screen to name it by (the id itself stays on the server).
export const businessRef = (id: string): string => createHash('sha256').update(`telegram.business:${id}`).digest('hex').slice(0, 12);
export const TELEGRAM_BUSINESS_ACCOUNTS_MAX = 10;

// The accounts a connection holds. An entry that is not a whole account is dropped, never half read.
export function parseBusinessAccounts(value: unknown): TelegramBusinessAccount[] {
  const list = typeof value === 'string' ? safeJson(value) : value;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const parsed = zBusinessAccount.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}
function parseBusinessOrder(value: unknown): Record<string, BusinessOrderEntry> {
  const raw = typeof value === 'string' ? safeJson(value) : value;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, BusinessOrderEntry> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[0-9a-f]{12}$/.test(k)) continue;
    const parsed = zBusinessOrderEntry.safeParse(v);
    if (parsed.success) out[k] = parsed.data;
  }
  return out;
}
const MAX_BUSINESS_ORDER_HISTORY = 32;
// Telegram resets Update.update_id randomly after >= 7 days without updates; after 6 days treat smaller update_ids as a possible new sequence.
const TELEGRAM_UPDATE_ID_RESET_SECS = 6 * 86_400;

function businessOrderRecency(entry: BusinessOrderEntry): number {
  return Math.max(entry.removedAt ?? 0, entry.seenAt ?? 0, entry.date ?? 0);
}

function pruneBusinessOrder(order: Record<string, BusinessOrderEntry>, accounts: readonly TelegramBusinessAccount[]): Record<string, BusinessOrderEntry> {
  const active = new Set(accounts.map((a) => businessRef(a.id)));
  const out: Record<string, BusinessOrderEntry> = {};
  const history: [string, BusinessOrderEntry][] = [];
  for (const [k, v] of Object.entries(order)) {
    if (active.has(k)) out[k] = v;
    else history.push([k, v]);
  }
  history.sort(([, a], [, b]) => businessOrderRecency(a) - businessOrderRecency(b) || (a.updateId ?? 0) - (b.updateId ?? 0));
  for (const [k, v] of history.slice(-MAX_BUSINESS_ORDER_HISTORY)) {
    out[k] = v;
  }
  return out;
}
// Telegram's BusinessConnection.date is connection creation time and may stay unchanged across updates on the same id,
// so Update.update_id is authoritative within Telegram's 6-day sequence window; after >= 6 days without updates Telegram
// can choose a random update_id (possibly lower), so non-exact-duplicate updates with non-older dates are allowed again.
function isStaleBusinessUpdate(
  prev: BusinessOrderEntry | undefined,
  incomingUpdateId: number | undefined,
  incomingDate: number | undefined,
  nowUnix: number,
  opts: { sameId: boolean; previouslyRemoved: boolean },
): boolean {
  if (!prev) return false;
  const elapsed = prev.seenAt !== undefined ? nowUnix - prev.seenAt : (prev.date !== undefined && incomingDate !== undefined ? incomingDate - prev.date : 0);
  const updateIdSeqActive = elapsed < TELEGRAM_UPDATE_ID_RESET_SECS;
  if (incomingUpdateId !== undefined && prev.updateId !== undefined) {
    if (incomingUpdateId === prev.updateId) return true;
    if (incomingUpdateId < prev.updateId && updateIdSeqActive) return true;
  }
  if (incomingUpdateId === undefined && prev.updateId !== undefined && opts.sameId) return true;
  if ((prev.updateId === undefined || !opts.sameId || !updateIdSeqActive) && prev.date !== undefined && incomingDate !== undefined) {
    return opts.previouslyRemoved && incomingUpdateId === undefined ? incomingDate <= prev.date : incomingDate < prev.date;
  }
  return false;
}
const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// Records what Telegram said about one business connection: a new account is added, a known one updated (also to disabled, which stops its messages
// coming in). Only for a Telegram connection that is active and has chats on or being switched: anything else was sent to a hook that no longer
// counts. At most TELEGRAM_BUSINESS_ACCOUNTS_MAX accounts: a new one when the list is full replaces the oldest unapproved disconnected one, else is refused. The
// audit row holds the state and the right, never an id or a name.
export const channelTelegramBusinessRecord = defineCommand({
  name: 'kernel.channel.telegram_business_record',
  input: z.strictObject({ connectionId: zId, account: zBusinessReport }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ applied: boolean }> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'chat_state', 'chat_business', 'chat_business_order'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.provider !== 'telegram' || row.status !== 'active' || row.chat_state === 'off') return { applied: false };
    const accounts = parseBusinessAccounts(row.chat_business);
    const order = parseBusinessOrder(row.chat_business_order);
    const nowUnix = Math.floor(ctx.now.getTime() / 1000);
    const { date: incomingDate, updateId: incomingUpdateId, ...reportFields } = input.account;
    const byId = accounts.findIndex((a) => a.id === reportFields.id);
    // Deduplicate unapproved entries by userId so a stranger disconnecting/reconnecting cannot fill multiple slots (#3150 item 7).
    const byUser = byId >= 0 ? -1 : accounts.findIndex((a) => !a.approved && a.userId === reportFields.userId);
    const at = byId >= 0 ? byId : byUser;
    let account: TelegramBusinessAccount;
    let next: TelegramBusinessAccount[];
    let entryOrder: BusinessOrderEntry | undefined;
    if (at >= 0) {
      const existing = accounts[at] as TelegramBusinessAccount;
      const prev = order[businessRef(existing.id)];
      const prevByIncomingId = byId < 0 ? order[businessRef(reportFields.id)] : undefined;
      // Reject stale out-of-order updates using Telegram Update.update_id (within 6-day sequence window) with date fallback (#3150 item 6).
      if (
        isStaleBusinessUpdate(prev, incomingUpdateId, incomingDate, nowUnix, { sameId: byId >= 0, previouslyRemoved: false }) ||
        isStaleBusinessUpdate(prevByIncomingId, incomingUpdateId, incomingDate, nowUnix, { sameId: true, previouslyRemoved: true })
      ) {
        return { applied: false };
      }
      const nextUpdateId = incomingUpdateId ?? prev?.updateId;
      const nextDate = incomingDate ?? prev?.date;
      if (nextUpdateId !== undefined || nextDate !== undefined) {
        entryOrder = { ...(nextUpdateId !== undefined ? { updateId: nextUpdateId } : {}), ...(nextDate !== undefined ? { date: nextDate } : {}), seenAt: nowUnix };
      }
      // A known connection keeps what the org decided when its id and userId still match; a new connection id starts unapproved.
      const approved = byId >= 0 && existing.userId === reportFields.userId ? existing.approved : false;
      if (byId < 0 && prev) {
        order[businessRef(existing.id)] = { ...prev, removedAt: nowUnix };
      }
      account = { ...reportFields, approved };
      next = accounts.map((a, i) => (i === at ? account : a));
    } else {
      const prevRemoved = order[businessRef(reportFields.id)];
      if (isStaleBusinessUpdate(prevRemoved, incomingUpdateId, incomingDate, nowUnix, { sameId: true, previouslyRemoved: true })) {
        return { applied: false };
      }
      account = { ...reportFields, approved: false };
      if (incomingUpdateId !== undefined || incomingDate !== undefined) {
        entryOrder = { ...(incomingUpdateId !== undefined ? { updateId: incomingUpdateId } : {}), ...(incomingDate !== undefined ? { date: incomingDate } : {}), seenAt: nowUnix };
      }
      if (accounts.length < TELEGRAM_BUSINESS_ACCOUNTS_MAX) {
        next = [...accounts, account];
      } else {
        // Full: never evict approved accounts (even when disabled) or active unapproved accounts; only reuse an unapproved disconnected slot (#3150 item 7).
        const gone = accounts.findIndex((a) => !a.approved && !a.enabled);
        if (gone < 0) return { applied: false };
        const evictedRef = businessRef((accounts[gone] as TelegramBusinessAccount).id);
        if (order[evictedRef]) {
          order[evictedRef] = { ...order[evictedRef], removedAt: nowUnix };
        }
        next = [...accounts.filter((_, i) => i !== gone), account];
      }
    }
    const nextOrder = pruneBusinessOrder(order, next);
    if (entryOrder) nextOrder[businessRef(account.id)] = entryOrder;
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ chat_business: JSON.stringify(next), chat_business_order: JSON.stringify(nextOrder) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, action: 'business', enabled: account.enabled, can_reply: account.canReply, approved: account.approved });
    return { applied: true };
  },
});

// An owner or admin allows an account's chats in, or stops them (#3191). Telegram lets any Premium user connect a bot that has Business Mode on, and
// the bot's name is public, so the accounts Telegram reports are not the org's own until a person says so: a new one stores nothing until then, and
// stopping one ends its messages at once. The account is named by `ref`, a fingerprint the screen was given; the audit row holds the choice and the ref.
export const channelTelegramBusinessAllow = defineCommand({
  name: 'kernel.channel.telegram_business_allow',
  input: z
    .strictObject({ connectionId: zId, ref: z.string().regex(/^[0-9a-f]{12}$/), allow: z.boolean(), dismiss: z.boolean().optional() })
    .refine((v) => !(v.allow && v.dismiss), 'cannot allow and dismiss together'),
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ approved: boolean }> => {
    requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'chat_business', 'chat_business_order'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    if (row.provider !== 'telegram') throw new DomainError('CHAT_NOT_SUPPORTED', 409, 'Kênh này không nhận tin nhắn riêng của khách');
    const accounts = parseBusinessAccounts(row.chat_business);
    const at = accounts.findIndex((a) => businessRef(a.id) === input.ref);
    if (at < 0) throw new DomainError('BUSINESS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản Telegram Business này');
    const existing = accounts[at] as TelegramBusinessAccount;
    if (input.dismiss) {
      if (existing.approved) {
        throw new DomainError('BUSINESS_ACCOUNT_APPROVED', 409, 'Hãy ngừng nhận tin tài khoản này trước khi gỡ khỏi danh sách');
      }
      const next = accounts.filter((_, i) => i !== at);
      const rawOrder = parseBusinessOrder(row.chat_business_order);
      const dismissedRef = businessRef(existing.id);
      const dismissedOrder = rawOrder[dismissedRef];
      if (dismissedOrder) {
        rawOrder[dismissedRef] = { ...dismissedOrder, removedAt: Math.floor(ctx.now.getTime() / 1000) };
      }
      const nextOrder = pruneBusinessOrder(rawOrder, next);
      await ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        .set({ chat_business: JSON.stringify(next), chat_business_order: JSON.stringify(nextOrder) })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
      ctx.audit({ connection_id: input.connectionId, action: 'business_dismiss', ref: input.ref });
      return { approved: false };
    }
    const next = accounts.map((a, i) => (i === at ? { ...a, approved: input.allow } : a));
    await ctx.trx.updateTable('ludy_kernel.channel_connection').set({ chat_business: JSON.stringify(next) }).where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).execute();
    ctx.audit({ connection_id: input.connectionId, action: input.allow ? 'business_allow' : 'business_stop', ref: input.ref });
    return { approved: input.allow };
  },
});

// Whether a business message that named a connection Ludy may not know is to be looked up at Telegram (#3224): true only for an active Telegram connection
// whose chats are not off and whose list holds no account with that id. A listed one, whether enabled, off or not yet allowed, is known: what Telegram told
// is kept, and a person's choice is never replaced by a second look. Names nothing of the account.
export const channelTelegramBusinessKnown = defineQuery({
  name: 'kernel.channel.telegram_business_known',
  input: z.strictObject({ connectionId: zId, id: z.string().regex(/^[!-~]{1,100}$/) }),
  access: 'system',
  handler: async (ctx, input): Promise<{ lookup: boolean }> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'chat_state', 'chat_business'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!row || row.provider !== 'telegram' || row.status !== 'active' || row.chat_state === 'off') return { lookup: false };
    return { lookup: !parseBusinessAccounts(row.chat_business).some((a) => a.id === input.id) };
  },
});

const REVIEW_LINKS_MAX = 50;

// Active Google Business Profile locations with a verified Place ID for building review write links (#8180).
// Projects only connectionId, scrubbed displayName, and `https://search.google.com/local/writereview?placeid=<id>`:
// never external_account_id, credentials, tokens, connected_by, or inactive connections.
export async function activeGoogleReviewLinks(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<ReviewLinkItem[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'display_name', 'place_id'])
    .where('org_id', '=', ctx.orgId)
    .where('provider', '=', 'google_business')
    .where('status', '=', 'active')
    .where('place_id', 'is not', null)
    .orderBy('connected_at', 'asc')
    .orderBy('id', 'asc')
    .limit(REVIEW_LINKS_MAX)
    .execute();
  const out: ReviewLinkItem[] = [];
  for (const row of rows) {
    if (!row.place_id || !GOOGLE_PLACE_ID_RE.test(row.place_id)) continue;
    const label = plainLine(row.display_name, 120) || 'Google Business';
    out.push({
      connectionId: row.id,
      displayName: label,
      reviewUrl: googleReviewLinkOf(row.place_id),
    });
  }
  return out;
}

// Company-grant MCP read of the org's active Google Business Profile review links (`ludy_review_link`, #8180).
// Owner/admin company grants only: refuses member-bound grants and browser sessions.
// Returns only connectionId, plainLine displayName, reviewUrl, and tainted: true; zero tokens, external_account_id, or customer PII.
const mcpReviewLinks = defineQuery({
  name: 'kernel.mcp.review_links',
  input: z.strictObject({}),
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<McpReviewLinks> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const locations = await activeGoogleReviewLinks(ctx);
    return zMcpReviewLinks.parse({ locations, tainted: true });
  },
});

// System-only sync of a TikTok Shop buyer-chat channel (#8186) from an authorized `marketplace_tiktok_shop` connection.
// Runs inside `finance.marketplace_connection.authorize_complete` so seller authorization activates Hộp thư without a second OAuth flow,
// inheriting `connected_by` from the authorized marketplace connection so member removal / demotion revokes both together.
const channelSyncMarketplaceChat = defineCommand({
  name: 'kernel.channel.sync_marketplace_chat',
  input: z.strictObject({
    sourceConnectionId: zId,
    provider: z.literal('tiktok_shop'),
    externalAccountId: z.string().min(1).max(200),
    displayName: z.string().min(1).max(200),
    scopes: z.array(z.string().min(1).max(120)).max(20),
    expiresAt: z.iso.datetime({ offset: true }).nullable(),
    credential: z.strictObject({ keyId: zKeyId, envelope: zEnvelope }),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.sourceConnectionId }),
  handler: async (ctx, input): Promise<{ connectionId: string; reconnected: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const source = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status', 'connected_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceConnectionId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!source || source.provider !== 'marketplace_tiktok_shop' || source.status !== 'active') {
      throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kết nối sàn TikTok Shop đang hoạt động');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', input.provider)
      .where('external_account_id', '=', input.externalAccountId)
      .where('status', '<>', 'revoked')
      .forUpdate()
      .executeTakeFirst();
    const values = {
      display_name: input.displayName,
      scopes: input.scopes,
      status: 'active' as const,
      status_reason: null,
      connected_by: source.connected_by,
      expires_at: input.expiresAt ? new Date(input.expiresAt) : null,
      connected_at: ctx.now,
      updated_at: ctx.now,
      refresh_last_error: null,
      refresh_failures: 0,
      refresh_next_at: null,
    };
    let id: string;
    if (existing) {
      id = existing.id;
      const patch: typeof values & { status_changed_at?: Date } = { ...values };
      if (existing.status !== 'active') patch.status_changed_at = ctx.now;
      await ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', id)
        .execute();
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_kernel.channel_connection')
        .values({ org_id: ctx.orgId, provider: input.provider, external_account_id: input.externalAccountId, ...values, status_changed_at: ctx.now })
        .returning('id')
        .executeTakeFirstOrThrow();
      id = inserted.id;
    }
    await sql`SELECT ludy_kernel.credential_put(${id}::uuid, ${input.credential.keyId}, decode(${input.credential.envelope}, 'base64'))`
      .execute(ctx.trx)
      .catch(credentialError);
    ctx.audit({ connection_id: id, source_connection_id: input.sourceConnectionId, provider: input.provider, reconnected: Boolean(existing) });
    return { connectionId: id, reconnected: Boolean(existing) };
  },
});

const HUB_REVOKE_MAX_ATTEMPTS = 20;
const HUB_REVOKE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const HUB_REVOKE_MAX_BACKOFF_SECONDS = 6 * 3600;

export const channelHubRevokeSettle = defineCommand({
  name: 'kernel.channel.hub_revoke_settle',
  input: z.strictObject({
    connectionId: zId,
    outcome: z.enum(['revoked', 'gone', 'shared', 'abandoned']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    await acquireOrgChannelHubLock(ctx.trx, ctx.orgId);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'oauth_hub_slug', 'oauth_hub_revoke_pending'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status !== 'revoked' || !row.oauth_hub_revoke_pending) {
      return { settled: false };
    }
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({
        oauth_hub_slug: null,
        oauth_hub_connection_id: null,
        oauth_hub_grantor_id: null,
        oauth_hub_revoke_pending: false,
        oauth_hub_revoke_attempts: 0,
        oauth_hub_revoke_next_at: null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, hub_slug: row.oauth_hub_slug, outcome: input.outcome });
    return { settled: true };
  },
});

export const channelHubRevokeFail = defineCommand({
  name: 'kernel.channel.hub_revoke_fail',
  input: z.strictObject({
    connectionId: zId,
    errorCode: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
    retryAt: z.iso.datetime({ offset: true }).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ exhausted: boolean; nextAt: string | null }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    await acquireOrgChannelHubLock(ctx.trx, ctx.orgId);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'oauth_hub_slug', 'oauth_hub_revoke_pending', 'oauth_hub_revoke_attempts', 'status_changed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status !== 'revoked' || !row.oauth_hub_revoke_pending) {
      return { exhausted: false, nextAt: null };
    }
    const attempts = row.oauth_hub_revoke_attempts + 1;
    const ageMs = ctx.now.getTime() - new Date(row.status_changed_at).getTime();
    if (attempts >= HUB_REVOKE_MAX_ATTEMPTS || ageMs >= HUB_REVOKE_MAX_AGE_MS) {
      await ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        .set({
          oauth_hub_slug: null,
          oauth_hub_connection_id: null,
          oauth_hub_grantor_id: null,
          oauth_hub_revoke_pending: false,
          oauth_hub_revoke_attempts: 0,
          oauth_hub_revoke_next_at: null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
      ctx.audit({ connection_id: input.connectionId, provider: row.provider, hub_slug: row.oauth_hub_slug, outcome: 'abandoned', error_code: input.errorCode, attempts });
      return { exhausted: true, nextAt: null };
    }
    const expSeconds = Math.min(60 * 2 ** Math.min(attempts - 1, 10), HUB_REVOKE_MAX_BACKOFF_SECONDS);
    let nextMs = ctx.now.getTime() + expSeconds * 1000;
    if (input.retryAt) {
      const requested = Date.parse(input.retryAt);
      if (Number.isFinite(requested) && requested > nextMs) {
        nextMs = Math.min(requested, ctx.now.getTime() + 24 * 3600 * 1000);
      }
    }
    const nextAt = new Date(nextMs).toISOString();
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ oauth_hub_revoke_attempts: attempts, oauth_hub_revoke_next_at: nextAt })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, provider: row.provider, hub_slug: row.oauth_hub_slug, outcome: 'retry', error_code: input.errorCode, attempts });
    return { exhausted: false, nextAt };
  },
});

export interface ChannelHubFacebookGrant {
  hubConnectionId: string;
  sourceConnectionId: string;
  sourceStatus: 'active' | 'expired' | 'error';
  grantorUserId: string | null;
  updatedAt: string;
}

const HUB_FACEBOOK_GRANTS_MAX = 5;

async function activeHubGrantConnectors(
  trx: CommandContext['trx'] | QueryContext['trx'],
  userIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Set();
  const { rows } = await sql<{ user_id: string }>`
    SELECT ludy_kernel.channel_hub_grant_active_user_ids(${unique}::uuid[]) AS user_id`.execute(trx);
  return new Set(rows.map((r) => r.user_id));
}

async function filterActiveHubGrantRows<T extends { connected_by: string; oauth_hub_grantor_id: string | null }>(
  trx: CommandContext['trx'] | QueryContext['trx'],
  rows: readonly T[],
): Promise<T[]> {
  if (rows.length === 0) return [];
  const ids: string[] = [];
  for (const r of rows) {
    ids.push(r.connected_by);
    if (r.oauth_hub_grantor_id !== null) ids.push(r.oauth_hub_grantor_id);
  }
  const activeIds = await activeHubGrantConnectors(trx, ids);
  return rows.filter(
    (r) => activeIds.has(r.connected_by) && (r.oauth_hub_grantor_id === null || activeIds.has(r.oauth_hub_grantor_id)),
  );
}

// Lists the caller org's non-revoked Facebook Page OAuth Hub grants (never returned directly to browsers).
// Owner/admin human-only: strictly refuses agents, MCP grants, and extension tokens, enforces that the
// grant's connected_by is still an active non-disabled owner/admin (matching credential_get), and verifies
// any caller-supplied hubConnectionId or sourceConnectionId belongs to ctx.orgId (#13678).
export const channelHubFacebookGrants = defineQuery({
  name: 'kernel.channel.hub_facebook_grants',
  input: z.strictObject({
    hubConnectionId: zId.optional(),
    sourceConnectionId: zId.optional(),
    // When true alongside sourceConnectionId, include other non-revoked grants of the same org as fallback.
    includeOrgFallback: z.boolean().optional(),
  }),
  access: ADMINS,
  handler: async (ctx: QueryContext, input): Promise<ChannelHubFacebookGrant[]> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.extension) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới quản lý được kết nối Facebook');
    }
    const actorUserId = ctx.actor.userId;

    const baseQuery = () =>
      ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['id', 'status', 'connected_by', 'oauth_hub_connection_id', 'oauth_hub_grantor_id', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', 'facebook_page')
        .where('status', '<>', 'revoked')
        .where('oauth_hub_slug', '=', 'facebook-page')
        .where('oauth_hub_connection_id', 'is not', null)
        .where('oauth_hub_revoke_pending', '=', false);

    if (input.hubConnectionId) {
      let query = baseQuery().where('oauth_hub_connection_id', '=', input.hubConnectionId);
      if (input.sourceConnectionId) {
        query = query.where('id', '=', input.sourceConnectionId);
      }
      const matches = await query
        .orderBy(sql`status = 'active' desc`)
        .orderBy('updated_at', 'desc')
        .limit(50)
        .execute();
      const activeMatches = await filterActiveHubGrantRows(ctx.trx, matches);
      const match =
        activeMatches.find((r) => r.oauth_hub_grantor_id === actorUserId) ?? activeMatches[0];
      if (!match || !match.oauth_hub_connection_id) {
        throw new DomainError('CHANNEL_HUB_GRANT_NOT_FOUND', 404, 'Không tìm thấy kết nối Facebook OAuth Hub hợp lệ trong tổ chức này');
      }
      const grantorUserId =
        activeMatches.find((r) => r.oauth_hub_grantor_id === actorUserId)?.oauth_hub_grantor_id ??
        activeMatches.find((r) => r.oauth_hub_grantor_id !== null)?.oauth_hub_grantor_id ??
        null;
      return [
        {
          hubConnectionId: match.oauth_hub_connection_id,
          sourceConnectionId: match.id,
          sourceStatus: match.status as ChannelHubFacebookGrant['sourceStatus'],
          grantorUserId,
          updatedAt: iso(match.updated_at) ?? '',
        },
      ];
    }

    const results: ChannelHubFacebookGrant[] = [];
    const indexByHubId = new Map<string, number>();
    const pushRow = (r: { id: string; status: string; oauth_hub_connection_id: string | null; oauth_hub_grantor_id: string | null; updated_at: Date | string }) => {
      if (!r.oauth_hub_connection_id) return;
      const existingIdx = indexByHubId.get(r.oauth_hub_connection_id);
      if (existingIdx !== undefined) {
        const current = results[existingIdx]!;
        if (current.grantorUserId !== actorUserId && r.oauth_hub_grantor_id === actorUserId) {
          results[existingIdx] = { ...current, grantorUserId: r.oauth_hub_grantor_id };
        } else if (current.grantorUserId === null && r.oauth_hub_grantor_id !== null) {
          results[existingIdx] = { ...current, grantorUserId: r.oauth_hub_grantor_id };
        }
        return;
      }
      indexByHubId.set(r.oauth_hub_connection_id, results.length);
      results.push({
        hubConnectionId: r.oauth_hub_connection_id,
        sourceConnectionId: r.id,
        sourceStatus: r.status as ChannelHubFacebookGrant['sourceStatus'],
        grantorUserId: r.oauth_hub_grantor_id,
        updatedAt: iso(r.updated_at) ?? '',
      });
    };

    if (input.sourceConnectionId) {
      const sourceRow = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['id', 'status', 'connected_by', 'oauth_hub_slug', 'oauth_hub_connection_id', 'oauth_hub_grantor_id', 'oauth_hub_revoke_pending', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceConnectionId)
        .where('provider', '=', 'facebook_page')
        .where('status', '<>', 'revoked')
        .executeTakeFirst();
      if (!sourceRow) {
        throw new DomainError('CHANNEL_HUB_GRANT_NOT_FOUND', 404, 'Không tìm thấy kết nối Facebook OAuth Hub hợp lệ trong tổ chức này');
      }
      if (sourceRow.oauth_hub_slug === 'facebook-page' && sourceRow.oauth_hub_connection_id && !sourceRow.oauth_hub_revoke_pending) {
        const activeSource = await filterActiveHubGrantRows(ctx.trx, [sourceRow]);
        if (activeSource.length > 0) {
          pushRow(sourceRow);
        }
      }
      if (!input.includeOrgFallback) {
        return results;
      }
    }

    const rows = await baseQuery()
      .orderBy(sql`status = 'active' desc`)
      .orderBy('updated_at', 'desc')
      .limit(200)
      .execute();
    const activeRows = await filterActiveHubGrantRows(ctx.trx, rows);
    for (const row of activeRows) {
      pushRow(row);
      if (results.length >= HUB_FACEBOOK_GRANTS_MAX) break;
    }
    return results;
  },
});

export const POS_TEST_REQUESTED_EVENT = 'kernel.pos.test_requested';
export const POS_SYNC_REQUESTED_EVENT = 'kernel.pos.sync_requested';

const POS_PERIOD_YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const POS_SHA256_RE = /^[0-9a-f]{64}$/;

interface PosStoredStatusState {
  lastTestState: PosTestState | null;
  lastTestedAt: string | null;
  lastSyncedAt: string | null;
  lastOrderCount: number | null;
  lastPeriodYm: string | null;
  previewSha256: string | null;
}

const EMPTY_POS_STATUS_STATE: PosStoredStatusState = {
  lastTestState: null,
  lastTestedAt: null,
  lastSyncedAt: null,
  lastOrderCount: null,
  lastPeriodYm: null,
  previewSha256: null,
};

const zPosStatusPayload = z.strictObject({
  v: z.literal(1),
  pos: z.literal(true),
  t: zPosTestState.optional(),
  ta: z.iso.datetime({ offset: true }).optional(),
  sa: z.iso.datetime({ offset: true }).optional(),
  oc: z.number().int().nonnegative().optional(),
  p: z.string().regex(POS_PERIOD_YM_RE).optional(),
  ps: z.string().regex(POS_SHA256_RE).optional(),
});

// Encodes compact POS last test/pull summary inside channel_connection.status_reason (max 500 chars, active rows only).
// Holds only closed state words, ISO timestamps, an order count, YYYY-MM period, and preview SHA-256: zero secrets or PII.
export function decodePosStatusState(status: string, statusReason: string | null): PosStoredStatusState {
  if (status !== 'active' || !statusReason || !statusReason.startsWith('{"v":1,"pos":true')) {
    return { ...EMPTY_POS_STATUS_STATE };
  }
  try {
    const parsed = zPosStatusPayload.safeParse(JSON.parse(statusReason));
    if (!parsed.success) return { ...EMPTY_POS_STATUS_STATE };
    return {
      lastTestState: parsed.data.t ?? null,
      lastTestedAt: parsed.data.ta ?? null,
      lastSyncedAt: parsed.data.sa ?? null,
      lastOrderCount: parsed.data.oc ?? null,
      lastPeriodYm: parsed.data.p ?? null,
      previewSha256: parsed.data.ps ?? null,
    };
  } catch {
    return { ...EMPTY_POS_STATUS_STATE };
  }
}

export function encodePosStatusState(state: PosStoredStatusState): string {
  const payload = {
    v: 1 as const,
    pos: true as const,
    ...(state.lastTestState !== null ? { t: state.lastTestState } : {}),
    ...(state.lastTestedAt !== null ? { ta: state.lastTestedAt } : {}),
    ...(state.lastSyncedAt !== null ? { sa: state.lastSyncedAt } : {}),
    ...(state.lastOrderCount !== null ? { oc: state.lastOrderCount } : {}),
    ...(state.lastPeriodYm !== null ? { p: state.lastPeriodYm } : {}),
    ...(state.previewSha256 !== null ? { ps: state.previewSha256 } : {}),
  };
  const encoded = JSON.stringify(payload);
  if (encoded.length > 500) {
    throw new DomainError('INVALID', 400, 'POS status payload exceeds column limit');
  }
  return encoded;
}

async function acquirePosPreviewLocks(
  trx: CommandContext['trx'],
  orgId: string,
  sha256s: readonly (string | null | undefined)[],
): Promise<void> {
  const uniqueSorted = [...new Set(sha256s.filter((s): s is string => typeof s === 'string' && s.length > 0))].sort();
  for (const sha of uniqueSorted) {
    await acquireAdvisoryXactLock(trx, advisoryLockKey('ludy.pos_preview', `${orgId.toLowerCase()}:${sha}`));
  }
}

async function unlinkPosPreviewFileIfUnreferenced(
  trx: CommandContext['trx'],
  orgId: string,
  connectionId: string,
  previewSha256: string,
  alreadyLocked = false,
): Promise<void> {
  if (!alreadyLocked) {
    await acquirePosPreviewLocks(trx, orgId, [previewSha256]);
  }
  const otherRefs = await trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'status', 'status_reason'])
    .where('org_id', '=', orgId)
    .where('provider', 'in', POS_PROVIDER_KEYS)
    .where('status', '=', 'active')
    .where('id', '<>', connectionId)
    .execute();
  const stillReferenced = otherRefs.some(
    (other) => decodePosStatusState(other.status, other.status_reason).previewSha256 === previewSha256,
  );
  if (!stillReferenced) {
    await trx
      .deleteFrom('ludy_kernel.file')
      .where('org_id', '=', orgId)
      .where('sha256', '=', previewSha256)
      .where('source', '=', 'import')
      .where('content_type', '=', 'application/json')
      .execute();
  }
}

export const posRequestTest = defineCommand({
  name: 'kernel.pos.request_test',
  input: z.strictObject({ connectionId: zId }),
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('provider', 'in', POS_PROVIDER_KEYS)
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kết nối POS này');
    if (row.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kết nối POS này không còn hoạt động');
    await ctx.emit(POS_TEST_REQUESTED_EVENT, { connection_id: row.id });
    return { queued: true as const };
  },
});

export const posRequestSyncPreview = defineCommand({
  name: 'kernel.pos.request_sync_preview',
  input: z.strictObject({
    connectionId: zId,
    periodYm: z.string().regex(POS_PERIOD_YM_RE),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('provider', 'in', POS_PROVIDER_KEYS)
      .executeTakeFirst();
    if (!row) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kết nối POS này');
    if (row.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kết nối POS này không còn hoạt động');
    await ctx.emit(POS_SYNC_REQUESTED_EVENT, { connection_id: row.id, period_ym: input.periodYm });
    return { queued: true as const, periodYm: input.periodYm };
  },
});

export const posRecordState = defineCommand({
  name: 'kernel.pos.record_state',
  input: z.strictObject({
    connectionId: zId,
    expectedConnectedBy: zId.optional(),
    expectedCredentialDigest: z.string().regex(POS_SHA256_RE).optional(),
    lastTestState: zPosTestState.optional(),
    lastTestedAt: z.iso.datetime({ offset: true }).optional(),
    lastSyncedAt: z.iso.datetime({ offset: true }).optional(),
    lastOrderCount: z.number().int().nonnegative().optional(),
    lastPeriodYm: z.string().regex(POS_PERIOD_YM_RE).optional(),
    previewSha256: z.string().regex(POS_SHA256_RE).optional(),
    previewSizeBytes: z.number().int().nonnegative().optional(),
    previewGeneration: z.string().min(1).max(1024).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status', 'status_reason', 'connected_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('provider', 'in', POS_PROVIDER_KEYS)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status !== 'active') {
      return { updated: false };
    }
    if (input.expectedConnectedBy && row.connected_by !== input.expectedConnectedBy) {
      return { updated: false };
    }
    // Atomically compare against the live credential envelope inside the FOR UPDATE transaction:
    // sequential vault key rotations (reseal) between jobs succeed cleanly; any overlapping reseal or reconnect/rotation returns updated:false.
    if (input.expectedCredentialDigest) {
      const { rows: credRows } = await sql<{ key_id: string; envelope: Buffer }>`
        SELECT key_id, envelope FROM ludy_kernel.credential_get(${input.connectionId}::uuid)`
        .execute(ctx.trx)
        .catch(credentialError);
      const liveCred = credRows[0];
      if (!liveCred) return { updated: false };
      const liveDigest = createHash('sha256')
        .update(`${liveCred.key_id}:${liveCred.envelope.toString('base64')}`, 'utf8')
        .digest('hex');
      if (liveDigest !== input.expectedCredentialDigest) {
        return { updated: false };
      }
    }
    const prev = decodePosStatusState(row.status, row.status_reason);
    // Reject stale concurrent sync writes before acquiring preview locks or touching ludy_kernel.file,
    // so an older pull finishing later never overwrites newer lastSyncedAt, lastOrderCount, lastPeriodYm, or previewSha256.
    if (input.lastSyncedAt !== undefined && prev.lastSyncedAt !== null) {
      const incomingSyncMs = Date.parse(input.lastSyncedAt);
      const prevSyncMs = Date.parse(prev.lastSyncedAt);
      if (Number.isFinite(incomingSyncMs) && Number.isFinite(prevSyncMs) && incomingSyncMs < prevSyncMs) {
        return { updated: false, reason: 'stale_sync' as const };
      }
    }
    // Reject stale non-sync test/failure writes older than the stored lastTestedAt so a slow failing job
    // never clobbers a newer test or sync outcome.
    if (input.lastSyncedAt === undefined && input.lastTestedAt !== undefined && prev.lastTestedAt !== null) {
      const incomingTestMs = Date.parse(input.lastTestedAt);
      const prevTestMs = Date.parse(prev.lastTestedAt);
      if (Number.isFinite(incomingTestMs) && Number.isFinite(prevTestMs) && incomingTestMs < prevTestMs) {
        return { updated: false, reason: 'stale_test' as const };
      }
    }
    // Serialize concurrent file registration and unlinking for the same org + preview SHA-256 (sorted order avoids deadlocks).
    if (input.previewSha256) {
      await acquirePosPreviewLocks(ctx.trx, ctx.orgId, [input.previewSha256, prev.previewSha256]);
    }
    // Register the preview blob in ludy_kernel.file (source: 'import', content_type: 'application/json')
    // so sweepOrgOrphanBlobs keeps it via org_referenced_blobs with zero migrations and zero extraction events.
    if (input.previewSha256 && input.previewSizeBytes !== undefined) {
      await ctx.trx
        .insertInto('ludy_kernel.file')
        .values({
          org_id: ctx.orgId,
          sha256: input.previewSha256,
          storage_key: `org/${ctx.orgId}/${input.previewSha256}`,
          generation: input.previewGeneration ?? null,
          filename: `pos-preview-${row.provider}-${input.lastPeriodYm ?? prev.lastPeriodYm ?? 'period'}.json`,
          content_type: 'application/json',
          size_bytes: String(input.previewSizeBytes),
          source: 'import',
          created_by: row.connected_by,
        })
        .onConflict((oc) => oc.columns(['org_id', 'sha256']).doNothing())
        .execute();
    }
    const incomingTestMs = input.lastTestedAt !== undefined ? Date.parse(input.lastTestedAt) : null;
    const prevTestMs = prev.lastTestedAt !== null ? Date.parse(prev.lastTestedAt) : null;
    const keepPrevTest =
      incomingTestMs !== null &&
      prevTestMs !== null &&
      Number.isFinite(incomingTestMs) &&
      Number.isFinite(prevTestMs) &&
      incomingTestMs < prevTestMs;
    const next: PosStoredStatusState = {
      lastTestState: !keepPrevTest && input.lastTestState !== undefined ? input.lastTestState : prev.lastTestState,
      lastTestedAt: !keepPrevTest && input.lastTestedAt !== undefined ? input.lastTestedAt : prev.lastTestedAt,
      lastSyncedAt: input.lastSyncedAt !== undefined ? input.lastSyncedAt : prev.lastSyncedAt,
      lastOrderCount: input.lastOrderCount !== undefined ? input.lastOrderCount : prev.lastOrderCount,
      lastPeriodYm: input.lastPeriodYm !== undefined ? input.lastPeriodYm : prev.lastPeriodYm,
      previewSha256: input.previewSha256 !== undefined ? input.previewSha256 : prev.previewSha256,
    };
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ status_reason: encodePosStatusState(next), updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    // Unlink superseded preview row only if no other active POS connection in this org references it,
    // allowing sweepOrgOrphanBlobs to clean up orphaned bytes after the grace window.
    if (input.previewSha256 && prev.previewSha256 && prev.previewSha256 !== input.previewSha256) {
      await unlinkPosPreviewFileIfUnreferenced(ctx.trx, ctx.orgId, input.connectionId, prev.previewSha256, true);
    }
    return { updated: true };
  },
});

// Returns preview blob digest only to callers whose legal-entity scope covers the entire org ('*' in ctx_le_scope()).
// POS connections are org-wide (no legal_entity_id column), so entity-limited members cannot read org-wide revenue/draft lines.
export const posPreviewRef = defineQuery({
  name: 'kernel.pos.preview_ref',
  input: z.strictObject({ connectionId: zId }),
  access: ALL,
  handler: async (ctx: QueryContext, input) => {
    if (ctx.actor.type !== 'system') {
      const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
      if (!scope[0]?.whole) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có phạm vi toàn tổ chức mới xem được bản xem trước đối chiếu POS');
      }
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'external_account_id', 'display_name', 'status', 'status_reason', 'connected_by', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('provider', 'in', POS_PROVIDER_KEYS)
      .where('status', '<>', 'revoked')
      .executeTakeFirst();
    if (!row) return null;
    const state = decodePosStatusState(row.status, row.status_reason);
    return {
      id: row.id,
      provider: row.provider as PosProviderKey,
      externalAccountId: row.external_account_id,
      displayName: row.display_name,
      status: row.status as 'active' | 'expired' | 'revoked' | 'error',
      connectedBy: row.connected_by,
      updatedAt: iso(row.updated_at) ?? '',
      lastSyncedAt: state.lastSyncedAt,
      previewSha256: state.previewSha256,
    };
  },
});

export const posConnectionsList = defineQuery({
  name: 'kernel.pos.list',
  input: z.strictObject({ connectionId: zId.optional() }),
  access: ALL,
  handler: async (ctx: QueryContext, input) => {
    let wholeScope = ctx.actor.type === 'system';
    if (!wholeScope) {
      const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
      wholeScope = Boolean(scope[0]?.whole);
    }
    let q = ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'external_account_id', 'display_name', 'status', 'status_reason', 'connected_at'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', 'in', POS_PROVIDER_KEYS)
      .where('status', '<>', 'revoked');
    if (input.connectionId) q = q.where('id', '=', input.connectionId);
    const rows = await q.orderBy('connected_at', 'desc').limit(100).execute();
    return rows.map((r) => {
      const state = decodePosStatusState(r.status, r.status_reason);
      return {
        id: r.id,
        provider: r.provider as PosProviderKey,
        externalAccountId: r.external_account_id,
        displayName: r.display_name,
        status: r.status as 'active' | 'expired' | 'revoked' | 'error',
        connectedAt: iso(r.connected_at) ?? '',
        lastTestState: state.lastTestState,
        lastTestedAt: state.lastTestedAt,
        lastSyncedAt: state.lastSyncedAt,
        lastOrderCount: wholeScope ? state.lastOrderCount : null,
        lastPeriodYm: state.lastPeriodYm,
        lastPreviewSha256: wholeScope ? state.previewSha256 : null,
      };
    });
  },
});

export const channelCommands = [channelConnect, channelDisconnect, channelMarkExpired, channelRevokeByPlatform, channelCloseOrphan, channelOAuthBegin, channelOAuthConsume, channelRefresh, channelRefreshFail, channelReseal, channelSyncMarketplaceChat, channelTelegramChatSet, channelTelegramChatRecord, channelTelegramChatRekeyRecord, channelTelegramChatRekeyRetry, channelTelegramChatDisplaced, channelTelegramChatDisplacedAck, channelTelegramBusinessRecord, channelTelegramBusinessAllow, channelHubRevokeSettle, channelHubRevokeFail, posRequestTest, posRequestSyncPreview, posRecordState];
export const channelQueries = [channelsList, channelCredential, channelTelegramChatWork, channelTelegramBusinessKnown, mcpReviewLinks, channelHubFacebookGrants, posConnectionsList, posPreviewRef];
