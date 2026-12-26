// SPDX-License-Identifier: AGPL-3.0-only
// Direct Sales Orders from Inbox / Chat Commerce (Wave D1, #12121) on PostgreSQL 17:
// - `crm.sales_order.create_direct` creates a confirmed frozen `DH-YYYY-NNNN` order without a prior quote or deal,
//   derives `sourceChannel` from the conversation's `channel_connection.provider`, computes decimal totals server-side,
//   auto-creates and links a person contact when the thread has none, and keeps zero-PII audit rows.
// - `crm.sales_order.list({ conversationId })`, `crm.sales_order.handoff`, and `crm.sales_order.deliver` work cleanly on direct orders.
// - `ON DELETE SET NULL (conversation_id)` is allowed by `sales_order_guard` when a conversation is purged while preserving financial immutability.
// - `crm.sales_order.create_direct_approved` waits as a tainted proposal, enforces customer message citation and person-linked thread (#8188),
//   and runs `crm.sales_order.create_direct` once as the approving human upon MFA approval.
// - `crm.sales_order.chat_suggest_source` returns bounded inbound messages, contact info, earlier lines, and presets with cross-org isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { z } from 'zod';
import { createOrg, upsertIdentity } from '@ludy/kernel';
import { defineCommand } from '@ludy/kernel-runtime';
import {
  vietnamToday,
  type ConversationEvent,
  type ConversationIngested,
  type EngageProposalView,
  type SalesOrder,
  type SalesOrderDeliveryChanged,
  type SalesOrderHandoff,
  type SalesOrderPage,
} from '@ludy/kernel-contract';
import type { ChatOrderSuggestSource } from '@ludy/mod-crm';
import { financeQueries } from '@ludy/mod-finance';
import { ADMIN, ENGAGE_SCOPE, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;

const clearOrderConvAsPerson = defineCommand({
  name: 'kernel.direct_order_guard_test.clear_conv',
  input: z.strictObject({ orderId: z.string().uuid() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input) => {
    await sql`UPDATE ludy_crm.sales_order SET conversation_id = NULL WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.orderId}::uuid`.execute(ctx.trx);
    return { ok: true };
  },
});

const itemLine = (over: Record<string, unknown> = {}) => ({
  kind: 'item' as const,
  description: 'Cà phê rang xay 500g',
  unit: 'gói',
  quantity: '2',
  unitPrice: '150000',
  vatRate: '10%',
  ...over,
});

suite('direct sales orders from Inbox / Chat Commerce (#12121)', () => {
  let h: Harness;
  let zaloConnId = '';
  let partyId = '';
  let viewerId = '';
  let tick = 0;

  beforeAll(async () => {
    h = await startHarness('crm_direct_orders', { commands: [clearOrderConvAsPerson], queries: financeQueries });
    zaloConnId = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'zalo_oa', $3, 'Zalo OA Shop', $4)`,
      [h.orgId, zaloConnId, `oa-${randomUUID().slice(0, 8)}`, h.owner],
    );
    partyId = (
      await h.q<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, phone, address, email)
         VALUES ($1, 'Nguyễn Thị Lan', 'person', '0909123456', '45 Hai Bà Trưng, Q.1', 'lan@example.test')
         RETURNING id`,
        [h.orgId],
      )
    ).rows[0]?.id as string;
    viewerId = await upsertIdentity(h.db, {
      issuer: 'crm-direct-orders',
      subject: `viewer-${randomUUID()}`,
      email: `viewer-${randomUUID().slice(0, 8)}@direct-orders.test`,
      name: 'Viewer',
    });
    await h.q(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [h.orgId, viewerId],
    );
  }, 300_000);

  afterAll(async () => {
    await h?.stop();
  });

  const exec = <O = unknown>(command: string, input: unknown, userId = h.owner) =>
    h.runtime.execute<O>(command, input, { actor: h.person(userId), orgId: h.orgId });

  const query = <O = unknown>(name: string, input: unknown, userId = h.owner) =>
    h.runtime.query<O>(name, input, { actor: h.person(userId), orgId: h.orgId });

  async function seedZaloThread(opts: {
    text?: string;
    contactName?: string;
    linkTo?: string | null;
    linkedBy?: 'person' | 'grant';
    at?: Date;
  } = {}): Promise<{ conversationId: string; messageId: string }> {
    const threadId = `zalo-${randomUUID().slice(0, 8)}`;
    tick += 1;
    const at = opts.at ?? new Date();
    const event: ConversationEvent = {
      kind: 'direct',
      threadId,
      messageId: `zm-${threadId}`,
      direction: 'in',
      contact: { id: `zu-${tick}`, name: opts.contactName ?? 'Khách Zalo' },
      text: opts.text ?? 'Cho mình đặt 2 gói cà phê rang xay 500g nhé',
      at: at.toISOString(),
    };
    await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', {
      connectionId: zaloConnId,
      events: [event],
    });
    const conversationId = (
      await h.q<{ id: string }>(
        `SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3`,
        [h.orgId, zaloConnId, threadId],
      )
    ).rows[0]?.id as string;
    if (opts.linkTo) {
      const mark = opts.linkedBy ?? 'person';
      await h.q(
        `UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = $4 WHERE org_id = $1 AND id = $2`,
        [h.orgId, conversationId, opts.linkTo, mark],
      );
    }
    const messageId = (
      await h.q<{ id: string }>(
        `SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in' LIMIT 1`,
        [h.orgId, conversationId],
      )
    ).rows[0]?.id as string;
    return { conversationId, messageId };
  }

  it('creates a direct order for a linked Zalo thread, computes server-side decimal totals, supports list/handoff/deliver, and emits zero-PII audit', async () => {
    const { conversationId } = await seedZaloThread({ linkTo: partyId });
    const otherThread = await seedZaloThread({ linkTo: partyId });

    const created = await exec<SalesOrder>('crm.sales_order.create_direct', {
      conversationId,
      lines: [
        itemLine({ quantity: '2', unitPrice: '150000', vatRate: '10%' }),
        { kind: 'text', description: 'Giao giờ hành chính' },
      ],
    });

    expect(created.number).toMatch(/^DH-\d{4}-\d{4}$/);
    expect(created.quoteId).toBeNull();
    expect(created.quoteNumber).toBeNull();
    expect(created.dealId).toBeNull();
    expect(created.dealTitle).toBeNull();
    expect(created.partyId).toBe(partyId);
    expect(created.conversationId).toBe(conversationId);
    expect(created.sourceChannel).toBe('zalo_oa');
    expect(created.acceptedVia).toBe('chat');
    expect(created.status).toBe('confirmed');
    expect(created.buyer).toMatchObject({
      kind: 'consumer',
      name: 'Nguyễn Thị Lan',
      address: '45 Hai Bà Trưng, Q.1',
      email: 'lan@example.test',
    });
    expect(created.subtotal).toBe('300000');
    expect(created.vatAmount).toBe('30000');
    expect(created.total).toBe('330000');
    expect(created.lines).toHaveLength(2);

    // Filter by conversationId returns strictly orders for that thread.
    const listed = await query<SalesOrderPage>('crm.sales_order.list', { conversationId });
    expect(listed.items.map((o) => o.id)).toEqual([created.id]);
    expect(listed.items[0]).toMatchObject({
      conversationId,
      sourceChannel: 'zalo_oa',
      quoteId: null,
      dealId: null,
    });
    const otherList = await query<SalesOrderPage>('crm.sales_order.list', {
      conversationId: otherThread.conversationId,
    });
    expect(otherList.items).toEqual([]);

    // Handoff to Finance and partial delivery work cleanly on direct orders.
    const handoff = await query<SalesOrderHandoff>('crm.sales_order.handoff', { orderId: created.id });
    expect(handoff).toMatchObject({
      orderId: created.id,
      orderNumber: created.number,
      subtotal: '300000',
      vatAmount: '30000',
      total: '330000',
    });
    const delivered = await exec<SalesOrderDeliveryChanged>('crm.sales_order.deliver', {
      orderId: created.id,
      lineNo: 1,
      quantity: '1',
    });
    expect(delivered.deliveredQuantity).toBe('1');
    expect(delivered.remainingQuantity).toBe('1');

    // Audit row holds IDs and counts only, never buyer PII or amounts.
    const audit = (
      await h.q<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.sales_order.create_direct' AND outcome = 'ok' ORDER BY occurred_at DESC LIMIT 1`,
        [h.orgId],
      )
    ).rows[0]?.detail;
    expect(audit).toMatchObject({
      orderId: created.id,
      partyId,
      conversationId,
      sourceChannel: 'zalo_oa',
      acceptedVia: 'chat',
      lineCount: 2,
      autoCreatedParty: false,
    });
    expect(JSON.stringify(audit)).not.toContain('Nguyễn Thị Lan');
    expect(JSON.stringify(audit)).not.toContain('0909123456');
    expect(JSON.stringify(audit)).not.toContain('330000');
  });

  it('auto-creates and links a person contact when an Inbox thread has no linked contact, and preserves financial immutability when the conversation is deleted', async () => {
    const { conversationId } = await seedZaloThread({ contactName: 'Anh Minh Chat', linkTo: null });

    const created = await exec<SalesOrder>('crm.sales_order.create_direct', {
      conversationId,
      buyerName: 'Trần Văn Minh',
      buyerPhone: '0912345678',
      buyerAddress: '88 Nguyễn Huệ, Q.1',
      lines: [itemLine({ quantity: '1', unitPrice: '200000', vatRate: '8%' })],
    });

    expect(created.buyer).toMatchObject({
      kind: 'consumer',
      name: 'Trần Văn Minh',
      address: '88 Nguyễn Huệ, Q.1',
    });
    expect(created.total).toBe('216000');

    // Thread was linked to the newly created person contact by a person (#8188).
    const conv = (
      await h.q<{ party_id: string | null; party_linked_by: string | null }>(
        `SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [h.orgId, conversationId],
      )
    ).rows[0];
    expect(conv).toEqual({ party_id: created.partyId, party_linked_by: 'person' });

    const party = (
      await h.q<{ kind: string; name: string; phone: string | null }>(
        `SELECT kind, name, phone FROM ludy_kernel.party WHERE org_id = $1 AND id = $2`,
        [h.orgId, created.partyId],
      )
    ).rows[0];
    expect(party).toEqual({ kind: 'person', name: 'Trần Văn Minh', phone: '0912345678' });

    // Clearing conversation_id while the conversation still exists is refused under a human actor.
    await expect(
      exec('kernel.direct_order_guard_test.clear_conv', { orderId: created.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const stillLinked = await query<SalesOrder>('crm.sales_order.get', { orderId: created.id });
    expect(stillLinked.conversationId).toBe(conversationId);

    // Erasing the conversation via kernel.conversation.erase_contact as owner (v_actor = 'user', R3 MFA)
    // exercises the real ON DELETE SET NULL branch in sales_order_guard() without altering financial fields.
    await h.runtime.execute(
      'kernel.conversation.erase_contact',
      { conversationId, confirm: true },
      { actor: h.person(h.owner, true), orgId: h.orgId },
    );
    const afterDelete = await query<SalesOrder>('crm.sales_order.get', { orderId: created.id });
    expect(afterDelete.conversationId).toBeNull();
    expect(afterDelete.sourceChannel).toBe('zalo_oa');
    expect(afterDelete.total).toBe('216000');
  });

  it('refuses viewers, cross-org conversations, future order dates, zero totals, and missing buyer identity', async () => {
    const { conversationId } = await seedZaloThread({ linkTo: partyId });

    // Viewer is refused (403).
    await expect(
      exec('crm.sales_order.create_direct', { conversationId, lines: [itemLine()] }, viewerId),
    ).rejects.toMatchObject({ status: 403 });

    // Member with direct.read ONLY (no direct.write) is refused (403) even when the thread is already linked.
    const readOnlyMemberId = await upsertIdentity(h.db, {
      issuer: 'crm-direct-orders',
      subject: `ro-member-${randomUUID()}`,
      email: `ro-member-${randomUUID().slice(0, 8)}@direct-orders.test`,
      name: 'Read Only Desk Member',
    });
    await h.q(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [h.orgId, readOnlyMemberId]);
    await h.q(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)`,
      [h.orgId, readOnlyMemberId, h.owner],
    );
    await h.q(
      `INSERT INTO ludy_kernel.role_permission (role_key, permission) VALUES ('desk.agent', 'kernel.conversation.direct.read') ON CONFLICT DO NOTHING`,
    );
    await h.q(
      `DELETE FROM ludy_kernel.role_permission WHERE role_key = 'desk.agent' AND permission = 'kernel.conversation.direct.write'`,
    );
    try {
      await expect(
        exec('crm.sales_order.create_direct', { conversationId, lines: [itemLine()] }, readOnlyMemberId),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    } finally {
      await h.q(
        `INSERT INTO ludy_kernel.role_permission (role_key, permission) VALUES ('desk.agent', 'kernel.conversation.direct.write') ON CONFLICT DO NOTHING`,
      );
    }

    // Cross-org conversation is refused (404).
    const foreignUser = await upsertIdentity(h.db, {
      issuer: 'crm-direct-orders',
      subject: `foreign-${randomUUID()}`,
      email: `foreign-${randomUUID().slice(0, 8)}@direct-orders.test`,
      name: 'Foreign',
    });
    const foreignOrg = (await createOrg(h.runtime, h.person(foreignUser), 'Other Shop')).orgId;
    await expect(
      h.runtime.execute(
        'crm.sales_order.create_direct',
        { conversationId, lines: [itemLine()] },
        { actor: h.person(foreignUser), orgId: foreignOrg },
      ),
    ).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', status: 404 });

    // Future order date is refused (422).
    const futureYear = Number(vietnamToday().slice(0, 4)) + 1;
    await expect(
      exec('crm.sales_order.create_direct', {
        conversationId,
        orderDate: `${futureYear}-01-15`,
        lines: [itemLine()],
      }),
    ).rejects.toMatchObject({ code: 'ORDER_DATE_INVALID', status: 422 });

    // Zero quantity / unit price is refused (422).
    await expect(
      exec('crm.sales_order.create_direct', {
        conversationId,
        lines: [itemLine({ unitPrice: '0' })],
      }),
    ).rejects.toMatchObject({ code: 'ORDER_LINE_INVALID', status: 422 });

    // Missing conversationId, partyId, and buyerName is refused at validation.
    await expect(
      exec('crm.sales_order.create_direct', { lines: [itemLine()] }),
    ).rejects.toBeDefined();
  });

  it('proposal twin (crm.sales_order.create_direct_approved): stays pending until MFA approval, renders Inbox about card, enforces message citation and #8188 link trust, and runs once as the approver', async () => {
    const { conversationId, messageId } = await seedZaloThread({
      text: 'Chốt đơn 3 gói cà phê 500g ship Q.1 nhé',
      linkTo: partyId,
    });
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const payload = {
      conversationId,
      messageId,
      currency: 'VND',
      lines: [itemLine({ quantity: '3', unitPrice: '150000', vatRate: '10%' })],
    };

    const made = await h.propose(actor, 'crm.sales_order.create_direct_approved', payload);
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({
      status: 'pending',
      command: 'crm.sales_order.create_direct_approved',
      kind: 'crm.sales_order_create_direct',
      tainted: true,
      payload,
    });
    expect(await h.executions('crm.sales_order.create_direct', made.proposalId)).toBe(0);

    // Direct user call to proposal twin is forbidden (403).
    await expect(
      exec('crm.sales_order.create_direct_approved', { payload }),
    ).rejects.toMatchObject({ status: 403 });

    // Inbox view includes orderItems, orderTotal, citationState, and citedMessage so approver sees exact facts.
    const inboxView = await h.runtime.query<{
      engage?: { about: Array<{ label: string; value: string }> } | null;
    }>('kernel.inbox.get', { id: made.proposalId }, { actor: h.person(h.owner), orgId: h.orgId });
    expect(inboxView.engage?.about).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'orderItems', value: expect.stringContaining('Cà phê rang xay 500g') }),
        expect.objectContaining({ label: 'orderTotal', value: '495000 VND' }),
        expect.objectContaining({ label: 'citationState', value: 'ok' }),
      ]),
    );

    // Approve with MFA: executes once as the approving human and creates the confirmed direct order.
    const approved = (await h.approve(made.proposalId)) as SalesOrder;
    expect(approved.number).toMatch(/^DH-\d{4}-\d{4}$/);
    expect(approved.conversationId).toBe(conversationId);
    expect(approved.sourceChannel).toBe('zalo_oa');
    expect(approved.total).toBe('495000');
    expect((await h.proposal(made.proposalId)).status).toBe('executed');
    expect(await h.executions('crm.sales_order.create_direct', made.proposalId)).toBe(1);

    // Audit row records approved_command and cited_message_id under the human approver (never grant).
    const twinAudit = (
      await h.q<{ actor_type: string; actor_id: string | null; detail: Record<string, unknown> }>(
        `SELECT actor_type, actor_id, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.sales_order.create_direct_approved' AND outcome = 'ok' ORDER BY occurred_at DESC LIMIT 1`,
        [h.orgId],
      )
    ).rows[0];
    expect(twinAudit?.actor_type).toBe('user');
    expect(twinAudit?.actor_id).toBe(h.owner);
    expect(twinAudit?.detail).toMatchObject({
      approved_command: 'crm.sales_order.create_direct',
      cited_message_id: messageId,
      conversation_id: conversationId,
    });

    // Missing messageId (different conversation or nonexistent) is refused at approval.
    const badMsgProp = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
      conversationId,
      messageId: randomUUID(),
      currency: 'VND',
      lines: [itemLine()],
    });
    await expect(h.approve(badMsgProp.proposalId)).rejects.toMatchObject({ code: 'ORDER_MESSAGE_NOT_FOUND', status: 404 });
    expect((await h.proposal(badMsgProp.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.sales_order.create_direct', badMsgProp.proposalId)).toBe(0);

    // AI-linked conversation (party_linked_by = 'grant', #8188) is refused at approval.
    const grantLinked = await seedZaloThread({ linkTo: partyId, linkedBy: 'grant' });
    const grantLinkedProp = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
      conversationId: grantLinked.conversationId,
      messageId: grantLinked.messageId,
      currency: 'VND',
      lines: [itemLine()],
    });
    await expect(h.approve(grantLinkedProp.proposalId)).rejects.toMatchObject({ code: 'ORDER_MESSAGE_NOT_CUSTOMER', status: 422 });
    expect((await h.proposal(grantLinkedProp.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.sales_order.create_direct', grantLinkedProp.proposalId)).toBe(0);

    // Outbound seller message is refused at approval.
    const outboundMsgId = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, body, send_state)
       VALUES ($1, $2, $3, $4, 'direct', 99, 'out', now(), now(), 'member', $5, 'Shop chốt đơn giúp bạn nhé', 'sent')`,
      [h.orgId, outboundMsgId, conversationId, zaloConnId, h.owner],
    );
    const outProp = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
      conversationId,
      messageId: outboundMsgId,
      currency: 'VND',
      lines: [itemLine()],
    });
    await expect(h.approve(outProp.proposalId)).rejects.toMatchObject({ code: 'ORDER_MESSAGE_NOT_CUSTOMER', status: 422 });
    expect((await h.proposal(outProp.proposalId)).status).toBe('pending');

    // Unlinked thread + AI-chosen partyId is refused at approval (#8188), and the approval card
    // shows citationState = 'wrong_thread' plus the server-owned contact name (never spoofed by buyerName).
    const unlinked = await seedZaloThread({ contactName: 'Khách thật từ Zalo', linkTo: null });
    const hijackProp = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
      conversationId: unlinked.conversationId,
      messageId: unlinked.messageId,
      partyId,
      buyerName: 'Tên giả AI gửi',
      currency: 'VND',
      lines: [itemLine()],
    });
    const hijackView = await query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: hijackProp.proposalId });
    const hijackAbout = new Map((hijackView.engage?.about ?? []).map((a) => [a.label, a.value]));
    expect(hijackAbout.get('party')).toBe('Khách thật từ Zalo');
    expect(hijackAbout.get('citationState')).toBe('wrong_thread');
    await expect(h.approve(hijackProp.proposalId)).rejects.toMatchObject({ code: 'CONVERSATION_PARTY_MISMATCH', status: 422 });
    expect((await h.proposal(hijackProp.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.sales_order.create_direct', hijackProp.proposalId)).toBe(0);

    // 20 lines (proposal limit): approval card computes exact orderTotal across ALL 20 lines and keeps
    // the full `lines` field untruncated below VALUE_MAX so approvers see every item before approving.
    const maxLines = Array.from({ length: 20 }, (_, i) =>
      itemLine({ description: `Sản phẩm #${i + 1}`, quantity: '1', unitPrice: '10000', vatRate: '0%' }),
    );
    const maxProp = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
      conversationId,
      messageId,
      currency: 'VND',
      lines: maxLines,
    });
    const maxView = await query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: maxProp.proposalId });
    const maxAbout = new Map((maxView.engage?.about ?? []).map((a) => [a.label, a.value]));
    expect(maxAbout.get('orderTotal')).toBe('200000 VND');
    const maxLinesField = maxView.engage?.fields.find((f) => f.key === 'lines');
    expect(maxLinesField).toBeDefined();
    expect(JSON.parse(maxLinesField!.value)).toHaveLength(20);

    // >20 lines or >7,500 serialized chars: rejected fail-closed so hidden items/prices can never be truncated.
    const tooManyLines = Array.from({ length: 21 }, (_, i) =>
      itemLine({ description: `Sản phẩm #${i + 1}`, quantity: '1', unitPrice: '10000', vatRate: '0%' }),
    );
    await expect(
      h.propose(actor, 'crm.sales_order.create_direct_approved', {
        conversationId,
        messageId,
        currency: 'VND',
        lines: tooManyLines,
      }),
    ).rejects.toBeDefined();

    const oversizedLines = Array.from({ length: 20 }, (_, i) =>
      itemLine({
        description: `Sản phẩm ${i + 1} ${'A'.repeat(420)}`,
        quantity: '1',
        unitPrice: '10000',
        vatRate: '0%',
      }),
    );
    await expect(
      h.propose(actor, 'crm.sales_order.create_direct_approved', {
        conversationId,
        messageId,
        currency: 'VND',
        lines: oversizedLines,
      }),
    ).rejects.toBeDefined();

    // PDPL erasure: erasing the conversation via kernel.conversation.erase_contact sweeps pending
    // crm.sales_order.create_direct_approved via engage_proposal_erase_gone() (payload blanked, status rejected).
    await h.runtime.execute(
      'kernel.conversation.erase_contact',
      { conversationId: unlinked.conversationId, confirm: true },
      { actor: h.person(h.owner, true), orgId: h.orgId },
    );
    const erasedProp = await h.proposal(hijackProp.proposalId);
    expect(erasedProp.status).toBe('rejected');
    expect(erasedProp.payload).toEqual({ erased: true });

    // Linked contact + equivalent phone in +84 format is accepted (canonicalPhoneKey match),
    // while a genuinely conflicting buyerPhone is refused cleanly (422) rather than silently dropped.
    const samePhoneOrder = await exec<SalesOrder>('crm.sales_order.create_direct', {
      conversationId,
      buyerPhone: '+84 909 123 456',
      lines: [itemLine()],
    });
    expect(samePhoneOrder.partyId).toBe(partyId);
    await expect(
      exec('crm.sales_order.create_direct', {
        conversationId,
        buyerPhone: '0900000111',
        lines: [itemLine()],
      }),
    ).rejects.toMatchObject({ code: 'BUYER_PHONE_CONTACT_EXISTS', status: 422 });
  });

  it('chat_suggest_source returns bounded inbound customer messages, contact details, earlier lines, and presets with cross-org isolation', async () => {
    const { conversationId, messageId } = await seedZaloThread({
      text: 'Gửi giúp mình 2 gói cà phê rang xay 500g nha',
      linkTo: partyId,
    });
    // Seed a confirmed direct order inside this test so it passes standalone (-t) without depending on earlier tests.
    await exec<SalesOrder>('crm.sales_order.create_direct', {
      conversationId,
      lines: [itemLine()],
    });
    await h.q(
      `INSERT INTO ludy_crm.quote_preset (org_id, name, description, unit, unit_price, vat_rate, active, created_by)
       VALUES ($1, 'Cà phê 500g', 'Cà phê rang xay 500g', 'gói', 150000, '10%', true, $2)`,
      [h.orgId, h.owner],
    );

    const source = await query<ChatOrderSuggestSource>('crm.sales_order.chat_suggest_source', {
      conversationId,
    });
    expect(source.conversationId).toBe(conversationId);
    expect(source.sourceChannel).toBe('zalo_oa');
    expect(source.wordsAllowed).toBe(true);
    expect(source.contactName).toBe('Nguyễn Thị Lan');
    expect(source.contactPhone).toBe('0909123456');
    expect(source.contactAddress).toBe('45 Hai Bà Trưng, Q.1');
    expect(source.messages).toEqual([{ id: messageId, body: 'Gửi giúp mình 2 gói cà phê rang xay 500g nha' }]);
    expect(source.presets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Cà phê 500g',
          description: 'Cà phê rang xay 500g',
          unitPrice: '150000',
          vatRate: '10%',
        }),
      ]),
    );
    expect(source.earlier.some((e) => e.description === 'Cà phê rang xay 500g')).toBe(true);

    // Viewer is refused (403).
    await expect(
      query('crm.sales_order.chat_suggest_source', { conversationId }, viewerId),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org caller gets 404.
    const foreignUser = await upsertIdentity(h.db, {
      issuer: 'crm-direct-orders',
      subject: `foreign-suggest-${randomUUID()}`,
      email: `foreign-suggest-${randomUUID().slice(0, 8)}@direct-orders.test`,
      name: 'Foreign Suggest',
    });
    const foreignOrg = (await createOrg(h.runtime, h.person(foreignUser), 'Foreign Org')).orgId;
    await expect(
      h.runtime.query(
        'crm.sales_order.chat_suggest_source',
        { conversationId },
        { actor: h.person(foreignUser), orgId: foreignOrg },
      ),
    ).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', status: 404 });
  });

  it('validates stockItemId and previews resolved SKU/name/unit on crm.sales_order.create_direct_approved', async () => {
    const { conversationId, messageId } = await seedZaloThread({
      text: 'Chốt 2 gói cà phê rang xay 500g nhé',
      linkTo: partyId,
    });
    const defaultEntityId = (
      await h.q<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC, id ASC LIMIT 1`,
        [h.orgId],
      )
    ).rows[0]?.id as string;
    const branchEntityId = (
      await h.q<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh phụ', 'branch', $2) RETURNING id`,
        [h.orgId, h.owner],
      )
    ).rows[0]?.id as string;

    const activeItemId = (
      await h.q<{ id: string }>(
        `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account, trade, active)
         VALUES ($1, $2, 'CF-500', 'Cà phê rang xay 500g', 'gói', '156', 'goods', true)
         RETURNING id`,
        [h.orgId, defaultEntityId],
      )
    ).rows[0]?.id as string;
    const inactiveItemId = (
      await h.q<{ id: string }>(
        `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account, trade, active)
         VALUES ($1, $2, 'CF-OLD', 'Cà phê cũ ngừng bán', 'gói', '156', 'goods', false)
         RETURNING id`,
        [h.orgId, defaultEntityId],
      )
    ).rows[0]?.id as string;
    const wrongEntityItemId = (
      await h.q<{ id: string }>(
        `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account, trade, active)
         VALUES ($1, $2, 'CF-BR', 'Cà phê chi nhánh phụ', 'gói', '156', 'goods', true)
         RETURNING id`,
        [h.orgId, branchEntityId],
      )
    ).rows[0]?.id as string;

    // Foreign org active stock item (must never resolve or pass validation across org boundaries).
    const foreignUser = await upsertIdentity(h.db, {
      issuer: 'crm-direct-orders',
      subject: `foreign-stock-${randomUUID()}`,
      email: `foreign-stock-${randomUUID().slice(0, 8)}@direct-orders.test`,
      name: 'Foreign Stock',
    });
    const foreignOrg = (await createOrg(h.runtime, h.person(foreignUser), 'Foreign Stock Org')).orgId;
    const foreignEntityId = (
      await h.q<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC, id ASC LIMIT 1`,
        [foreignOrg],
      )
    ).rows[0]?.id as string;
    const foreignItemId = (
      await h.q<{ id: string }>(
        `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account, trade, active)
         VALUES ($1, $2, 'SECRET-SKU', 'Mặt hàng tổ chức khác', 'gói', '156', 'goods', true)
         RETURNING id`,
        [foreignOrg, foreignEntityId],
      )
    ).rows[0]?.id as string;

    const { actor } = await h.grant([ENGAGE_SCOPE]);

    // 1. Valid active stock item in default issuer entity (case-insensitive unit match + omitted unit):
    // preview shows resolved SKU, name, and unit; approval succeeds and links stockItemId.
    const { unit: _omittedUnit, ...lineWithoutUnit } = itemLine({
      description: 'Cà phê không ghi đơn vị',
      stockItemId: activeItemId,
    });
    const validProp = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
      conversationId,
      messageId,
      currency: 'VND',
      lines: [
        itemLine({ description: 'Cà phê rang xay', unit: ' GÓI ', stockItemId: activeItemId }),
        lineWithoutUnit,
      ],
    });
    const validView = await query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: validProp.proposalId });
    const validAbout = new Map((validView.engage?.about ?? []).map((a) => [a.label, a.value]));
    expect(validAbout.get('orderItems')).toContain('[CF-500 - Cà phê rang xay 500g (gói)]');
    expect(JSON.parse(validAbout.get('orderStockLinks') ?? '[]')).toEqual([
      { line: 1, status: 'ok', code: 'CF-500', name: 'Cà phê rang xay 500g', unit: 'gói' },
      { line: 2, status: 'ok', code: 'CF-500', name: 'Cà phê rang xay 500g', unit: 'gói' },
    ]);
    const approvedOrder = (await h.approve(validProp.proposalId)) as SalesOrder;
    expect(approvedOrder.lines[0]?.stockItemId).toBe(activeItemId);
    expect(approvedOrder.lines[1]?.stockItemId).toBe(activeItemId);

    // 2. Unknown, inactive, wrong-legal-entity, and cross-org stockItemId are all flagged invalid (zero cross-org leak)
    // and rejected with ORDER_STOCK_ITEM_INVALID (422) at approval.
    for (const badId of [randomUUID(), inactiveItemId, wrongEntityItemId, foreignItemId]) {
      const prop = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
        conversationId,
        messageId,
        currency: 'VND',
        lines: [itemLine({ stockItemId: badId })],
      });
      const view = await query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: prop.proposalId });
      const about = new Map((view.engage?.about ?? []).map((a) => [a.label, a.value]));
      expect(about.get('orderItems')).toContain('[stock: invalid]');
      expect(about.get('orderItems')).not.toContain('SECRET-SKU');
      expect(about.get('orderItems')).not.toContain('Mặt hàng tổ chức khác');
      expect(JSON.parse(about.get('orderStockLinks') ?? '[]')).toEqual([{ line: 1, status: 'invalid' }]);
      await expect(h.approve(prop.proposalId)).rejects.toMatchObject({ code: 'ORDER_STOCK_ITEM_INVALID', status: 422 });
      expect((await h.proposal(prop.proposalId)).status).toBe('pending');
      expect(await h.executions('crm.sales_order.create_direct', prop.proposalId)).toBe(0);
    }

    // 3. Unit mismatch surfaces status: 'unit_mismatch' with server SKU/name/units and is rejected (422).
    const mismatchProp = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
      conversationId,
      messageId,
      currency: 'VND',
      lines: [itemLine({ unit: 'hộp', stockItemId: activeItemId })],
    });
    const mismatchView = await query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: mismatchProp.proposalId });
    const mismatchAbout = new Map((mismatchView.engage?.about ?? []).map((a) => [a.label, a.value]));
    expect(JSON.parse(mismatchAbout.get('orderStockLinks') ?? '[]')).toEqual([
      { line: 1, status: 'unit_mismatch', code: 'CF-500', name: 'Cà phê rang xay 500g', unit: 'gói', lineUnit: 'hộp' },
    ]);
    await expect(h.approve(mismatchProp.proposalId)).rejects.toMatchObject({ code: 'ORDER_STOCK_ITEM_INVALID', status: 422 });
    expect((await h.proposal(mismatchProp.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.sales_order.create_direct', mismatchProp.proposalId)).toBe(0);

    // 4. Finance disabled for org: stockItemId cannot be validated, surfaces invalid, and approval is rejected (422).
    await h.runtime.execute('kernel.org.set_app', { module: 'finance', enabled: false }, { actor: h.person(h.owner, true), orgId: h.orgId });
    try {
      const offProp = await h.propose(actor, 'crm.sales_order.create_direct_approved', {
        conversationId,
        messageId,
        currency: 'VND',
        lines: [itemLine({ stockItemId: activeItemId })],
      });
      const offView = await query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: offProp.proposalId });
      const offAbout = new Map((offView.engage?.about ?? []).map((a) => [a.label, a.value]));
      expect(JSON.parse(offAbout.get('orderStockLinks') ?? '[]')).toEqual([{ line: 1, status: 'invalid' }]);
      await expect(h.approve(offProp.proposalId)).rejects.toMatchObject({ code: 'ORDER_STOCK_ITEM_INVALID', status: 422 });
      expect((await h.proposal(offProp.proposalId)).status).toBe('pending');
      expect(await h.executions('crm.sales_order.create_direct', offProp.proposalId)).toBe(0);
    } finally {
      await h.runtime.execute('kernel.org.set_app', { module: 'finance', enabled: true }, { actor: h.person(h.owner, true), orgId: h.orgId });
    }
  });
});
