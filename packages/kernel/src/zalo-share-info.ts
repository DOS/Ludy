// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA share-info card and Decree 13 consent capture (#8183, plan docs/plan/conversations.md section 6.5 & 10):
// - Owners/admins configure the fixed card title and subtitle once (default Vietnamese purpose text); never AI text.
// - A member (or Dy via approved proposal kernel.conversation.request_info_approved) sends the fixed card inside
//   an active Zalo OA 48-hour free reply window; refused outside the window or on non-Zalo threads.
// - When Zalo delivers a signature-verified `user_submit_info` webhook, the system ingests the shared name/phone/address,
//   records Decree 13 consent (`ludy_kernel.contact_share_consent`) with exact purpose text, timestamp, and OA connection,
//   fills ONLY empty fields on the linked contact (offering a different phone as a pending suggestion for a person),
//   and upserts a verified phone `ludy_kernel.contact_point` so #8197/#8178 proven ZNS consent activates automatically.
// - Zero PII (no phone, name, address, or purpose text) ever lands in audit_event or logs.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  normalizeVietnamZnsPhone,
  phoneKey,
  ZALO_SHARE_INFO_DEFAULT_SUBTITLE,
  ZALO_SHARE_INFO_DEFAULT_TITLE,
  zConversationRequestInfo,
  zConversationSharePhoneResolve,
  zZaloShareInfoIngest,
  zZaloShareInfoSetting,
  zZaloShareInfoSettingSet,
  type ConversationRequestInfoResult,
  type ConversationSharePhoneResolved,
  type ZaloShareInfoSetting,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { createPartyAs } from './parties.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const REPLY_QUEUED_EVENT = 'kernel.conversation.reply_queued';
const DEFAULT_ZALO_PARTY_NAME = 'Khách Zalo';
const ERASED_PARTY_NAME = 'Đã xóa theo yêu cầu';

function requirePerson(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return ctx.actor.userId;
}

function requireSystem(ctx: Pick<CommandContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
  }
}

function samePhoneNumber(a: string, b: string): boolean {
  const normA = normalizeVietnamZnsPhone(a);
  const normB = normalizeVietnamZnsPhone(b);
  if (normA && normB) return normA === normB;
  const keyA = phoneKey(a);
  const keyB = phoneKey(b);
  if (keyA && keyB) return keyA === keyB;
  return a.trim() === b.trim();
}

async function lockZaloCustomerKeys(ctx: CommandContext, keys: readonly string[]): Promise<void> {
  const sorted = [...new Set(keys)].sort();
  if (sorted.length === 0) return;
  const prefix = `crove.conversation.customer:${ctx.orgId}:zalo_oa:`;
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${prefix} || s.k, 0))
    FROM (
      SELECT t.k
      FROM pg_catalog.unnest(${sorted}::text[]) WITH ORDINALITY AS t(k, ord)
      ORDER BY t.ord
      OFFSET 0
    ) s`.execute(ctx.trx);
}

async function hasErasedContactPoint(ctx: CommandContext, partyId: string): Promise<boolean> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', partyId)
    .where('erased_at', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

async function upsertVerifiedPhoneContactPoint(ctx: CommandContext, partyId: string, rawPhone: string, verifiedAt: Date): Promise<void> {
  const valueNorm = normalizeVietnamZnsPhone(rawPhone) ?? phoneKey(rawPhone) ?? rawPhone.trim().toLowerCase();
  if (!valueNorm) return;
  const existing = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select(['id', 'verified_at'])
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', partyId)
    .where('kind', '=', 'phone')
    .where('value_norm', '=', valueNorm)
    .where('erased_at', 'is', null)
    .limit(1)
    .executeTakeFirst();
  if (existing) {
    if (existing.verified_at === null) {
      await ctx.trx
        .updateTable('ludy_kernel.contact_point')
        .set({ verified_at: verifiedAt, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }
    return;
  }
  await ctx.trx
    .insertInto('ludy_kernel.contact_point')
    .values({
      id: randomUUID(),
      org_id: ctx.orgId,
      party_id: partyId,
      kind: 'phone',
      value_norm: valueNorm,
      source_trust: 'external',
      verified_at: verifiedAt,
      erased_at: null,
      created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .execute();
}

export async function zaloShareInfoSettingOf(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<ZaloShareInfoSetting> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_setting')
    .select(['zalo_share_info_title', 'zalo_share_info_subtitle'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const title = row?.zalo_share_info_title ?? ZALO_SHARE_INFO_DEFAULT_TITLE;
  const subtitle = row?.zalo_share_info_subtitle ?? ZALO_SHARE_INFO_DEFAULT_SUBTITLE;
  return zZaloShareInfoSetting.parse({
    title,
    subtitle,
    isDefault: !row?.zalo_share_info_title && !row?.zalo_share_info_subtitle,
  });
}

export const conversationZaloShareInfoSetting = defineQuery({
  name: 'kernel.conversation.zalo_share_info_setting',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ZaloShareInfoSetting> => zaloShareInfoSettingOf(ctx),
});

export const conversationZaloShareInfoSettingSet = defineCommand({
  name: 'kernel.conversation.zalo_share_info_setting_set',
  input: zZaloShareInfoSettingSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ZaloShareInfoSetting> => {
    const me = requirePerson(ctx);
    const values = {
      zalo_share_info_title: input.title,
      zalo_share_info_subtitle: input.subtitle,
    };
    await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({ org_id: ctx.orgId, ...values, set_by: me })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ ...values, set_by: me, updated_at: ctx.now }))
      .execute();
    const hasCustomTitle = input.title !== null;
    const hasCustomSubtitle = input.subtitle !== null;
    const titleLength = input.title?.length ?? 0;
    const subtitleLength = input.subtitle?.length ?? 0;
    ctx.audit({
      has_custom_title: hasCustomTitle,
      has_custom_subtitle: hasCustomSubtitle,
      title_length: titleLength,
      subtitle_length: subtitleLength,
    });
    return zaloShareInfoSettingOf(ctx);
  },
});

// Sends the fixed owner-configured Zalo OA `request_user_info` card inside the active 48h free reply window.
// Called directly by a person in Inbox (AI-off experience) or by an approver executing `kernel.conversation.request_info_approved`.
export const conversationRequestInfo = defineCommand({
  name: 'kernel.conversation.request_info',
  input: zConversationRequestInfo,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<ConversationRequestInfoResult> => {
    const me = requirePerson(ctx);
    const conversation = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'channel_connection_id', 'kind', 'assignee_user_id', 'last_seq', 'reply_window_until'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .forUpdate()
      .executeTakeFirst();
    if (!conversation) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    }
    const access = await sql<{ ok: boolean }>`
      SELECT ludy_kernel.conversation_access(${conversation.kind}, ${conversation.channel_connection_id}::uuid, true) AS ok`.execute(ctx.trx);
    if (!access.rows[0]?.ok) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền thao tác trên hội thoại này');
    }
    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.channel_connection_id)
      .executeTakeFirst();
    if (!connection || connection.status !== 'active') {
      throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
    }
    if (connection.provider !== 'zalo_oa' || conversation.kind !== 'direct') {
      throw new DomainError('SHARE_INFO_NOT_SUPPORTED', 409, 'Chỉ hỗ trợ gửi thẻ xin thông tin trên hội thoại Zalo OA');
    }
    if (conversation.reply_window_until === null || conversation.reply_window_until.getTime() <= ctx.now.getTime()) {
      throw new DomainError('REPLY_WINDOW_CLOSED', 409, 'Đã quá khung 48 giờ miễn phí của Zalo OA để gửi thẻ xin thông tin');
    }
    const setting = await zaloShareInfoSettingOf(ctx);
    const seq = conversation.last_seq + 1;
    const singleLineTitle = setting.title.replace(/[\r\n]+/g, ' ').trim() || ZALO_SHARE_INFO_DEFAULT_TITLE;
    const body = `${singleLineTitle}\n${setting.subtitle}`;
    const message = await ctx.trx
      .insertInto('ludy_kernel.conversation_message')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        channel_connection_id: conversation.channel_connection_id,
        kind: conversation.kind,
        seq,
        direction: 'out',
        sent_at: ctx.now,
        received_at: ctx.now,
        author_kind: 'member',
        author_user_id: me,
        body,
        template_kind: 'zalo_share_info',
        send_state: 'queued',
        send_attempt: 1,
        tainted: false,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({
        last_seq: seq,
        last_message_at: ctx.now,
        status: 'pending',
        resolved_at: null,
        resolved_by: null,
        assignee_user_id: conversation.assignee_user_id ?? me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .execute();
    await ctx.trx
      .insertInto('ludy_kernel.conversation_read')
      .values({ org_id: ctx.orgId, conversation_id: conversation.id, user_id: me, last_read_seq: seq, updated_at: ctx.now })
      .onConflict((oc) =>
        oc.columns(['org_id', 'conversation_id', 'user_id']).doUpdateSet({
          last_read_seq: sql<number>`GREATEST(ludy_kernel.conversation_read.last_read_seq, excluded.last_read_seq)`,
          updated_at: ctx.now,
        }),
      )
      .execute();
    await ctx.emit(REPLY_QUEUED_EVENT, {
      conversationId: conversation.id,
      messageId: message.id,
      connectionId: conversation.channel_connection_id,
    });
    ctx.audit({
      conversation_id: conversation.id,
      message_id: message.id,
      template_kind: 'zalo_share_info',
    });
    return { messageId: message.id, seq };
  },
});

export interface ZaloShareInfoIngested {
  stored: boolean;
  duplicate: boolean;
  conversationId: string | null;
  partyId: string | null;
  pendingPhone: boolean;
}

// System-only intake for signature-verified Zalo OA `user_submit_info` webhook events.
export const conversationZaloShareInfoIngest = defineCommand({
  name: 'kernel.conversation.zalo_share_info_ingest',
  input: zZaloShareInfoIngest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<ZaloShareInfoIngested> => {
    requireSystem(ctx);
    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'external_account_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!connection || connection.status !== 'active' || connection.provider !== 'zalo_oa') {
      return { stored: false, duplicate: false, conversationId: null, partyId: null, pendingPhone: false };
    }

    const hashed = await sql<{ h: string }>`SELECT ludy_kernel.conversation_identity_hash('zalo_oa', ${input.userId}) AS h`.execute(ctx.trx);
    const tombstoneKey = `erased:${hashed.rows[0]?.h ?? ''}`;
    await lockZaloCustomerKeys(ctx, [input.userId, tombstoneKey]);

    const existingEvent = await ctx.trx
      .selectFrom('ludy_kernel.contact_share_consent')
      .select(['conversation_id', 'party_id', 'pending_phone_status'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connection.id)
      .where('event_key', '=', input.eventKey)
      .executeTakeFirst();
    if (existingEvent) {
      return {
        stored: false,
        duplicate: true,
        conversationId: existingEvent.conversation_id,
        partyId: existingEvent.party_id,
        pendingPhone: existingEvent.pending_phone_status === 'pending',
      };
    }

    const sharedAt = new Date(input.sharedAt);
    const safeSharedAt = Number.isFinite(sharedAt.getTime()) ? sharedAt : ctx.now;
    const accountScope = connection.external_account_id?.trim() ? connection.external_account_id.trim() : connection.id;

    // Respect prior customer erasure tombstones dated at or after the submission instant.
    const tombstone = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', 'zalo_oa')
      .where('account_scope', '=', accountScope)
      .where('external_user_id', '=', tombstoneKey)
      .where('erased_at', 'is not', null)
      .executeTakeFirst();
    if (tombstone?.erased_at && tombstone.erased_at.getTime() >= safeSharedAt.getTime()) {
      ctx.audit({ connection_id: connection.id, skip_reason: 'erased' });
      return { stored: false, duplicate: false, conversationId: null, partyId: null, pendingPhone: false };
    }

    // Find or create the Zalo OA conversation_identity row.
    const cleanName = input.name ? input.name.slice(0, 200) : null;
    await ctx.trx
      .insertInto('ludy_kernel.conversation_identity')
      .values({
        org_id: ctx.orgId,
        provider: 'zalo_oa',
        account_scope: accountScope,
        external_user_id: input.userId,
        display_name: cleanName,
        party_id: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'provider', 'account_scope', 'external_user_id']).doUpdateSet({
          ...(cleanName ? { display_name: sql<string>`COALESCE(NULLIF(ludy_kernel.conversation_identity.display_name, ''), ${cleanName})` } : {}),
          updated_at: ctx.now,
        }),
      )
      .execute();

    const identity = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select(['id', 'display_name', 'party_id'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', 'zalo_oa')
      .where('account_scope', '=', accountScope)
      .where('external_user_id', '=', input.userId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    // Find or create the Zalo OA direct conversation row.
    await ctx.trx
      .insertInto('ludy_kernel.conversation')
      .values({
        org_id: ctx.orgId,
        channel_connection_id: connection.id,
        kind: 'direct',
        external_thread_id: input.userId,
        external_post_id: null,
        identity_id: identity.id,
        party_id: identity.party_id,
        party_linked_by: identity.party_id ? 'grant' : null,
        status: 'new',
        last_seq: 0,
        last_inbound_at: safeSharedAt,
        last_message_at: safeSharedAt,
        reply_window_until: new Date(safeSharedAt.getTime() + 48 * 3_600_000),
        opened_at: ctx.now,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'channel_connection_id', 'kind', 'external_thread_id']).doNothing())
      .execute();

    const conversation = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'party_id', 'party_linked_by', 'identity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connection.id)
      .where('kind', '=', 'direct')
      .where('external_thread_id', '=', input.userId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    // Unconfirmed AI/grant link (#8188 / #8197): a connected AI app can link a thread to any party without human
    // confirmation. Never mutate that party, never link conversation_identity, and never create a verified
    // contact_point until a person confirms the link. Park shared values as pending suggestions instead.
    const unconfirmedGrantLink =
      conversation.party_id !== null && conversation.party_linked_by !== 'person' && identity.party_id === null;

    let partyId: string | null = null;
    let pendingPhone: string | null = null;
    let pendingName: string | null = null;
    let pendingAddress: string | null = null;
    let pendingPhoneStatus: 'none' | 'pending' = 'none';
    let verifiedPhone: string | null = null;

    if (unconfirmedGrantLink) {
      pendingPhone = input.phone;
      pendingName = cleanName;
      pendingAddress = input.address;
      pendingPhoneStatus = input.phone ? 'pending' : 'none';
    } else {
      // Only trust a person-confirmed conversation link or the system/admin-maintained identity link.
      const candidatePartyId = (conversation.party_linked_by === 'person' ? conversation.party_id : null) ?? identity.party_id;
      let party:
        | { id: string; name: string; phone: string | null; address: string | null; version: number; erased_at: Date | null }
        | undefined;
      if (candidatePartyId) {
        const initial = await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'duplicate_of'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', candidatePartyId)
          .executeTakeFirst();
        const canonicalId = initial?.duplicate_of ?? initial?.id ?? null;
        if (canonicalId) {
          const locked = await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'name', 'phone', 'address', 'version', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', canonicalId)
            .forUpdate()
            .executeTakeFirst();
          // Refuse both fully erased parties and accounting-pinned parties with erased contact points.
          if (locked && locked.erased_at === null && locked.name !== ERASED_PARTY_NAME && !(await hasErasedContactPoint(ctx, locked.id))) {
            party = locked;
          }
        }
      }

      if (!party) {
        const created = await createPartyAs(
          ctx,
          {
            kind: 'person',
            name: (cleanName ?? identity.display_name ?? DEFAULT_ZALO_PARTY_NAME).slice(0, 200),
            phone: input.phone,
            email: null,
            taxCode: null,
            address: input.address,
            jobTitle: null,
            website: null,
          },
          'external',
        );
        partyId = created.partyId;
        if (input.phone) verifiedPhone = input.phone;
        await ctx.trx
          .updateTable('ludy_kernel.conversation')
          .set({ party_id: partyId, party_linked_by: 'grant', updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', conversation.id)
          .execute();
      } else {
        partyId = party.id;
        if (conversation.party_id === null) {
          await ctx.trx
            .updateTable('ludy_kernel.conversation')
            .set({ party_id: partyId, party_linked_by: 'grant', updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', conversation.id)
            .execute();
        }
        const patch: { name?: string; phone?: string; address?: string } = {};
        if (input.phone) {
          if (!party.phone || party.phone.trim() === '') {
            patch.phone = input.phone;
            verifiedPhone = input.phone;
          } else if (samePhoneNumber(party.phone, input.phone)) {
            verifiedPhone = input.phone;
          } else {
            // Never silently overwrite an existing phone; offer as a suggested change for a person.
            pendingPhone = input.phone;
            pendingPhoneStatus = 'pending';
          }
        }
        if (input.address) {
          if (!party.address || party.address.trim() === '') {
            patch.address = input.address;
          } else if (party.address.trim() !== input.address.trim()) {
            pendingAddress = input.address;
          }
        }
        if (cleanName) {
          if (!party.name || party.name.trim() === '' || party.name.trim() === DEFAULT_ZALO_PARTY_NAME) {
            patch.name = cleanName;
          } else if (party.name.trim().toLowerCase() !== cleanName.toLowerCase()) {
            pendingName = cleanName;
          }
        }
        if (Object.keys(patch).length > 0) {
          await ctx.trx
            .updateTable('ludy_kernel.party')
            .set({ ...patch, version: party.version + 1, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', party.id)
            .execute();
        }
      }

      // Link identity -> canonical party so resolvePartyZnsConsents (#8197/#8178) recognizes Zalo OA provenance.
      if (identity.party_id !== partyId) {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_identity')
          .set({ party_id: partyId, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', identity.id)
          .execute();
      }

      if (verifiedPhone) {
        await upsertVerifiedPhoneContactPoint(ctx, partyId, verifiedPhone, safeSharedAt);
      }
    }

    // Preserve the exact subtitle shown on the most recent outbound share-info card in this thread if present,
    // falling back to the org's current setting so Decree 13 purpose_text stays accurate even if edited mid-flight.
    const latestCard = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select('body')
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', conversation.id)
      .where('direction', '=', 'out')
      .where('template_kind', '=', 'zalo_share_info')
      .orderBy('seq', 'desc')
      .limit(1)
      .executeTakeFirst();
    const cardSubtitle = latestCard?.body?.includes('\n') ? latestCard.body.slice(latestCard.body.indexOf('\n') + 1).trim() : '';
    const setting = await zaloShareInfoSettingOf(ctx);
    const purposeText = cardSubtitle.length > 0 ? cardSubtitle.slice(0, 300) : setting.subtitle;
    const sharedFields: Array<'name' | 'phone' | 'address'> = [];
    if (input.name) sharedFields.push('name');
    if (input.phone) sharedFields.push('phone');
    if (input.address) sharedFields.push('address');

    await ctx.trx
      .insertInto('ludy_kernel.contact_share_consent')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        identity_id: identity.id,
        channel_connection_id: connection.id,
        party_id: partyId,
        source: 'zalo_share_info',
        event_key: input.eventKey,
        purpose_text: purposeText,
        shared_at: safeSharedAt,
        shared_fields: sharedFields,
        pending_phone: pendingPhone,
        pending_name: pendingName,
        pending_address: pendingAddress,
        pending_phone_status: pendingPhoneStatus,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    const hasPendingSuggestion = pendingPhoneStatus === 'pending';
    ctx.audit({
      connection_id: connection.id,
      conversation_id: conversation.id,
      party_id: partyId,
      shared_fields: sharedFields,
      has_pending_suggestion: hasPendingSuggestion,
    });
    return {
      stored: true,
      duplicate: false,
      conversationId: conversation.id,
      partyId,
      pendingPhone: pendingPhoneStatus === 'pending',
    };
  },
});

// Resolves a suggested phone number offered when a Zalo OA share-info submission differed from the contact's existing phone.
export const conversationSharePhoneResolve = defineCommand({
  name: 'kernel.conversation.share_phone_resolve',
  input: zConversationSharePhoneResolve,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.contact_share_consent', id: input.consentId }),
  handler: async (ctx, input): Promise<ConversationSharePhoneResolved> => {
    const me = requirePerson(ctx);
    const consent = await ctx.trx
      .selectFrom('ludy_kernel.contact_share_consent')
      .select(['id', 'conversation_id', 'identity_id', 'channel_connection_id', 'party_id', 'shared_at', 'pending_phone', 'pending_phone_status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.consentId)
      .forUpdate()
      .executeTakeFirst();
    if (!consent) {
      throw new DomainError('CONSENT_NOT_FOUND', 404, 'Không tìm thấy bản ghi chia sẻ thông tin này');
    }
    const access = await sql<{ ok: boolean }>`
      SELECT ludy_kernel.conversation_access('direct', ${consent.channel_connection_id}::uuid, true) AS ok`.execute(ctx.trx);
    if (!access.rows[0]?.ok) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền thao tác trên hội thoại này');
    }
    if (consent.pending_phone_status !== 'pending' || !consent.pending_phone) {
      throw new DomainError('PENDING_PHONE_NOT_OPEN', 409, 'Không còn số điện thoại gợi ý nào đang chờ xử lý');
    }

    let resolvedPartyId: string | null = consent.party_id;
    if (input.action === 'accept') {
      const [conv, identity] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_kernel.conversation')
          .select(['party_id', 'party_linked_by'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', consent.conversation_id)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_kernel.conversation_identity')
          .select('party_id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', consent.identity_id)
          .executeTakeFirst(),
      ]);
      // Refuse resolving a suggested phone onto an unconfirmed AI ('grant') link (#8188 / #8197):
      // a person must first confirm the conversation-to-contact link.
      if (conv?.party_id !== null && conv?.party_linked_by !== 'person' && identity?.party_id === null) {
        throw new DomainError(
          'CONVERSATION_LINK_UNCONFIRMED',
          409,
          'Hội thoại này do ứng dụng AI gắn liên hệ và chưa được người xác nhận; hãy xác nhận liên hệ trước khi cập nhật số điện thoại',
        );
      }
      if (!resolvedPartyId) {
        resolvedPartyId = (conv?.party_linked_by === 'person' ? conv.party_id : null) ?? identity?.party_id ?? null;
      }
      if (!resolvedPartyId) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Hội thoại chưa gắn liên hệ để cập nhật số điện thoại');
      }
      const initial = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'duplicate_of'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', resolvedPartyId)
        .executeTakeFirst();
      const canonicalId = initial?.duplicate_of ?? initial?.id ?? null;
      if (!canonicalId) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ để cập nhật số điện thoại');
      }
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'name', 'version', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', canonicalId)
        .forUpdate()
        .executeTakeFirst();
      if (!party) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ để cập nhật số điện thoại');
      }
      if (party.erased_at !== null || party.name === ERASED_PARTY_NAME || (await hasErasedContactPoint(ctx, party.id))) {
        throw new DomainError('PARTY_ERASED', 409, 'Liên hệ này đã bị xóa dữ liệu cá nhân nên không thể cập nhật');
      }
      await ctx.trx
        .updateTable('ludy_kernel.party')
        .set({ phone: consent.pending_phone, version: party.version + 1, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', party.id)
        .execute();
      if (ctx.role === 'owner' || ctx.role === 'admin') {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_identity')
          .set({ party_id: party.id, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', consent.identity_id)
          .where('erased_at', 'is', null)
          .where((eb) => eb.or([eb('party_id', 'is', null), eb('party_id', '<>', party.id)]))
          .execute();
      }
      await upsertVerifiedPhoneContactPoint(ctx, party.id, consent.pending_phone, consent.shared_at);
      resolvedPartyId = party.id;
      await ctx.trx
        .updateTable('ludy_kernel.contact_share_consent')
        .set({
          party_id: party.id,
          pending_phone: null,
          pending_phone_status: 'accepted',
          pending_resolved_by: me,
          pending_resolved_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', consent.id)
        .execute();
    } else {
      await ctx.trx
        .updateTable('ludy_kernel.contact_share_consent')
        .set({
          pending_phone: null,
          pending_phone_status: 'dismissed',
          pending_resolved_by: me,
          pending_resolved_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', consent.id)
        .execute();
    }

    ctx.audit({
      consent_id: consent.id,
      conversation_id: consent.conversation_id,
      action: input.action,
    });
    return {
      consentId: consent.id,
      status: input.action === 'accept' ? 'accepted' : 'dismissed',
      partyId: resolvedPartyId,
    };
  },
});

export const zaloShareInfoCommands = [
  conversationZaloShareInfoSettingSet,
  conversationRequestInfo,
  conversationZaloShareInfoIngest,
  conversationSharePhoneResolve,
];

export const zaloShareInfoQueries = [conversationZaloShareInfoSetting];
