// SPDX-License-Identifier: AGPL-3.0-only
// The proposal-only twins of the CRM commands an AI coworker may ask for (epic #3857, E4 #3863; ADR-0051 decision 10): sending a quote and creating, moving or cancelling a booking. A grant that holds
// `ludy.engage.write` calls `crm.quote.send_approved` and the like; the call never runs, it leaves a pending proposal (tainted) that a person approves in Ludy, and the approval runs the
// original command as the approver, so every check the original has runs then, on what stands then (a quote that was edited since is refused as stale, a booking that already started is not
// changeable). The payload is the original's own strict input.
import {
  findDirectOrderProposalLinesIssue,
  resolveBookingTypeCreateInput,
  vietnamDate,
  zApprovedCall,
  zBookingTypeCreateProposal,
  zCrmCustomFieldFillProposal,
  zId,
  zLifecycleSendReminderInput,
  zQuoteAcceptProposal,
  zSalesOrderCreateDirectProposal,
  zSalesOrderSendPaymentLinkProposal,
  type DirectOrderLineInput,
  type StockItem,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { requireApprover } from '@ludy/kernel';
import { sql } from 'kysely';
import { bookingCancel, bookingCreate, bookingMove, bookingRebookInvite } from './bookings.ts';
import { bookingSendDepositReminder } from './booking-deposits.ts';
import { bookingZnsRemind } from './booking-zns.ts';
import { orderZnsNotify } from './order-zns.ts';
import { whatsappTemplateSend } from './whatsapp-templates.ts';
import { orderShipmentCreate } from './shipping.ts';
import { quoteSend } from './quotes.ts';
import { isFinanceActive, resolveQuoteIssuerEntityId } from './quote-stock-catalog.ts';
import { assertNothingCollected, createSalesOrderLinkInTx } from './order-payments.ts';
import { salesOrderCancel, salesOrderConfirm, salesOrderDeliver } from './sales-orders.ts';
import { servicePackSendRenewal } from './service-packs.ts';
import { groupSessionSendWaitlistOffer } from './group-sessions.ts';
import { giftCardSendExpiryReminder } from './gift-cards.ts';
import { affiliateSendSettlementNotice } from './affiliates.ts';
import { restockWaitlistSendNotice } from './restock-waitlist.ts';

export const quoteSendApproved = defineCommand({
  name: 'crm.quote.send_approved',
  input: zApprovedCall(quoteSend.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.quote_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.quote', id: input.payload.quoteId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const sent = await ctx.run<Record<string, unknown>>('crm.quote.send', input.payload);
    ctx.audit({ approved_command: 'crm.quote.send' });
    return sent;
  },
});

// Recording a customer's acceptance of a sent quote (#6820, owner decision 2026-12-06; hardened by #6889, #6890). The coworker reads the customer's message and cites it; the card shows the message beside the quote. The
// citation is checked here, at the approval, on what stands then: the message exists, the customer wrote it (not the seller), it was not removed on the platform, it was written by the thread's own contact (not a bystander or someone copied in) from a verified sender (an email counts only when the receiving server vouched for that very message: the thread's flag can be cleared by a later verified reply), it sits in a thread of the
// quote's own customer (a person linked the thread to that customer), both its platform `sent_at` and Ludy's `received_at` are newer than the quote's last send, and any given `acceptedOn` is not earlier than the message's Vietnam calendar day. Then `crm.quote.accept` runs as the approver with the payload minus the citation,
// so an expired, edited, replaced or already accepted quote is refused by the original exactly as for a person.
export const quoteAcceptApproved = defineCommand({
  name: 'crm.quote.accept_approved',
  input: zApprovedCall(zQuoteAcceptProposal),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'crm.quote_accept',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.quote', id: input.payload.quoteId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const { messageId, ...accept } = input.payload;
    const { rows } = await sql<{ party_id: string | null; sent_at: Date | string | null; msg_party_id: string | null; msg_linked_by: string | null; direction: string | null; sent_msg_at: Date | string | null; received_msg_at: Date | string | null; removed: boolean | null; found: boolean | null; by_customer: boolean | null }>`
      SELECT q.party_id AS party_id, q.sent_at AS sent_at, c.party_id AS msg_party_id, c.party_linked_by AS msg_linked_by, m.direction AS direction,
             m.sent_at AS sent_msg_at, m.received_at AS received_msg_at,
             (m.platform_removed_at IS NOT NULL) AS removed, (m.id IS NOT NULL) AS found,
             (m.author_identity_id IS NOT NULL AND m.author_identity_id = c.identity_id AND NOT c.sender_unverified AND (m.kind <> 'email' OR m.sender_verified IS TRUE)) AS by_customer
      FROM ludy_crm.quote q
      LEFT JOIN ludy_kernel.conversation_message m ON m.org_id = q.org_id AND m.id = ${messageId}::uuid
      LEFT JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
      WHERE q.org_id = ${ctx.orgId}::uuid AND q.id = ${accept.quoteId}::uuid
      LIMIT 1`.execute(ctx.trx);
    const row = rows[0];
    // A quote that is not there, or not sent yet, is the original's to refuse (QUOTE_NOT_FOUND, QUOTE_NOT_DECIDABLE), with the same words as for a person.
    if (row?.sent_at) {
      if (!row.found) throw new DomainError('ACCEPT_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin nhắn của khách mà đề xuất dẫn ra');
      // The customer's own words: incoming, written by the thread's own contact (not by someone else who commented or was copied in), from a verified sender, and still on the channel.
      if (row.direction !== 'in' || row.removed || !row.by_customer) throw new DomainError('ACCEPT_MESSAGE_NOT_CUSTOMER', 422, 'Tin nhắn dẫn ra không phải do chính khách viết trong cuộc trò chuyện của họ, hoặc đã bị gỡ trên kênh');
      // The thread's customer is the one a person linked (conversation.party_id), never a guess; it must be the quote's own.
      if (!row.party_id || !row.msg_party_id || row.party_id !== row.msg_party_id) throw new DomainError('ACCEPT_MESSAGE_WRONG_THREAD', 422, 'Tin nhắn dẫn ra không thuộc cuộc trò chuyện của khách của báo giá này');
      // Only a link a person made counts (#8188): a connected AI app can link a thread to a customer itself, so its link is no proof that the thread's writer is that customer.
      // A person confirms the link in the Inbox and it stands.
      if (row.msg_linked_by !== 'person') throw new DomainError('ACCEPT_MESSAGE_NOT_CUSTOMER', 422, 'Cuộc trò chuyện này do ứng dụng AI liên kết với khách, chưa có người xác nhận: hãy xác nhận liên kết trong Hộp thư rồi mới dẫn tin nhắn này');
      const quoteSentMs = new Date(row.sent_at).getTime();
      const msgSentMs = row.sent_msg_at ? new Date(row.sent_msg_at).getTime() : Number.NaN;
      const msgReceivedMs = row.received_msg_at ? new Date(row.received_msg_at).getTime() : Number.NaN;
      // Compare both the platform's sent_at and Ludy's received_at so a skewed platform clock cannot make an old message look newer (#6889).
      if (!Number.isFinite(msgSentMs) || !Number.isFinite(msgReceivedMs) || msgSentMs <= quoteSentMs || msgReceivedMs <= quoteSentMs) {
        throw new DomainError('ACCEPT_MESSAGE_BEFORE_SEND', 409, 'Tin nhắn dẫn ra có trước lần gửi báo giá gần nhất, nên chưa thể là lời đồng ý với báo giá này');
      }
      // An explicit acceptedOn cannot predate the cited message's Vietnam calendar day (#6890).
      if (accept.acceptedOn && row.sent_msg_at && row.received_msg_at) {
        if (accept.acceptedOn < vietnamDate(row.sent_msg_at) || accept.acceptedOn < vietnamDate(row.received_msg_at)) {
          throw new DomainError('ORDER_DATE_INVALID', 422, 'Ngày khách đồng ý không được trước ngày tin nhắn dẫn ra');
        }
      }
    }
    const decided = await ctx.run<Record<string, unknown>>('crm.quote.accept', accept);
    ctx.audit({ approved_command: 'crm.quote.accept', cited_message_id: messageId });
    return decided;
  },
});

export function assertDirectOrderProposalLinesValid(lines: readonly DirectOrderLineInput[]): void {
  const issue = findDirectOrderProposalLinesIssue(lines);
  if (issue) {
    throw new DomainError('ORDER_LINE_INVALID', 422, issue);
  }
}

const isFinanceOffError = (error: unknown): boolean =>
  error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED');

const normalizeStockUnit = (value: string): string => value.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

// Verify every linked stockItemId on a direct-order proposal through Finance's read query (zero cross-module SQL):
// rejects missing, inactive, cross-org, wrong-legal-entity, or unit-mismatched links (matching order-handoff.ts)
// as well as any stockItemId proposed while Finance is unavailable.
async function assertDirectOrderProposalStockItemsValid(
  ctx: CommandContext,
  lines: readonly DirectOrderLineInput[],
): Promise<void> {
  const linkedLines = lines
    .map((line, index) => ({ line, lineNo: index + 1 }))
    .filter(
      (entry): entry is { line: Extract<DirectOrderLineInput, { kind: 'item' }>; lineNo: number } =>
        entry.line.kind === 'item' && typeof entry.line.stockItemId === 'string' && entry.line.stockItemId.trim() !== '',
    );
  if (linkedLines.length === 0) return;
  if (!(await isFinanceActive(ctx))) {
    throw new DomainError(
      'ORDER_STOCK_ITEM_INVALID',
      422,
      'Không thể xác thực mặt hàng kho liên kết vì mô-đun Kế toán đang tắt hoặc chưa cài đặt',
      { lineNo: linkedLines[0]?.lineNo ?? 1 },
    );
  }
  const issuerEntityId = await resolveQuoteIssuerEntityId(ctx);
  if (!issuerEntityId) {
    throw new DomainError('ISSUER_ENTITY_MISSING', 422, 'Doanh nghiệp chưa có pháp nhân phát hành; hãy thiết lập trong Cài đặt');
  }
  const ids = [...new Set(linkedLines.map((entry) => (entry.line.stockItemId as string).toLowerCase()))];
  let lookup: Awaited<ReturnType<CommandContext['query']>>;
  try {
    lookup = await ctx.query<StockItem[]>('finance.stock_item.list', {
      legalEntityId: issuerEntityId,
      includeInactive: false,
      ids,
    });
  } catch (error) {
    if (isFinanceOffError(error)) {
      throw new DomainError(
        'ORDER_STOCK_ITEM_INVALID',
        422,
        'Không thể xác thực mặt hàng kho liên kết vì mô-đun Kế toán đang tắt hoặc chưa cài đặt',
        { lineNo: linkedLines[0]?.lineNo ?? 1 },
      );
    }
    throw error;
  }
  if (lookup.status !== 'ok') {
    throw new DomainError(
      'ORDER_STOCK_ITEM_INVALID',
      422,
      'Không thể xác thực mặt hàng kho liên kết vì mô-đun Kế toán đang tắt hoặc chưa cài đặt',
      { lineNo: linkedLines[0]?.lineNo ?? 1 },
    );
  }
  const byId = new Map((lookup.value as StockItem[]).map((item) => [item.id.toLowerCase(), item]));
  for (const { line, lineNo } of linkedLines) {
    const item = byId.get((line.stockItemId as string).toLowerCase());
    if (!item || !item.active || item.legalEntityId.toLowerCase() !== issuerEntityId.toLowerCase()) {
      throw new DomainError(
        'ORDER_STOCK_ITEM_INVALID',
        422,
        'Mặt hàng kho liên kết trên dòng đơn hàng không tồn tại, đã ngừng hoạt động hoặc thuộc pháp nhân khác',
        { lineNo },
      );
    }
    if (line.unit && line.unit.trim() !== '' && normalizeStockUnit(line.unit) !== normalizeStockUnit(item.unit)) {
      throw new DomainError(
        'ORDER_STOCK_ITEM_INVALID',
        422,
        'Đơn vị tính trên dòng đơn hàng không khớp đơn vị của mặt hàng kho đã liên kết',
        { lineNo },
      );
    }
  }
}

// Proposal-only twin for creating a direct sales order from an Inbox conversation (#12121, ADR-0051):
// Dy cites the customer's inbound message asking to order; at approval time the twin verifies the cited message
// belongs to the conversation, is incoming, non-removed, authored by the thread's verified customer, and respects
// person-confirmed contact links (#8188), then strips messageId and delegates to crm.sales_order.create_direct
// as the approving human.
export const salesOrderCreateDirectApproved = defineCommand({
  name: 'crm.sales_order.create_direct_approved',
  input: zApprovedCall(zSalesOrderCreateDirectProposal),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'crm.sales_order_create_direct',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'kernel.conversation', id: input.payload.conversationId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    assertDirectOrderProposalLinesValid(input.payload.lines);
    const { messageId, ...createDirect } = input.payload;
    const { rows } = await sql<{
      conv_id: string | null;
      conv_party_id: string | null;
      conv_linked_by: string | null;
      msg_id: string | null;
      msg_conv_id: string | null;
      direction: string | null;
      sent_msg_at: Date | string | null;
      received_msg_at: Date | string | null;
      removed: boolean | null;
      by_customer: boolean | null;
    }>`
      SELECT c.id AS conv_id,
             c.party_id AS conv_party_id,
             c.party_linked_by AS conv_linked_by,
             m.id AS msg_id,
             m.conversation_id AS msg_conv_id,
             m.direction AS direction,
             m.sent_at AS sent_msg_at,
             m.received_at AS received_msg_at,
             (m.platform_removed_at IS NOT NULL) AS removed,
             (m.author_identity_id IS NOT NULL AND m.author_identity_id = c.identity_id AND NOT c.sender_unverified AND (m.kind <> 'email' OR m.sender_verified IS TRUE)) AS by_customer
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.conversation_message m
        ON m.org_id = c.org_id AND m.id = ${messageId}::uuid
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ${createDirect.conversationId}::uuid
      LIMIT 1`.execute(ctx.trx);
    const row = rows[0];
    if (!row?.conv_id) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện mà đề xuất dẫn ra');
    }
    if (!row.msg_id || row.msg_conv_id !== createDirect.conversationId) {
      throw new DomainError('ORDER_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin nhắn của khách trong cuộc trò chuyện mà đề xuất dẫn ra');
    }
    if (row.direction !== 'in' || row.removed || !row.by_customer) {
      throw new DomainError(
        'ORDER_MESSAGE_NOT_CUSTOMER',
        422,
        'Tin nhắn dẫn ra không phải do chính khách viết trong cuộc trò chuyện này, hoặc đã bị gỡ trên kênh',
      );
    }
    if (row.conv_party_id && row.conv_linked_by !== 'person') {
      throw new DomainError(
        'ORDER_MESSAGE_NOT_CUSTOMER',
        422,
        'Cuộc trò chuyện này do ứng dụng AI liên kết với khách, chưa có người xác nhận: hãy xác nhận liên kết trong Hộp thư rồi mới duyệt đơn từ tin nhắn này',
      );
    }
    if (createDirect.partyId && (!row.conv_party_id || createDirect.partyId !== row.conv_party_id)) {
      throw new DomainError(
        'CONVERSATION_PARTY_MISMATCH',
        422,
        row.conv_party_id
          ? 'Cuộc trò chuyện này đã được gắn với một khách hàng khác'
          : 'Cuộc trò chuyện chưa gắn khách hàng nào; hãy liên kết trong Hộp thư hoặc bỏ partyId để tự tạo liên hệ mới',
      );
    }
    if (createDirect.orderDate) {
      if (
        (row.sent_msg_at && createDirect.orderDate < vietnamDate(row.sent_msg_at)) ||
        (row.received_msg_at && createDirect.orderDate < vietnamDate(row.received_msg_at))
      ) {
        throw new DomainError('ORDER_DATE_INVALID', 422, 'Ngày đặt hàng không được trước ngày tin nhắn dẫn ra');
      }
    }
    await assertDirectOrderProposalStockItemsValid(ctx, createDirect.lines);
    const created = await ctx.run<Record<string, unknown>>('crm.sales_order.create_direct', createDirect);
    ctx.audit({
      approved_command: 'crm.sales_order.create_direct',
      cited_message_id: messageId,
      conversation_id: createDirect.conversationId,
    });
    return created;
  },
});

// Proposal-only twin for creating a booking event type (#8207, one-click defaults for a one-person shop):
// Dy proposes a default 30-minute type (or custom overrides) via `ludy_booking_type_create`; a person approves before
// `crm.event_type.create` publishes the public booking page with the approving owner or admin as host.
export const eventTypeCreateApproved = defineCommand({
  name: 'crm.event_type.create_approved',
  input: zApprovedCall(zBookingTypeCreateProposal),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.event_type_create',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  handler: async (ctx, input) => {
    requireApprover(ctx);
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới duyệt được đề xuất này');
    const approverId = ctx.actor.userId;
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['name', 'slug'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const existing = await ctx.trx
      .selectFrom('ludy_crm.event_type')
      .select('slug')
      .where('org_id', '=', ctx.orgId)
      .limit(500)
      .execute();
    const createInput = resolveBookingTypeCreateInput({
      orgName: tenant?.name ?? '',
      ...(tenant?.slug !== undefined ? { orgSlug: tenant.slug } : {}),
      hostUserId: approverId,
      existingSlugs: existing.map((r) => r.slug),
      proposal: input.payload,
    });
    const created = await ctx.run<Record<string, unknown>>('crm.event_type.create', createInput);
    ctx.audit({ approved_command: 'crm.event_type.create' });
    return created;
  },
});

export const bookingCreateApproved = defineCommand({
  name: 'crm.booking.create_approved',
  input: zApprovedCall(bookingCreate.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.booking_create',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'kernel.party', id: input.payload.partyId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const created = await ctx.run<Record<string, unknown>>('crm.booking.create', input.payload);
    ctx.audit({ approved_command: 'crm.booking.create' });
    return created;
  },
});

export const bookingMoveApproved = defineCommand({
  name: 'crm.booking.move_approved',
  input: zApprovedCall(bookingMove.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.booking_move',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.booking', id: input.payload.bookingId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const moved = await ctx.run<Record<string, unknown>>('crm.booking.move', input.payload);
    ctx.audit({ approved_command: 'crm.booking.move' });
    return moved;
  },
});

export const bookingCancelApproved = defineCommand({
  name: 'crm.booking.cancel_approved',
  input: zApprovedCall(bookingCancel.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.booking_cancel',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.booking', id: input.payload.bookingId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const cancelled = await ctx.run<Record<string, unknown>>('crm.booking.cancel', input.payload);
    ctx.audit({ approved_command: 'crm.booking.cancel' });
    return cancelled;
  },
});

export const bookingRebookInviteApproved = defineCommand({
  name: 'crm.booking.rebook_invite_approved',
  input: zApprovedCall(bookingRebookInvite.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.booking_rebook_invite',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.booking', id: input.payload.bookingId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const invited = await ctx.run<Record<string, unknown>>('crm.booking.rebook_invite', input.payload);
    ctx.audit({ approved_command: 'crm.booking.rebook_invite' });
    return invited;
  },
});

// Proposal-only twin for Dy sending ONE transactional booking deposit reminder email (#12388, Wave F2):
// Dy proposes via `ludy_booking_send_deposit_reminder`; a human approves in the Inbox before
// `crm.booking.send_deposit_reminder` runs as the approving human (enforcing pending hold, non-expired,
// non-suppressed, and once-only checks).
export const bookingSendDepositReminderApproved = defineCommand({
  name: 'crm.booking.send_deposit_reminder_approved',
  input: zApprovedCall(bookingSendDepositReminder.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.booking_deposit_reminder_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.booking', id: input.payload.bookingId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const reminded = await ctx.run<Record<string, unknown>>('crm.booking.send_deposit_reminder', input.payload);
    ctx.audit({ approved_command: 'crm.booking.send_deposit_reminder' });
    return reminded;
  },
});

// Refuse Zalo ZNS proposals for global orgs that do not have an active Zalo OA channel configured (#11197).
async function assertOrgZnsAvailableForProposal(ctx: CommandContext): Promise<void> {
  const { rows } = await sql<{ localization_pack: string | null; has_active_zalo_oa: boolean }>`
    SELECT
      t.localization_pack,
      EXISTS (
        SELECT 1
        FROM ludy_kernel.channel_connection cc
        WHERE cc.org_id = t.org_id
          AND cc.provider = 'zalo_oa'
          AND cc.status = 'active'
      ) AS has_active_zalo_oa
    FROM ludy_kernel.tenant t
    WHERE t.org_id = ${ctx.orgId}::uuid
    LIMIT 1`.execute(ctx.trx);
  const row = rows[0];
  if (row?.localization_pack === 'global' && !row.has_active_zalo_oa) {
    throw new DomainError(
      'ZNS_NOT_AVAILABLE_FOR_GLOBAL_ORG',
      409,
      'Zalo ZNS không khả dụng cho tổ chức toàn cầu khi chưa có kết nối Zalo OA đang hoạt động',
    );
  }
}

export const bookingZnsRemindApproved = defineCommand({
  name: 'crm.booking.zns_remind_approved',
  input: zApprovedCall(bookingZnsRemind.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.booking_zns_remind',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.booking', id: input.payload.bookingId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    await assertOrgZnsAvailableForProposal(ctx);
    const queued = await ctx.run<Record<string, unknown>>('crm.booking.zns_remind', input.payload);
    ctx.audit({ approved_command: 'crm.booking.zns_remind' });
    return queued;
  },
});

export const orderZnsNotifyApproved = defineCommand({
  name: 'crm.order.zns_notify_approved',
  input: zApprovedCall(orderZnsNotify.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.order_zns_notify',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.sales_order', id: input.payload.orderId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    await assertOrgZnsAvailableForProposal(ctx);
    const queued = await ctx.run<Record<string, unknown>>('crm.order.zns_notify', input.payload);
    ctx.audit({ approved_command: 'crm.order.zns_notify' });
    return queued;
  },
});

export const orderShipmentCreateApproved = defineCommand({
  name: 'crm.order.shipment_create_approved',
  input: zApprovedCall(orderShipmentCreate.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.order_shipment_create',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.sales_order', id: input.payload.orderId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const queued = await ctx.run<Record<string, unknown>>('crm.order.shipment_create', input.payload);
    ctx.audit({ approved_command: 'crm.order.shipment_create' });
    return queued;
  },
});

// Proposal-only twin for marking a sales order goods line delivered (#8176, ADR-0050 point 4):
// Dy proposes after GHN reports delivered; a person approves before crm.sales_order.deliver runs.
// Records delivery ONLY (never moves stock and never posts COD).
export const salesOrderDeliverApproved = defineCommand({
  name: 'crm.sales_order.deliver_approved',
  input: zApprovedCall(salesOrderDeliver.input),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'crm.sales_order_deliver',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.sales_order', id: input.payload.orderId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const delivered = await ctx.run<Record<string, unknown>>('crm.sales_order.deliver', input.payload);
    ctx.audit({ approved_command: 'crm.sales_order.deliver' });
    return delivered;
  },
});

// Proposal-only twin for confirming a self-service landing-page sales order (#12504, Wave G1):
// Dy proposes confirmation with the order's version; a human approves before crm.sales_order.confirm runs.
export const salesOrderConfirmApproved = defineCommand({
  name: 'crm.sales_order.confirm_approved',
  input: zApprovedCall(salesOrderConfirm.input),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'crm.sales_order_confirm',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.sales_order', id: input.payload.orderId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const confirmed = await ctx.run<Record<string, unknown>>('crm.sales_order.confirm', input.payload);
    ctx.audit({ approved_command: 'crm.sales_order.confirm' });
    return confirmed;
  },
});

// Proposal-only twin for cancelling a confirmed or pending sales order (#8176, #12504):
// Dy proposes with a reason; a person approves before crm.sales_order.cancel runs with the order's version check.
export const salesOrderCancelApproved = defineCommand({
  name: 'crm.sales_order.cancel_approved',
  input: zApprovedCall(salesOrderCancel.input),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'crm.sales_order_cancel',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.sales_order', id: input.payload.orderId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const cancelled = await ctx.run<Record<string, unknown>>('crm.sales_order.cancel', input.payload);
    ctx.audit({ approved_command: 'crm.sales_order.cancel' });
    return cancelled;
  },
});

// Proposal-only twin for sending one fixed approved WhatsApp Business outbound template notice (#9795):
// Dy proposes via `ludy_whatsapp_template_send`; a person approves before `crm.whatsapp.template_send` reserves
// the monthly VND cap atomically and queues delivery under proven PDPL consent.
export const whatsappTemplateSendApproved = defineCommand({
  name: 'crm.whatsapp.template_send_approved',
  input: zApprovedCall(whatsappTemplateSend.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.whatsapp_template_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) =>
    input.payload.bookingId
      ? { type: 'crm.booking', id: input.payload.bookingId }
      : { type: 'crm.sales_order', id: input.payload.orderId as string },
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const queued = await ctx.run<Record<string, unknown>>('crm.whatsapp.template_send', input.payload);
    ctx.audit({ approved_command: 'crm.whatsapp.template_send' });
    return queued;
  },
});

// Proposal-only twin for Dy structured custom field auto-fill (#12122, Wave D2):
// An AI coworker proposes typed custom field values with citations via `ludy_crm_custom_field_fill_propose`;
// a human approves in the Inbox before `crm.custom_field.set_values` applies them with source = 'ai_accepted'
// and confirmOverwriteVerified = false (never silently overwriting a human-verified value).
export const customFieldFillApproved = defineCommand({
  name: 'crm.custom_field.fill_approved',
  input: zApprovedCall(zCrmCustomFieldFillProposal),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'crm.custom_field_fill',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({
    type: input.payload.entityType === 'deal' ? 'crm.deal' : 'kernel.party',
    id: input.payload.entityId,
  }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const fieldIds = input.payload.values.map((entry) => entry.fieldId);
    await ctx.run('crm.custom_field.set_values', {
      entityType: input.payload.entityType,
      entityId: input.payload.entityId,
      values: input.payload.values.map((entry) => ({ fieldId: entry.fieldId, value: entry.value })),
      source: 'ai_accepted',
      confirmOverwriteVerified: false,
    });
    ctx.audit({
      approved_command: 'crm.custom_field.set_values',
      fieldCount: fieldIds.length,
    });
    // Return only non-personal metadata so proposal.result and idempotency_key.response never retain PDPL custom-field values.
    return {
      entityType: input.payload.entityType,
      entityId: input.payload.entityId,
      fieldIds,
      fieldCount: fieldIds.length,
    };
  },
});

// Proposal-only twin for Dy sending an order tracking/payment link reminder into a customer's conversation (#12303, Wave E1):
// Dy proposes the order, target conversation, and reminder copy via `ludy_order_send_payment_link`; a human approves in the Inbox.
// At approval time: verifies the order is confirmed & unpaid, verifies the conversation belongs to the order's customer with a
// person-confirmed link (`party_linked_by = 'person'`), mints a fresh active link (`crm.sales_order.link_create`), appends the
// server-constructed public URL to the message, and sends via `kernel.conversation.reply`.
// NEVER returns the raw token or customer text in proposal.result (non-sensitive IDs only).
function buildPublicOrderUrl(path: string): string {
  const candidates = [process.env.APP_URL?.trim(), process.env.PUBLIC_URL?.trim()];
  for (const rawBase of candidates) {
    if (!rawBase) continue;
    try {
      const parsed = new URL(rawBase);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return `${parsed.origin}${path}`;
      }
    } catch {
      // Try next configured base URL.
    }
  }
  throw new DomainError(
    'PUBLIC_URL_UNCONFIGURED',
    503,
    'Chưa cấu hình địa chỉ ứng dụng công khai (APP_URL/PUBLIC_URL) để gửi liên kết thanh toán',
  );
}

const PAYMENT_LINK_MESSAGE_BIDI_ZERO_WIDTH_RE = /[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;
const PAYMENT_LINK_MESSAGE_URL_RE = /(?:https?:\/\/|www\.|\/-\/order\b|\b[a-z0-9-]+\.(?:com|vn|net|org|io|co|me|so|app|xyz|info|biz|example)\b)/i;
const PAYMENT_LINK_MESSAGE_ACCOUNT_RE = /\d[\d\s.-]{5,}\d/;

function hasStealthControlChar(value: string): boolean {
  if (PAYMENT_LINK_MESSAGE_BIDI_ZERO_WIDTH_RE.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertSafePaymentLinkProposalMessage(message: string, allowedRefs: readonly (string | null | undefined)[]): string {
  const trimmed = message.trim();
  if (!trimmed || hasStealthControlChar(trimmed)) {
    throw new DomainError('VALIDATION', 422, 'Nội dung tin nhắn nhắc thanh toán chứa ký tự không hợp lệ');
  }
  if (PAYMENT_LINK_MESSAGE_URL_RE.test(trimmed)) {
    throw new DomainError('VALIDATION', 422, 'Nội dung nhắc thanh toán không được chứa liên kết ngoài; hệ thống sẽ tự gắn liên kết đơn hàng chính thức');
  }
  // Allow the order's own official number (e.g. DH-2027-0001) and transfer code while rejecting arbitrary account/phone digits.
  let withoutAllowedRefs = trimmed;
  for (const ref of allowedRefs) {
    if (!ref) continue;
    const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    withoutAllowedRefs = withoutAllowedRefs.replace(new RegExp(escaped, 'gi'), ' ');
  }
  if (PAYMENT_LINK_MESSAGE_ACCOUNT_RE.test(withoutAllowedRefs)) {
    throw new DomainError('VALIDATION', 422, 'Nội dung nhắc thanh toán không được tự điền số tài khoản, số điện thoại hoặc số tiền; hệ thống lấy từ đơn hàng');
  }
  return trimmed;
}

export const salesOrderSendPaymentLinkApproved = defineCommand({
  name: 'crm.sales_order.send_payment_link_approved',
  input: zApprovedCall(zSalesOrderSendPaymentLinkProposal),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.order_payment_link_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.sales_order', id: input.payload.orderId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);

    // Lock order first, then conversation (consistent lock order, no nullable LEFT JOIN FOR UPDATE),
    // so concurrent payment confirmation or party re-linking cannot slip between check and send.
    const { rows: orderRows } = await sql<{
      id: string;
      number: string;
      status: string;
      payment_status: string;
      has_payable_total: boolean;
      payment_code: string | null;
      party_id: string;
      quote_id: string | null;
    }>`
      SELECT id, number, status, payment_status, (total > 0) AS has_payable_total, payment_code, party_id, quote_id
      FROM ludy_crm.sales_order
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.payload.orderId}::uuid
      FOR UPDATE`.execute(ctx.trx);
    const order = orderRows[0];
    if (!order) {
      throw new DomainError('ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');
    }
    const { rows: milestoneRows } = await sql<{
      id: string;
      position: number;
      status: string;
      payment_code: string | null;
      proposed_ref_id: string | null;
    }>`
      SELECT id, position, status, payment_code, proposed_ref_id
      FROM ludy_crm.sales_order_payment_milestone
      WHERE org_id = ${ctx.orgId}::uuid AND order_id = ${order.id}::uuid
      ORDER BY position ASC
      FOR UPDATE`.execute(ctx.trx);
    const nextPending = milestoneRows.find((m) => m.status === 'pending');
    let targetMilestoneId: string | null = null;
    let targetMilestoneCode: string | null = null;
    if (input.payload.milestoneId) {
      const target = milestoneRows.find((m) => m.id === input.payload.milestoneId);
      if (!target) {
        throw new DomainError('ORDER_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy đợt thanh toán này trên đơn hàng');
      }
      if (target.status !== 'pending') {
        throw new DomainError('MILESTONE_ALREADY_SETTLED', 409, 'Đợt thanh toán này đã được xử lý nên không gửi nhắc nữa');
      }
      if (nextPending && target.id !== nextPending.id) {
        throw new DomainError(
          'ORDER_MILESTONE_INVALID',
          409,
          'Chỉ gửi liên kết thanh toán cho đợt tiếp theo đang chờ thu tiền',
        );
      }
      if (target.proposed_ref_id !== null) {
        throw new DomainError('MILESTONE_PROPOSAL_PENDING', 409, 'Đợt thanh toán này đang có khoản khớp sao kê chờ xác nhận');
      }
      targetMilestoneId = target.id;
      targetMilestoneCode = target.payment_code;
    } else if (milestoneRows.length > 0) {
      if (!nextPending) {
        throw new DomainError('ORDER_ALREADY_PAID', 409, 'Tất cả các đợt thanh toán của đơn hàng này đã được xử lý');
      }
      if (nextPending.proposed_ref_id !== null) {
        throw new DomainError('MILESTONE_PROPOSAL_PENDING', 409, 'Đợt thanh toán tiếp theo đang có khoản khớp sao kê chờ xác nhận');
      }
      targetMilestoneId = nextPending.id;
      targetMilestoneCode = nextPending.payment_code;
    }
    const safeMessage = assertSafePaymentLinkProposalMessage(input.payload.message, [
      order.number,
      order.payment_code,
      targetMilestoneCode,
    ]);
    if (order.status !== 'confirmed') {
      throw new DomainError('ORDER_CANCELLED', 409, 'Chỉ gửi liên kết thanh toán cho đơn hàng đang xác nhận');
    }
    if (!order.has_payable_total) {
      throw new DomainError('ORDER_PAYMENT_NOT_ALLOWED', 409, 'Đơn hàng 0 đồng không cần gửi liên kết thanh toán');
    }
    if (order.payment_status === 'paid') {
      throw new DomainError('ORDER_ALREADY_PAID', 409, 'Đơn hàng này đã được xác nhận thanh toán nên không gửi nhắc thanh toán nữa');
    }
    if (order.payment_status === 'proposed') {
      throw new DomainError('ORDER_PAYMENT_PROPOSED', 409, 'Đơn hàng này đã có khoản khớp thanh toán đang chờ xác nhận');
    }
    if (order.quote_id) {
      const { rows: quoteRows } = await sql<{ payment_status: string }>`
        SELECT payment_status FROM ludy_crm.quote
        WHERE org_id = ${ctx.orgId}::uuid AND id = ${order.quote_id}::uuid
        FOR SHARE`.execute(ctx.trx);
      if (quoteRows[0] && quoteRows[0].payment_status !== 'unpaid') {
        throw new DomainError('ORDER_PAYMENT_PROPOSED', 409, 'Báo giá gốc của đơn hàng này đã ghi nhận thanh toán');
      }
    }
    // Every paid or partly paid collection counts here, with Finance on or off (#12423).
    await assertNothingCollected(ctx, order.id);

    const { rows: convRows } = await sql<{
      id: string;
      party_id: string | null;
      party_linked_by: string | null;
      last_seq: number;
    }>`
      SELECT id, party_id, party_linked_by, last_seq
      FROM ludy_kernel.conversation
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.payload.conversationId}::uuid
      FOR UPDATE`.execute(ctx.trx);
    const conv = convRows[0];
    if (!conv) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện để gửi liên kết thanh toán');
    }
    if (!order.party_id || !conv.party_id || order.party_id !== conv.party_id) {
      throw new DomainError('CONVERSATION_PARTY_MISMATCH', 422, 'Cuộc trò chuyện này không thuộc về khách hàng của đơn hàng');
    }
    if (conv.party_linked_by !== 'person') {
      throw new DomainError(
        'CONVERSATION_PARTY_UNVERIFIED',
        422,
        'Cuộc trò chuyện này do ứng dụng AI liên kết với khách, chưa có người xác nhận: hãy xác nhận liên kết trong Hộp thư trước khi gửi liên kết thanh toán',
      );
    }

    // Validate public origin before minting a capability link so a misconfigured host never orphans a link.
    const link = await createSalesOrderLinkInTx(ctx, {
      orderId: input.payload.orderId,
    });
    const orderUrl = buildPublicOrderUrl(link.path);
    const body = `${safeMessage}\n${orderUrl}`;
    const reply = await ctx.run<{ messageId: string; seq: number }>('kernel.conversation.reply', {
      conversationId: input.payload.conversationId,
      body,
      lastSeenSeq: input.payload.lastSeenSeq ?? conv.last_seq,
    });
    ctx.audit({
      approved_command: 'crm.sales_order.send_payment_link_approved',
      orderId: order.id,
      ...(targetMilestoneId ? { milestoneId: targetMilestoneId } : {}),
      conversationId: conv.id,
      linkId: link.linkId,
      messageId: reply.messageId,
    });
    // Strictly non-sensitive IDs only: never persist the raw capability token or message text in proposal.result.
    return {
      orderId: order.id,
      ...(targetMilestoneId ? { milestoneId: targetMilestoneId } : {}),
      conversationId: conv.id,
      linkId: link.linkId,
      messageId: reply.messageId,
      seq: reply.seq,
    };
  },
});

// Proposal-only twin for Dy sending a grounded service pack renewal reminder email (and optional renewal quote, #12506):
// Dy proposes via `ludy_crm_service_pack_send_renewal`; a human approves in the Inbox before
// `crm.service_pack.send_renewal` runs as the approving human (enforcing non-cancelled, valid email,
// and fail-closed suppression checks).
export const servicePackSendRenewalApproved = defineCommand({
  name: 'crm.service_pack.send_renewal_approved',
  input: zApprovedCall(servicePackSendRenewal.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.service_pack_renewal_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.customer_service_pack', id: input.payload.packId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const sent = await ctx.run<Record<string, unknown>>('crm.service_pack.send_renewal', input.payload);
    ctx.audit({ approved_command: 'crm.service_pack.send_renewal' });
    return sent;
  },
});

// Proposal-only twin for Dy sending a group session waitlist seat-opening offer email (#12628, Wave H2):
// Dy proposes via `ludy_crm_group_session_send_waitlist_offer`; a human approves in the Inbox before
// `crm.group_session.send_waitlist_offer` runs as the approving human (enforcing scheduled session,
// open seat capacity, valid non-erased recipient email, and fail-closed suppression checks).
export const groupSessionSendWaitlistOfferApproved = defineCommand({
  name: 'crm.group_session.send_waitlist_offer_approved',
  input: zApprovedCall(groupSessionSendWaitlistOffer.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.group_session_waitlist_offer_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.group_session_registration', id: input.payload.registrationId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const sent = await ctx.run<Record<string, unknown>>('crm.group_session.send_waitlist_offer', input.payload);
    ctx.audit({ approved_command: 'crm.group_session.send_waitlist_offer' });
    return sent;
  },
});

// Proposal-only twin for Dy sending a grounded gift card / store credit expiry reminder email (#12629, Wave H3):
// Dy proposes via `ludy_crm_gift_card_send_expiry_reminder`; a human approves in the Inbox before
// `crm.gift_card.send_expiry_reminder` runs as the approving human (enforcing active balance, valid email,
// and fail-closed suppression checks). Custom subject/body must carry expectedBalanceAmount so partial
// redemptions between proposal creation and approval are rejected cleanly instead of sending stale copy.
const zGiftCardExpiryReminderProposalPayload = giftCardSendExpiryReminder.input.superRefine((payload, ctx) => {
  if ((payload.subject !== undefined || payload.body !== undefined) && payload.expectedBalanceAmount === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['expectedBalanceAmount'],
      message: 'expectedBalanceAmount is required when providing custom subject or body',
    });
  }
});

export const giftCardSendExpiryReminderApproved = defineCommand({
  name: 'crm.gift_card.send_expiry_reminder_approved',
  input: zApprovedCall(zGiftCardExpiryReminderProposalPayload),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.gift_card_expiry_reminder_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.gift_card', id: input.payload.giftCardId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const sent = await ctx.run<Record<string, unknown>>('crm.gift_card.send_expiry_reminder', input.payload);
    ctx.audit({ approved_command: 'crm.gift_card.send_expiry_reminder' });
    return sent;
  },
});

// Proposal-only twin for Dy sending a grounded CTV monthly commission settlement notice email (#12847, Wave I3):
// Dy proposes via `ludy_crm_affiliate_send_settlement_notice`; an owner/admin approves in the Inbox before
// `crm.affiliate.send_settlement_notice` runs as the approving human (enforcing RBAC, valid non-suppressed email,
// non-empty statement, and expectedNetPayableVnd staleness guard when custom copy is provided).
const zAffiliateSettlementNoticeProposalPayload = affiliateSendSettlementNotice.input.superRefine((payload, ctx) => {
  if (payload.subject !== undefined || payload.body !== undefined) {
    if (payload.expectedNetPayableVnd === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedNetPayableVnd'],
        message: 'expectedNetPayableVnd is required when providing custom subject or body',
      });
    }
    if (payload.expectedSettled === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedSettled'],
        message: 'expectedSettled is required when providing custom subject or body',
      });
    }
  }
});

export const affiliateSendSettlementNoticeApproved = defineCommand({
  name: 'crm.affiliate.send_settlement_notice_approved',
  input: zApprovedCall(zAffiliateSettlementNoticeProposalPayload),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.affiliate_settlement_notice_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.affiliate_partner', id: input.payload.affiliatePartnerId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const sent = await ctx.run<Record<string, unknown>>('crm.affiliate.send_settlement_notice', input.payload);
    ctx.audit({ approved_command: 'crm.affiliate.send_settlement_notice' });
    return sent;
  },
});

// Proposal-only twin for Dy sending a grounded 1-to-1 birthday perk or consumable reorder reminder (#12846, Wave I2):
// Runs only from an approved proposal as the approving human (enforcing active party, pinned subscribed contactPointId,
// optional party-locked voucher, internal /p/<slug> checkout path, and fail-closed suppression checks).
const zLifecycleSendReminderProposalPayload = zLifecycleSendReminderInput.extend({
  contactPointId: zId,
});

export const lifecycleSendReminderApproved = defineCommand({
  name: 'crm.lifecycle.send_reminder_approved',
  input: zApprovedCall(zLifecycleSendReminderProposalPayload),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.lifecycle_reminder_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.lifecycle_reminder', id: input.payload.partyId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const sent = await ctx.run<Record<string, unknown>>('crm.lifecycle.send_reminder', input.payload);
    ctx.audit({ approved_command: 'crm.lifecycle.send_reminder' });
    return sent;
  },
});

// Proposal-only twin for Dy sending a grounded back-in-stock notice to a waitlisted contact (#12849, Wave I5):
// Dy proposes via `ludy_crm_restock_waitlist_send_notice`; a human approves in the Inbox before
// `crm.restock_waitlist.send_notice` runs as the approving human (enforcing waiting status, in-stock item,
// non-erased canonical contact email, and fail-closed suppression checks).
export const restockWaitlistSendNoticeApproved = defineCommand({
  name: 'crm.restock_waitlist.send_notice_approved',
  input: zApprovedCall(restockWaitlistSendNotice.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'crm.restock_waitlist_notice_send',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'crm.restock_waitlist', id: input.payload.waitlistId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const sent = await ctx.run<Record<string, unknown>>('crm.restock_waitlist.send_notice', input.payload);
    ctx.audit({ approved_command: 'crm.restock_waitlist.send_notice' });
    return sent;
  },
});

export const crmEngageProposalCommands = [
  quoteSendApproved,
  quoteAcceptApproved,
  salesOrderCreateDirectApproved,
  salesOrderSendPaymentLinkApproved,
  eventTypeCreateApproved,
  bookingCreateApproved,
  bookingMoveApproved,
  bookingCancelApproved,
  bookingRebookInviteApproved,
  bookingSendDepositReminderApproved,
  bookingZnsRemindApproved,
  orderZnsNotifyApproved,
  whatsappTemplateSendApproved,
  orderShipmentCreateApproved,
  salesOrderDeliverApproved,
  salesOrderConfirmApproved,
  salesOrderCancelApproved,
  customFieldFillApproved,
  servicePackSendRenewalApproved,
  groupSessionSendWaitlistOfferApproved,
  giftCardSendExpiryReminderApproved,
  affiliateSendSettlementNoticeApproved,
  lifecycleSendReminderApproved,
  restockWaitlistSendNoticeApproved,
];
