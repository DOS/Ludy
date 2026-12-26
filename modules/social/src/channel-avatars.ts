// SPDX-License-Identifier: AGPL-3.0-only
// Channel real avatar persistence and backfill orchestration (#9013): stores verified raster data URLs on
// ludy_social.channel_policy, exposes member-scoped avatar reads, and queues worker backfills for connected pages.
import { sql } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { channelScope, connectionInScope } from './channel-access.ts';
import { CHANNEL_AVATAR_MAX_BYTES, CHANNEL_AVATAR_PROVIDERS, CHANNEL_AVATAR_SYNC_BATCH_MAX, checkAvatarDataUrl } from './domain/channel-avatar.ts';
import type { Trx } from './variants.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

export interface ChannelAvatarItem {
  connectionId: string;
  avatarDataUrl: string | null;
  avatarSyncedAt: string | null;
}

export interface PendingAvatarChannel {
  connectionId: string;
  provider: string;
  externalAccountId: string;
}

const zSyncRequestInput = z.strictObject({
  connectionIds: z.array(zId).max(CHANNEL_AVATAR_SYNC_BATCH_MAX).optional(),
});

async function selectSyncableChannels(trx: Trx, orgId: string, connectionIds?: readonly string[]) {
  const requested = connectionIds && connectionIds.length > 0 ? [...new Set(connectionIds)] : null;
  let query = trx
    .selectFrom('ludy_kernel.channel_connection as c')
    .leftJoin('ludy_social.channel_policy as p', (j) => j.onRef('p.org_id', '=', 'c.org_id').onRef('p.channel_connection_id', '=', 'c.id'))
    .select(['c.id', 'c.provider', 'c.external_account_id'])
    .where('c.org_id', '=', orgId)
    .where('c.status', '=', 'active')
    .where('c.provider', 'in', [...CHANNEL_AVATAR_PROVIDERS]);
  if (requested) {
    query = query.where('c.id', 'in', requested);
  }
  return query.orderBy(sql`p.avatar_synced_at ASC NULLS FIRST`).orderBy('c.connected_at', 'desc').orderBy('c.id', 'asc').limit(CHANNEL_AVATAR_SYNC_BATCH_MAX).execute();
}

export const channelAvatarSet = defineCommand({
  name: 'social.channel.set_avatar',
  input: z.strictObject({
    connectionId: zId,
    avatarDataUrl: z.string().max(CHANNEL_AVATAR_MAX_BYTES + 4096).nullable(),
    preserveExisting: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<ChannelAvatarItem> => {
    if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc hệ thống mới cập nhật được ảnh đại diện kênh');
    }
    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'connected_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('status', '<>', 'revoked')
      .executeTakeFirst();
    if (!connection) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh này');

    let avatarDataUrl: string | null = null;
    let bytes: number | null = null;
    if (input.avatarDataUrl !== null) {
      const checked = checkAvatarDataUrl(input.avatarDataUrl);
      if (!checked.ok && checked.reason === 'size') {
        throw new DomainError('AVATAR_TOO_LARGE', 413, 'Ảnh đại diện kênh vượt quá giới hạn 128 KB');
      }
      if (!checked.ok) {
        throw new DomainError('AVATAR_INVALID', 422, 'Ảnh đại diện kênh phải là ảnh PNG, WebP hoặc JPEG');
      }
      avatarDataUrl = input.avatarDataUrl;
      bytes = checked.bytes;
    }

    const updatedBy = ctx.actor.type === 'user' ? ctx.actor.userId : connection.connected_by;
    const syncedAt = ctx.now;
    const keepExisting = input.preserveExisting === true && avatarDataUrl === null;
    const saved = await ctx.trx
      .insertInto('ludy_social.channel_policy')
      .values({
        org_id: ctx.orgId,
        channel_connection_id: input.connectionId,
        avatar_data_url: avatarDataUrl,
        avatar_synced_at: syncedAt,
        updated_by: updatedBy,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'channel_connection_id']).doUpdateSet(
          keepExisting
            ? {
                avatar_synced_at: syncedAt,
                updated_by: updatedBy,
                updated_at: ctx.now,
              }
            : {
                avatar_data_url: avatarDataUrl,
                avatar_synced_at: syncedAt,
                updated_by: updatedBy,
                updated_at: ctx.now,
              },
        ),
      )
      .returning(['avatar_data_url', 'avatar_synced_at'])
      .executeTakeFirstOrThrow();

    const cleared = saved.avatar_data_url === null;
    ctx.audit({
      connection_id: input.connectionId,
      cleared,
      ...(bytes !== null ? { bytes } : {}),
    });
    return {
      connectionId: input.connectionId,
      avatarDataUrl: saved.avatar_data_url,
      avatarSyncedAt: saved.avatar_synced_at ? saved.avatar_synced_at.toISOString() : syncedAt.toISOString(),
    };
  },
});

export const channelAvatarsList = defineQuery({
  name: 'social.channel.avatars',
  input: z.object({}),
  access: ALL,
  handler: async (ctx: QueryContext): Promise<ChannelAvatarItem[]> => {
    const scope = await channelScope(ctx);
    const rows = await ctx.trx
      .selectFrom('ludy_social.channel_policy as p')
      .innerJoin('ludy_kernel.channel_connection as c', (j) => j.onRef('c.org_id', '=', 'p.org_id').onRef('c.id', '=', 'p.channel_connection_id'))
      .select(['p.channel_connection_id', 'p.avatar_data_url', 'p.avatar_synced_at'])
      .where('p.org_id', '=', ctx.orgId)
      .where('c.status', '<>', 'revoked')
      .where('p.avatar_data_url', 'is not', null)
      .where(connectionInScope(scope, 'p.channel_connection_id'))
      .orderBy('p.channel_connection_id')
      .execute();
    return rows.map((r) => ({
      connectionId: r.channel_connection_id,
      avatarDataUrl: r.avatar_data_url,
      avatarSyncedAt: r.avatar_synced_at ? r.avatar_synced_at.toISOString() : null,
    }));
  },
});

export const channelAvatarsSyncRequest = defineCommand({
  name: 'social.channel_avatars.sync_request',
  input: zSyncRequestInput,
  // Emits an outbox event handled by a worker queue that reaches provider APIs and CDN hosts.
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<{ queued: boolean; channels: number }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đồng bộ được ảnh đại diện kênh');
    }
    const rows = await selectSyncableChannels(ctx.trx, ctx.orgId, input.connectionIds);
    const ids = rows.map((r) => r.id);
    if (ids.length === 0) {
      ctx.audit({ queued: false, channels: 0 });
      return { queued: false, channels: 0 };
    }
    await ctx.emit('social.channel_avatars.sync_requested', { connection_ids: ids });
    ctx.audit({ queued: true, channels: ids.length });
    return { queued: true, channels: ids.length };
  },
});

export const channelAvatarsPending = defineQuery({
  name: 'social.channel_avatars.pending',
  input: zSyncRequestInput,
  access: 'system',
  handler: async (ctx, input): Promise<PendingAvatarChannel[]> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình nền mới thực hiện được việc này');
    }
    const rows = await selectSyncableChannels(ctx.trx, ctx.orgId, input.connectionIds);
    return rows.map((r) => ({
      connectionId: r.id,
      provider: r.provider,
      externalAccountId: r.external_account_id,
    }));
  },
});

export const channelAvatarCommands = [channelAvatarSet, channelAvatarsSyncRequest];
export const channelAvatarQueries = [channelAvatarsList, channelAvatarsPending];
