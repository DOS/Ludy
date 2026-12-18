// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): Unified HR chat notifications (Telegram Bot & Slack Incoming Webhook).
// Sealed target credentials stay inside ludy_hr.chat_channel_target (definer-only), employee self-service
// Telegram links require explicit PDPL consent and active linked employment, and deliveries stay link-only.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HR_CHAT_CHANNELS_MAX,
  isHrChatGroupPayloadSafe,
  isValidHrDeepLinkPath,
  validateHrChatSummaryMeta,
  zHrChatChannel,
  zHrChatChannelListResult,
  zHrChatChannelRemove,
  zHrChatChannelSaveCommand,
  zHrChatChannelToggle,
  zHrChatDeliveryRecordCommand,
  zHrChatDeliveryRef,
  zHrChatEmpty,
  zHrChatEnqueueInput,
  zHrChatResealCommand,
  zHrChatTargetQuery,
  zHrSelfChatLinkRevoke,
  zHrSelfChatLinkSave,
  zHrSelfChatLinkState,
  type HrChatChannel,
  type HrChatChannelKind,
  type HrChatChannelListResult,
  type HrChatDeliveryContextRow,
  type HrChatDeliveryStatus,
  type HrSelfChatLinkKind,
  type HrSelfChatLinkState,
  type MessengerChannelView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { userOf } from './employees.ts';
import { resolveSelfEmployee, STAFF_ROLES } from './self-helpers.ts';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

const systemOnly = (ctx: { actor: { type: string } }, what: string) => {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, `Only a system actor may ${what}`);
};

export const hrChatChannels = defineQuery({
  name: 'hr.chat.channels',
  input: zHrChatEmpty,
  access: ADMINS,
  handler: async (ctx: QueryContext): Promise<HrChatChannelListResult> => {
    const [channels, deliveries] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.chat_channel')
        .select(['id', 'kind', 'label', 'enabled', 'saved_by', 'messenger_channel_id', 'created_at', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.chat_delivery')
        .select(['id', 'channel_id', 'kind', 'status', 'attempts', 'http_status', 'last_error_code', 'created_at', 'sent_at'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(30)
        .execute(),
    ]);
    return zHrChatChannelListResult.parse({
      channels: channels.map((c) => ({
        id: c.id,
        kind: c.kind,
        label: c.label,
        enabled: c.enabled,
        savedBy: c.saved_by,
        messengerChannelId: c.messenger_channel_id,
        createdAt: c.created_at.toISOString(),
        updatedAt: c.updated_at.toISOString(),
      })),
      deliveries: deliveries.map((d) => ({
        id: d.id,
        channelId: d.channel_id,
        kind: d.kind,
        status: d.status,
        attempts: d.attempts,
        httpStatus: d.http_status,
        lastErrorCode: d.last_error_code,
        createdAt: d.created_at.toISOString(),
        sentAt: d.sent_at ? d.sent_at.toISOString() : null,
      })),
    });
  },
});

export const hrChatChannelSave = defineCommand({
  name: 'hr.chat.channel_save',
  input: zHrChatChannelSaveCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  reads: ['messenger.channel.get'],
  target: (input) => ({ type: 'hr.chat_channel', id: input.id }),
  handler: async (ctx: CommandContext, input): Promise<HrChatChannel> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.chat_channel')
      .select(['id', 'kind', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();

    if (existing && existing.kind !== input.kind) {
      throw new DomainError('HR_CHAT_KIND_FIXED', 409, 'Không thể đổi loại kênh sau khi đã tạo');
    }

    const messengerChannelId = input.kind === 'ludy_messenger' ? input.messengerChannelId : null;
    if (messengerChannelId !== null) {
      let targetChannel: MessengerChannelView;
      try {
        const res = await ctx.query<MessengerChannelView>('messenger.channel.get', {
          channelId: messengerChannelId,
        });
        if (res.status === 'not_installed') {
          throw new DomainError(
            'MODULE_OFF',
            403,
            'Ứng dụng Ludy Messenger đang tắt cho tổ chức này',
            { module: 'messenger' },
          );
        }
        targetChannel = res.value;
      } catch (error) {
        if (error instanceof DomainError && error.code === 'NOT_FOUND') {
          throw new DomainError(
            'HR_CHAT_MESSENGER_CHANNEL_NOT_FOUND',
            404,
            'Không tìm thấy kênh Ludy Messenger hoặc bạn chưa có quyền truy cập kênh này',
          );
        }
        throw error;
      }
      if (targetChannel.kind === 'dm') {
        throw new DomainError(
          'HR_CHAT_MESSENGER_CHANNEL_KIND_INVALID',
          422,
          'Chỉ hỗ trợ kết nối kênh nhóm công khai hoặc riêng tư trên Ludy Messenger',
        );
      }
      if (targetChannel.archivedAt !== null) {
        throw new DomainError(
          'HR_CHAT_MESSENGER_CHANNEL_ARCHIVED',
          409,
          'Không thể kết nối kênh Ludy Messenger đã lưu trữ',
        );
      }
    }

    let row;
    if (!existing) {
      const countRow = await ctx.trx
        .selectFrom('ludy_hr.chat_channel')
        .select(sql<string>`count(*)`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow();
      if (Number(countRow.n) >= HR_CHAT_CHANNELS_MAX) {
        throw new DomainError('HR_CHAT_CHANNELS_LIMIT', 422, `Tối đa ${HR_CHAT_CHANNELS_MAX} kênh thông báo HR`);
      }
      row = await ctx.trx
        .insertInto('ludy_hr.chat_channel')
        .values({
          org_id: ctx.orgId,
          id: input.id,
          kind: input.kind,
          label: input.label,
          enabled: true,
          saved_by: userId,
          messenger_channel_id: messengerChannelId,
        })
        .returning(['id', 'kind', 'label', 'enabled', 'saved_by', 'messenger_channel_id', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();
    } else {
      row = await ctx.trx
        .updateTable('ludy_hr.chat_channel')
        .set({
          label: input.label,
          saved_by: userId,
          messenger_channel_id: messengerChannelId,
          updated_at: sql<Date>`pg_catalog.now()`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .returning(['id', 'kind', 'label', 'enabled', 'saved_by', 'messenger_channel_id', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();
    }

    if (input.kind !== 'ludy_messenger') {
      try {
        await sql`SELECT ludy_hr.chat_target_put(${input.id}::uuid, ${input.keyId}, pg_catalog.decode(${input.envelope}, 'base64'))`.execute(ctx.trx);
      } catch (error) {
        if (error instanceof Error && /CREDENTIAL_FORBIDDEN/.test(error.message)) {
          throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới lưu được thông tin kênh');
        }
        throw error;
      }
    }

    ctx.audit({ channelId: input.id, kind: input.kind, created: !existing });
    return zHrChatChannel.parse({
      id: row.id,
      kind: row.kind,
      label: row.label,
      enabled: row.enabled,
      savedBy: row.saved_by,
      messengerChannelId: row.messenger_channel_id,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    });
  },
});

export const hrChatChannelToggle = defineCommand({
  name: 'hr.chat.channel_toggle',
  input: zHrChatChannelToggle,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'hr.chat_channel', id: input.channelId }),
  handler: async (ctx: CommandContext, input): Promise<HrChatChannel> => {
    const row = await ctx.trx
      .updateTable('ludy_hr.chat_channel')
      .set({
        enabled: input.enabled,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .returning(['id', 'kind', 'label', 'enabled', 'saved_by', 'messenger_channel_id', 'created_at', 'updated_at'])
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('HR_CHAT_CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh thông báo HR');
    }
    ctx.audit({ channelId: input.channelId, enabled: input.enabled });
    return zHrChatChannel.parse({
      id: row.id,
      kind: row.kind,
      label: row.label,
      enabled: row.enabled,
      savedBy: row.saved_by,
      messengerChannelId: row.messenger_channel_id,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    });
  },
});

export const hrChatChannelRemove = defineCommand({
  name: 'hr.chat.channel_remove',
  input: zHrChatChannelRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'hr.chat_channel', id: input.channelId }),
  handler: async (ctx: CommandContext, input): Promise<{ removed: boolean }> => {
    userOf(ctx.actor);
    await sql`SELECT ludy_hr.chat_target_drop(${input.channelId}::uuid)`.execute(ctx.trx);
    const removed = await ctx.trx
      .deleteFrom('ludy_hr.chat_channel')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .returning('id')
      .execute();
    if (removed.length === 0) {
      throw new DomainError('HR_CHAT_CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh thông báo HR');
    }
    ctx.audit({ channelId: input.channelId });
    return { removed: true };
  },
});

export const hrChatEnqueue = defineCommand({
  name: 'hr.chat.enqueue',
  input: zHrChatEnqueueInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'hr.chat_channel', id: input.channelId }),
  handler: async (
    ctx: CommandContext,
    input,
  ): Promise<{ deliveryId: string; status: HrChatDeliveryStatus; deduplicated: boolean }> => {
    userOf(ctx.actor);
    if (!isValidHrDeepLinkPath(input.deepLinkPath)) {
      throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
    }
    const metaResult = validateHrChatSummaryMeta(input.summaryMeta);
    if (!metaResult.ok) {
      throw new DomainError(metaResult.code, 422, metaResult.message);
    }

    const channel = await ctx.trx
      .selectFrom('ludy_hr.chat_channel')
      .select(['id', 'kind', 'enabled', 'saved_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('HR_CHAT_CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh thông báo HR');
    }
    if (!channel.enabled) {
      throw new DomainError('HR_CHAT_CHANNEL_DISABLED', 409, 'Kênh thông báo đang tạm tắt');
    }
    const saver = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', channel.saved_by)
      .executeTakeFirst();
    if (!saver || (saver.role !== 'owner' && saver.role !== 'admin')) {
      throw new DomainError(
        'HR_CHAT_OWNER_LEFT',
        409,
        'Người thiết lập kênh không còn là chủ sở hữu hoặc quản trị viên',
      );
    }
    if (
      channel.kind === 'ludy_messenger' &&
      (input.recipientUserId != null ||
        !isHrChatGroupPayloadSafe({
          kind: input.kind,
          summaryMeta: metaResult.value,
          deepLinkPath: input.deepLinkPath,
        }))
    ) {
      throw new DomainError(
        'HR_CHAT_PDPL_FORBIDDEN_FIELD',
        422,
        'Không được gửi thông báo phiếu lương, dữ liệu lương hoặc thông báo cá nhân qua kênh nhóm Ludy Messenger',
      );
    }

    const inserted = await ctx.trx
      .insertInto('ludy_hr.chat_delivery')
      .values({
        org_id: ctx.orgId,
        channel_id: input.channelId,
        recipient_user_id: input.recipientUserId ?? null,
        kind: input.kind,
        dedupe_key: input.dedupeKey,
        deep_link_path: input.deepLinkPath,
        summary_meta: JSON.stringify(metaResult.value),
        status: 'queued',
      })
      .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
      .returning(['id', 'status'])
      .executeTakeFirst();

    if (inserted) {
      ctx.audit({
        deliveryId: inserted.id,
        channelId: input.channelId,
        kind: input.kind,
        deduplicated: false,
      });
      return { deliveryId: inserted.id, status: inserted.status, deduplicated: false };
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.chat_delivery')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('dedupe_key', '=', input.dedupeKey)
      .executeTakeFirstOrThrow();
    ctx.audit({
      deliveryId: existing.id,
      channelId: input.channelId,
      kind: input.kind,
      deduplicated: true,
    });
    return { deliveryId: existing.id, status: existing.status, deduplicated: true };
  },
});

export const hrChatTarget = defineQuery({
  name: 'hr.chat.target',
  runsWhenOff: 'reads sealed HR chat targets for key reseal while the app is off',
  input: zHrChatTargetQuery,
  access: 'system',
  handler: async (ctx: QueryContext, input): Promise<{ keyId: string; envelope: string } | null> => {
    systemOnly(ctx, 'read a sealed HR chat target');
    const { rows } = await sql<{ key_id: string; envelope: Buffer }>`
      SELECT key_id, envelope FROM ludy_hr.chat_target_get(${input.channelId}::uuid)
    `.execute(ctx.trx);
    const r = rows[0];
    return r ? { keyId: r.key_id, envelope: Buffer.from(r.envelope).toString('base64') } : null;
  },
});

export const hrChatReseal = defineCommand({
  name: 'hr.chat.reseal',
  runsWhenOff: 'rewraps sealed HR chat targets under the current key while the app is off',
  input: zHrChatResealCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx: CommandContext, input): Promise<{ channelId: string; resealed: boolean }> => {
    systemOnly(ctx, 'reseal a sealed HR chat target');
    const { rows } = await sql<{ ok: boolean }>`
      SELECT ludy_hr.chat_target_reseal(
        ${input.channelId}::uuid,
        ${input.fromKeyId},
        ${input.fromSha256},
        ${input.keyId},
        pg_catalog.decode(${input.envelope}, 'base64')
      ) AS ok
    `.execute(ctx.trx);
    ctx.audit({ channelId: input.channelId, keyId: input.keyId });
    return { channelId: input.channelId, resealed: rows[0]?.ok === true };
  },
});

export const hrChatDeliveryContext = defineQuery({
  name: 'hr.chat.delivery.context',
  input: zHrChatDeliveryRef,
  access: 'system',
  handler: async (ctx: QueryContext, input): Promise<HrChatDeliveryContextRow | null> => {
    systemOnly(ctx, 'read an HR chat delivery context');
    const { rows } = await sql<{
      id: string;
      channel_id: string;
      channel_kind: HrChatChannelKind;
      channel_enabled: boolean;
      channel_standing: boolean;
      recipient_user_id: string | null;
      recipient_chat_id: string | null;
      recipient_consented: boolean;
      kind: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
      status: HrChatDeliveryStatus;
      attempts: number;
      messenger_channel_id: string | null;
    }>`
      SELECT id, channel_id, channel_kind, channel_enabled, channel_standing,
             recipient_user_id, recipient_chat_id, recipient_consented,
             kind, deep_link_path, summary_meta, status, attempts, messenger_channel_id
      FROM ludy_hr.chat_delivery_context(${input.id}::uuid)
    `.execute(ctx.trx);
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      channelId: r.channel_id,
      channelKind: r.channel_kind,
      channelEnabled: r.channel_enabled,
      channelStanding: r.channel_standing,
      recipientUserId: r.recipient_user_id,
      recipientChatId: r.recipient_chat_id,
      recipientConsented: r.recipient_consented,
      kind: r.kind,
      deepLinkPath: r.deep_link_path,
      summaryMeta: r.summary_meta ?? {},
      status: r.status,
      attempts: r.attempts,
      messengerChannelId: r.messenger_channel_id,
    };
  },
});

export const hrChatDeliveryRecord = defineCommand({
  name: 'hr.chat.delivery.record',
  input: zHrChatDeliveryRecordCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx: CommandContext, input): Promise<{ id: string; recorded: boolean }> => {
    systemOnly(ctx, 'record an HR chat delivery outcome');
    const nextAt = input.nextAttemptAt ? new Date(input.nextAttemptAt) : null;
    const { rows } = await sql<{ ok: boolean }>`
      SELECT ludy_hr.chat_delivery_record(
        ${input.id}::uuid,
        ${input.outcome},
        ${input.httpStatus}::int,
        ${input.code},
        ${nextAt}::timestamptz
      ) AS ok
    `.execute(ctx.trx);
    ctx.audit({
      deliveryId: input.id,
      outcome: input.outcome,
      httpStatus: input.httpStatus,
      code: input.code,
    });
    return { id: input.id, recorded: rows[0]?.ok === true };
  },
});

async function readSelfChatLinkState(
  trx: QueryContext['trx'],
  orgId: string,
  userId: string,
): Promise<HrSelfChatLinkState> {
  const employee = await resolveSelfEmployee(trx, orgId, userId);
  if (!employee || employee.status !== 'active') {
    return zHrSelfChatLinkState.parse({
      linkedEmployee: false,
      channels: [],
      activeLink: null,
    });
  }

  const [channels, activeRow] = await Promise.all([
    trx
      .selectFrom('ludy_hr.chat_channel')
      .select(['id', 'label', 'kind'])
      .where('org_id', '=', orgId)
      .where('kind', 'in', ['telegram', 'zalo_oa'])
      .where('enabled', '=', true)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    trx
      .selectFrom('ludy_hr.member_chat_link')
      .select(['id', 'channel_id', 'kind', 'external_chat_id', 'consent_given_at', 'revoked_at'])
      .where('org_id', '=', orgId)
      .where('user_id', '=', userId)
      .where('kind', 'in', ['telegram', 'zalo_oa'])
      .where('revoked_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst(),
  ]);

  return zHrSelfChatLinkState.parse({
    linkedEmployee: true,
    channels: channels.map((c) => ({
      id: c.id,
      label: c.label,
      kind: c.kind as HrSelfChatLinkKind,
    })),
    activeLink: activeRow
      ? {
          id: activeRow.id,
          channelId: activeRow.channel_id,
          kind: activeRow.kind as HrSelfChatLinkKind,
          externalChatId: activeRow.external_chat_id,
          consentGivenAt: activeRow.consent_given_at.toISOString(),
          revokedAt: activeRow.revoked_at ? activeRow.revoked_at.toISOString() : null,
        }
      : null,
  });
}

export const hrSelfChatLinkGet = defineQuery({
  name: 'hr.self.chat_link.get',
  input: zHrChatEmpty,
  access: STAFF_ROLES,
  handler: async (ctx: QueryContext): Promise<HrSelfChatLinkState> => {
    const userId = userOf(ctx.actor);
    return readSelfChatLinkState(ctx.trx, ctx.orgId, userId);
  },
});

export const hrSelfChatLinkSave = defineCommand({
  name: 'hr.self.chat_link.save',
  input: zHrSelfChatLinkSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  handler: async (ctx: CommandContext, input): Promise<HrSelfChatLinkState> => {
    const userId = userOf(ctx.actor);
    const employee = await resolveSelfEmployee(ctx.trx, ctx.orgId, userId);
    if (!employee || employee.status !== 'active') {
      throw new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân sự đang làm việc');
    }

    const channel = await ctx.trx
      .selectFrom('ludy_hr.chat_channel')
      .select(['id', 'kind', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel || (channel.kind !== 'telegram' && channel.kind !== 'zalo_oa') || !channel.enabled) {
      throw new DomainError('HR_CHAT_CHANNEL_NOT_AVAILABLE', 404, 'Kênh thông báo cá nhân của công ty chưa sẵn sàng');
    }
    if (channel.kind === 'telegram' && !/^-?\d{5,32}$/.test(input.externalChatId)) {
      throw new DomainError('HR_CHAT_ID_INVALID', 422, 'Mã trò chuyện Telegram phải là chuỗi số hợp lệ');
    }
    if (channel.kind === 'zalo_oa' && !/^[A-Za-z0-9_-]{5,64}$/.test(input.externalChatId)) {
      throw new DomainError('HR_CHAT_ID_INVALID', 422, 'Mã người theo dõi Zalo OA không hợp lệ');
    }

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`hr.self_chat_link:${ctx.orgId}:${userId}`}, 0)
      )
    `.execute(ctx.trx);

    await ctx.trx
      .updateTable('ludy_hr.member_chat_link')
      .set({
        revoked_at: sql<Date>`pg_catalog.now()`,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('kind', 'in', ['telegram', 'zalo_oa'])
      .where('revoked_at', 'is', null)
      .execute();

    const inserted = await ctx.trx
      .insertInto('ludy_hr.member_chat_link')
      .values({
        org_id: ctx.orgId,
        user_id: userId,
        channel_id: input.channelId,
        kind: channel.kind,
        external_chat_id: input.externalChatId,
        consent_given_at: sql<Date>`pg_catalog.now()`,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    ctx.audit({ linkId: inserted.id, channelId: input.channelId, kind: channel.kind });
    return readSelfChatLinkState(ctx.trx, ctx.orgId, userId);
  },
});

export const hrSelfChatLinkRevoke = defineCommand({
  name: 'hr.self.chat_link.revoke',
  input: zHrSelfChatLinkRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  handler: async (ctx: CommandContext, input): Promise<HrSelfChatLinkState> => {
    const userId = userOf(ctx.actor);
    const employee = await resolveSelfEmployee(ctx.trx, ctx.orgId, userId);
    if (!employee || employee.status !== 'active') {
      throw new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân sự đang làm việc');
    }

    let q = ctx.trx
      .updateTable('ludy_hr.member_chat_link')
      .set({
        revoked_at: sql<Date>`pg_catalog.now()`,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('kind', 'in', ['telegram', 'zalo_oa'])
      .where('revoked_at', 'is', null);
    if (input.channelId) {
      q = q.where('channel_id', '=', input.channelId);
    }
    const revoked = await q.returning('id').execute();
    ctx.audit({ revokedCount: revoked.length, channelId: input.channelId ?? null });
    return readSelfChatLinkState(ctx.trx, ctx.orgId, userId);
  },
});

export const hrChatQueries = [
  hrChatChannels,
  hrChatTarget,
  hrChatDeliveryContext,
  hrSelfChatLinkGet,
];

export const hrChatCommands = [
  hrChatChannelSave,
  hrChatChannelToggle,
  hrChatChannelRemove,
  hrChatEnqueue,
  hrChatReseal,
  hrChatDeliveryRecord,
  hrSelfChatLinkSave,
  hrSelfChatLinkRevoke,
];
