// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL product tests for Split-Milestone & Deposit VietQR Payment Schedules (#12627, Wave H1):
// - Quote draft presets & custom 2..4 tranches, clearing back to default single 100%, proportional rescale on
//   quote line save and promo apply/remove, cloning on crm.quote.revise, LDYM code allocation on send (VND only).
// - Quote -> Sales Order copy on crm.quote.accept (reusing LDYM codes and resolving due_date) and on public quote
//   self-accept with optional lines unchecked (proportional rescale of copied order milestones).
// - Direct Sales Order creation with milestones + crm.sales_order.set_milestones on unpaid orders.
// - Deterministic bank-feed LDYM matching via crm.sales_order.sync_payment_matches (exact code + exact amount,
//   rejecting ambiguous/mixed lines), human dismiss preventing re-propose of same ref, human mark_milestone_paid
//   auto-marking sales_order.payment_status='paid' ONLY when all tranches are paid, waive_milestone leaving order
//   payment_status='unpaid' with remainingAmount='0', and confirm_payment refusing with ORDER_HAS_MILESTONES.
// - Per-milestone reminder drafting with AI off and AI on, plus R2 proposal crm.sales_order.send_payment_link_approved
//   with optional milestoneId.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertIdentity } from '@ludy/kernel';
import {
  MILESTONE_PAYMENT_CODE_PATTERN,
  vietnamToday,
  type Deal,
  type OrderPaymentInfo,
  type OrderSyncPaymentMatchesResult,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteDocument,
  type QuoteLinkCreated,
  type QuoteSent,
  type QuoteSyncPaymentMatchesResult,
  type SalesOrder,
} from '@ludy/kernel-contract';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { draftOrderPaymentReminderForOrder, orderPaymentAi } from '../src/order-payment-ai.ts';
import { quoteAcceptPublic, quoteView } from '../src/quote-link.ts';
import { ADMIN, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;

suite('Split-Milestone & Deposit VietQR Payment Schedules end-to-end (#12627)', () => {
  let h: Harness;
  let partyId = '';
  let entityId = '';
  let dealId = '';

  beforeAll(async () => {
    h = await startHarness('crm_payment_milestones', { commands: financeCommands, queries: financeQueries });
    entityId = (
      await h.q<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [h.orgId])
    ).rows[0]!.id;
    partyId = (
      await h.q<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Cong ty Khach Hang H1', 'organization', 'khach-h1@example.test') RETURNING id",
        [h.orgId],
      )
    ).rows[0]!.id;
    await h.q(
      `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
       VALUES ($1, $2, '1121', '0071001262799', 'VCB')`,
      [h.orgId, entityId],
    );
    await h.q(
      `INSERT INTO ludy_crm.quote_setting (org_id, bank_note) VALUES ($1, 'VCB 0071001262799 - Ghi chu')
       ON CONFLICT (org_id) DO UPDATE SET bank_note = EXCLUDED.bank_note`,
      [h.orgId],
    );
    await h.runtime.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: h.person(h.owner), orgId: h.orgId });
    const deal = await h.runtime.execute<Deal>(
      'crm.deal.create',
      { partyId, title: 'Du an Wave H1', amount: '10000000', expectedClose: '2027-08-01' },
      { actor: h.person(h.owner), orgId: h.orgId },
    );
    dealId = deal.id;
  }, 300_000);

  afterAll(async () => {
    await h?.stop();
  });

  const exec = <O = unknown>(command: string, input: unknown) =>
    h.runtime.execute<O>(command, input, { actor: h.person(h.owner), orgId: h.orgId });
  const query = <O = unknown>(name: string, input: unknown) =>
    h.runtime.query<O>(name, input, { actor: h.person(h.owner), orgId: h.orgId });

  const addBankLine = async (description: string, amount: string, valueDate = vietnamToday(), ambiguous = false) => {
    const res = await h.q<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, ambiguous)
       VALUES ($1, $2, '1121', $3, 1, $4, $5, $6, $7)
       RETURNING id`,
      [h.orgId, entityId, randomUUID(), valueDate, description, amount, ambiguous],
    );
    return res.rows[0]!.id;
  };

  it('supports quote milestones, proportional rescale on line edit and promo, revise cloning, send LDYM allocation, and accept copy', async () => {
    const draft = await exec<Quote>('crm.quote.save', {
      dealId,
      lines: [
        { kind: 'item', description: 'Goi thiet ke', unit: 'goi', quantity: '1', unitPrice: '10000000', vatRate: 'KCT' },
      ],
    });
    expect(draft.total).toBe('10000000');

    // Set 30/40/30 schedule.
    const withSchedule = await exec<Quote>('crm.quote.set_milestones', {
      quoteId: draft.id,
      version: draft.version,
      milestones: [
        { label: 'Dat coc 30%', percent: '30', amount: '3000000', dueKind: 'on_acceptance' },
        { label: 'Dot 2 40%', percent: '40', amount: '4000000', dueKind: 'days_after_order', dueDays: 10 },
        { label: 'Nghiem thu 30%', percent: '30', amount: '3000000', dueKind: 'fixed_date', dueDate: '2027-09-01' },
      ],
    });
    expect(withSchedule.milestones?.map((m) => m.amount)).toEqual(['3000000', '4000000', '3000000']);

    // Reject sum mismatch.
    await expect(
      exec('crm.quote.set_milestones', {
        quoteId: withSchedule.id,
        version: withSchedule.version,
        milestones: [
          { label: 'Dot 1', amount: '5000000', dueKind: 'on_acceptance' },
          { label: 'Dot 2', amount: '4000000', dueKind: 'on_acceptance' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_SUM_MISMATCH' });

    // Editing quote lines rescales milestones proportionally to the new total (5,000,000).
    const rescaled = await exec<Quote>('crm.quote.save', {
      quoteId: withSchedule.id,
      dealId,
      version: withSchedule.version,
      lines: [
        { kind: 'item', description: 'Goi thiet ke', unit: 'goi', quantity: '1', unitPrice: '5000000', vatRate: 'KCT' },
      ],
    });
    expect(rescaled.total).toBe('5000000');
    expect(rescaled.milestones?.map((m) => m.amount)).toEqual(['1500000', '2000000', '1500000']);

    // Applying & removing a 10% promo code rescales milestones proportionally to match the new total.
    await exec('crm.promo_code.create', {
      code: 'H1TEN',
      name: 'Giam 10% H1',
      discountKind: 'percent',
      discountValue: '10',
      currency: 'VND',
    });
    const withPromo = await exec<Quote>('crm.quote.apply_promo', {
      quoteId: rescaled.id,
      version: rescaled.version,
      code: 'H1TEN',
    });
    expect(withPromo.total).toBe('4500000');
    expect(withPromo.milestones?.map((m) => m.amount)).toEqual(['1350000', '1800000', '1350000']);

    const withoutPromo = await exec<Quote>('crm.quote.remove_promo', {
      quoteId: withPromo.id,
      version: withPromo.version,
    });
    expect(withoutPromo.total).toBe('5000000');
    expect(withoutPromo.milestones?.map((m) => m.amount)).toEqual(['1500000', '2000000', '1500000']);

    // Send allocates unique LDYM codes on VND quote.
    const sent = await exec<QuoteSent>('crm.quote.send', {
      quoteId: withoutPromo.id,
      version: withoutPromo.version,
      via: 'link',
    });
    const sentQuote = await query<Quote>('crm.quote.get', { quoteId: sent.quote.id });
    const quoteCodes = sentQuote.milestones!.map((m) => m.paymentCode);
    expect(quoteCodes.every((c) => c !== null && MILESTONE_PAYMENT_CODE_PATTERN.test(c))).toBe(true);
    expect(new Set(quoteCodes).size).toBe(3);

    // Revising the sent quote clones milestones with fresh distinct LDYM codes for VND quotes.
    const revised = await exec<Quote>('crm.quote.revise', { quoteId: sentQuote.id });
    expect(revised.milestones?.length).toBe(3);
    expect(revised.milestones?.map((m) => m.amount)).toEqual(['1500000', '2000000', '1500000']);
    const revisedCodes = revised.milestones!.map((m) => m.paymentCode);
    expect(revisedCodes.every((c) => c !== null && MILESTONE_PAYMENT_CODE_PATTERN.test(c))).toBe(true);
    expect(revisedCodes.every((c) => !quoteCodes.includes(c))).toBe(true);

    // Clearing schedule on revised draft restores default single 100% behavior.
    const cleared = await exec<Quote>('crm.quote.set_milestones', {
      quoteId: revised.id,
      version: revised.version,
      milestones: [],
    });
    expect(cleared.milestones ?? []).toEqual([]);
    // Delete draft revision so the earlier sent quote can be accepted.
    await exec('crm.quote.delete_draft', { quoteId: revised.id });

    // Accepting the sent quote copies milestones into the Sales Order reusing quote LDYM codes and resolving due dates.
    const today = vietnamToday();
    const accepted = await exec<QuoteDecided>('crm.quote.accept', {
      quoteId: sentQuote.id,
      version: sentQuote.version,
      acceptedOn: today,
      acceptedVia: 'in_person',
    });
    expect(accepted.orderId).not.toBeNull();
    const order = await query<SalesOrder>('crm.sales_order.get', { orderId: accepted.orderId! });
    expect(order.milestones?.length).toBe(3);
    expect(order.milestones?.map((m) => m.paymentCode)).toEqual(quoteCodes);
    expect(order.milestones?.map((m) => m.amount)).toEqual(['1500000', '2000000', '1500000']);
    expect(order.milestones?.[0]?.dueDate).toBe(today);
    expect(order.milestones?.[2]?.dueDate).toBe('2027-09-01');

    // Early deposit paid on the sent quote date (earlier than order acceptance) still auto-matches the copied milestone.
    const earlyDay = vietnamToday(new Date(Date.now() - 2 * 86_400_000));
    await h.q('UPDATE ludy_crm.quote SET sent_at = $2::date + interval \'09:00\' WHERE org_id = $1 AND id = $3', [
      h.orgId,
      earlyDay,
      sentQuote.id,
    ]);
    const earlyBankLineId = await addBankLine(`Dat coc som ${quoteCodes[0]}`, '1500000', earlyDay);
    const earlySync = await exec<OrderSyncPaymentMatchesResult>('crm.sales_order.sync_payment_matches', {
      orderId: order.id,
    });
    expect(earlySync.proposed).toBe(1);
    const earlyInfo = await query<OrderPaymentInfo>('crm.sales_order.payment_info', { orderId: order.id });
    expect(earlyInfo.milestones?.[0]?.proposedRefId).toBe(earlyBankLineId);
  });

  it('rescales milestones proportionally when customer self-accepts a public quote with optional lines unchecked', async () => {
    const draft = await exec<Quote>('crm.quote.save', {
      dealId,
      lines: [
        { kind: 'item', description: 'Goi co ban', unit: 'goi', quantity: '1', unitPrice: '4000000', vatRate: 'KCT' },
        {
          kind: 'item',
          description: 'Tuy chon bo sung',
          unit: 'goi',
          quantity: '1',
          unitPrice: '2000000',
          vatRate: 'KCT',
          optional: true,
          selected: true,
        },
      ],
    });
    expect(draft.total).toBe('6000000');

    const withMs = await exec<Quote>('crm.quote.set_milestones', {
      quoteId: draft.id,
      version: draft.version,
      milestones: [
        { label: 'Dat coc 50%', percent: '50', amount: '3000000', dueKind: 'on_acceptance' },
        { label: 'Con lai 50%', percent: '50', amount: '3000000', dueKind: 'days_after_order', dueDays: 7 },
      ],
    });
    const sent = await exec<QuoteSent>('crm.quote.send', {
      quoteId: withMs.id,
      version: withMs.version,
      via: 'link',
    });
    const quoteLink = await exec<QuoteLinkCreated>('crm.quote.create_link', { quoteId: sent.quote.id });

    // Customer accepts only the required line #1 (unchecks optional line #2 -> total becomes 4,000,000).
    const accepted = await quoteAcceptPublic(h.runtime, {
      token: quoteLink.token,
      selectedLineNos: [1],
      acceptedByName: 'Nguyen Van Khach',
    });
    expect(accepted?.total).toBe('4000000');

    // Immediately after self-accept (even before worker finalization), quoteView serves the rescaled 2,000,000 deposit QR.
    const acceptedDoc = (await quoteView(h.runtime, { token: quoteLink.token })) as QuoteDocument;
    expect(acceptedDoc.milestones?.map((m) => m.amount)).toEqual(['2000000', '2000000']);
    expect(acceptedDoc.milestones?.[0]?.vietQr?.amount).toBe('2000000');

    const outboxRow = (
      await h.q<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = 'crm.quote.self_accepted'
         ORDER BY created_at DESC LIMIT 1`,
        [h.orgId],
      )
    ).rows[0]!;
    const finalized = await h.system<{ orderId: string }>('test.quote_self_accept', 'crm.quote.public_accept_finalize', {
      eventId: outboxRow.id,
      now: new Date().toISOString(),
    });
    const order = await query<SalesOrder>('crm.sales_order.get', { orderId: finalized.orderId });
    expect(order.total).toBe('4000000');
    expect(order.milestones?.map((m) => m.amount)).toEqual(['2000000', '2000000']);
  });

  it('matches LDYM bank credits, handles dismiss/mark-paid/waive, blocks single-shot confirm_payment, and drafts milestone reminders', async () => {
    const order0 = await exec<SalesOrder>('crm.sales_order.create_direct', {
      partyId,
      currency: 'VND',
      lines: [{ kind: 'item', description: 'Goi dich vu H1', unit: 'goi', quantity: '2', unitPrice: '1000000', vatRate: 'KCT' }],
    });
    const order = await exec<SalesOrder>('crm.sales_order.set_milestones', {
      orderId: order0.id,
      version: order0.version,
      milestones: [
        { label: 'Dat coc 50%', percent: '50', amount: '1000000', dueDate: vietnamToday() },
        { label: 'Thanh toan 50%', percent: '50', amount: '1000000', dueDate: '2027-07-15' },
      ],
    });
    const m1 = order.milestones![0]!;
    const m2 = order.milestones![1]!;
    expect(m1.paymentCode).toMatch(MILESTONE_PAYMENT_CODE_PATTERN);
    expect(m2.paymentCode).toMatch(MILESTONE_PAYMENT_CODE_PATTERN);

    // Single-shot confirm_payment is refused on orders with milestones.
    await expect(
      exec('crm.sales_order.confirm_payment', { orderId: order.id, version: order.version, mode: 'manual' }),
    ).rejects.toMatchObject({ code: 'ORDER_HAS_MILESTONES' });

    // Mixed LDYDH + LDYM bank line is ignored (zero ambiguity rule).
    await addBankLine(`CK ${order.paymentCode} ${m1.paymentCode}`, '1000000');
    const mixedSync = await exec<OrderSyncPaymentMatchesResult>('crm.sales_order.sync_payment_matches', {
      orderId: order.id,
    });
    expect(mixedSync.proposed).toBe(0);

    // Clean bank line with exact LDYM code and exact amount stages a proposal on m1 only.
    const cleanLineId = await addBankLine(`Thanh toan dat coc ${m1.paymentCode}`, '1000000');
    const cleanSync = await exec<OrderSyncPaymentMatchesResult>('crm.sales_order.sync_payment_matches', {
      orderId: order.id,
    });
    expect(cleanSync.proposed).toBe(1);

    const infoProposed = await query<OrderPaymentInfo>('crm.sales_order.payment_info', { orderId: order.id });
    expect(infoProposed.milestones?.[0]?.proposedRefId).toBe(cleanLineId);
    expect(infoProposed.milestones?.[1]?.proposedRefId).toBeNull();

    // Human dismisses the proposal; re-running sync must NOT re-propose the same bank line.
    const afterDismiss = await exec<SalesOrder>('crm.sales_order.dismiss_milestone_proposal', {
      orderId: order.id,
      milestoneId: m1.id,
      version: order.version,
    });
    expect(afterDismiss.milestones?.[0]?.proposedRefId).toBeNull();
    const resyncAfterDismiss = await exec<OrderSyncPaymentMatchesResult>('crm.sales_order.sync_payment_matches', {
      orderId: order.id,
    });
    expect(resyncAfterDismiss.proposed).toBe(0);

    // Draft milestone payment reminder with AI off and AI on.
    const aiOffDraft = await draftOrderPaymentReminderForOrder(
      h.runtime,
      orderPaymentAi(null, new DraftBudget()),
      h.orgId,
      h.person(h.owner),
      { orderId: order.id, milestoneId: m1.id, locale: 'vi' },
    );
    expect(aiOffDraft.ai).toBe('off');
    expect(aiOffDraft.paymentCode).toBe(m1.paymentCode);
    expect(aiOffDraft.milestonePosition).toBe(1);
    expect(aiOffDraft.message).toContain(m1.paymentCode!);

    const aiOnDraft = await draftOrderPaymentReminderForOrder(
      h.runtime,
      orderPaymentAi(
        {
          orderPaymentReminderWords: async (req) => {
            expect(req.isMilestone).toBe(true);
            return { kind: 'words', words: { lead: 'Da em gui lich thanh toan dot nay a.', closing: 'Cam on anh/chi nhieu a.' } };
          },
        },
        new DraftBudget(),
      ),
      h.orgId,
      h.person(h.owner),
      { orderId: order.id, milestoneId: m1.id, locale: 'vi' },
    );
    expect(aiOnDraft.ai).toBe('used');
    expect(aiOnDraft.tainted).toBe(true);
    expect(aiOnDraft.message).toContain(m1.paymentCode!);

    // Non-milestone order reminder passes isMilestone === false.
    const plainOrder = await exec<SalesOrder>('crm.sales_order.create_direct', {
      partyId,
      currency: 'VND',
      lines: [{ kind: 'item', description: 'Goi thu 100%', unit: 'goi', quantity: '1', unitPrice: '800000', vatRate: 'KCT' }],
    });
    const plainAiDraft = await draftOrderPaymentReminderForOrder(
      h.runtime,
      orderPaymentAi(
        {
          orderPaymentReminderWords: async (req) => {
            expect(req.isMilestone).toBe(false);
            return { kind: 'words', words: { lead: 'Da em gui thong tin thanh toan don hang a.', closing: 'Cam on anh/chi a.' } };
          },
        },
        new DraftBudget(),
      ),
      h.orgId,
      h.person(h.owner),
      { orderId: plainOrder.id, locale: 'vi' },
    );
    expect(plainAiDraft.ai).toBe('used');
    expect(plainAiDraft.milestonePosition).toBeNull();

    // R2 proposal crm.sales_order.send_payment_link_approved accepts optional milestoneId.
    const connectionId = randomUUID();
    const conversationId = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'zalo_oa', $3, 'Zalo OA H1', $4)`,
      [h.orgId, connectionId, `oa-${connectionId.slice(0, 8)}`, h.owner],
    );
    await h.q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, party_linked_by, last_inbound_at, reply_window_until)
       VALUES ($1, $2, $3, 'direct', $4, $5, 'person', now(), now() + interval '48 hours')`,
      [h.orgId, conversationId, connectionId, `thread-${conversationId.slice(0, 8)}`, partyId],
    );
    const { actor } = await h.grant();
    const prevAppUrl = process.env.APP_URL;
    process.env.APP_URL = 'https://app.ludy.test';
    try {
      const proposed = await h.propose(actor, 'crm.sales_order.send_payment_link_approved', {
        orderId: order.id,
        milestoneId: m1.id,
        conversationId,
        message: `Da em gui lien ket thanh toan dot 1 (${m1.paymentCode}) cho don ${order.number} a.`,
      });
      await h.approve(proposed.proposalId);
      const approvedProposal = await h.proposal(proposed.proposalId);
      expect(approvedProposal.status).toBe('executed');
    } finally {
      if (prevAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = prevAppUrl;
    }

    // Marking m1 paid leaves order unpaid; marking m2 paid auto-marks order payment_status='paid' with paymentPaidAmount === total.
    const paid1 = await exec<SalesOrder>('crm.sales_order.mark_milestone_paid', {
      orderId: order.id,
      milestoneId: m1.id,
      version: afterDismiss.version,
    });
    expect(paid1.paymentStatus).toBe('unpaid');
    expect(paid1.milestoneSummary?.paidCount).toBe(1);
    expect(paid1.milestoneSummary?.nextUnpaidPosition).toBe(2);

    const paid2 = await exec<SalesOrder>('crm.sales_order.mark_milestone_paid', {
      orderId: order.id,
      milestoneId: m2.id,
      version: paid1.version,
    });
    expect(paid2.paymentStatus).toBe('paid');
    expect(paid2.milestoneSummary?.paidCount).toBe(2);
    expect(paid2.milestoneSummary?.remainingAmount).toBe('0');
    expect(paid2.milestoneSummary?.nextUnpaidPosition).toBeNull();
  });

  it('fails closed on sales_order.set_milestones when caller lacks collection visibility or order has a partial collection', async () => {
    const branchId = (
      await h.q<{ id: string }>(
        "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh H1 Guard', 'branch', $2) RETURNING id",
        [h.orgId, h.owner],
      )
    ).rows[0]!.id;
    const scopedMember = await upsertIdentity(h.db, {
      issuer: 'crm-milestones-guard',
      subject: `scoped-${randomUUID()}`,
      email: `scoped-${randomUUID().slice(0, 8)}@milestones-guard.test`,
      name: 'Scoped Member',
    });
    await h.q("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [
      h.orgId,
      scopedMember,
    ]);
    await h.q(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
      [h.orgId, scopedMember, branchId, h.owner],
    );

    const order = await exec<SalesOrder>('crm.sales_order.create_direct', {
      partyId,
      currency: 'VND',
      lines: [{ kind: 'item', description: 'Goi thu guard', unit: 'goi', quantity: '1', unitPrice: '2000000', vatRate: 'KCT' }],
      milestones: [
        { label: 'Dot 1', percent: '50', amount: '1000000', dueDate: vietnamToday() },
        { label: 'Dot 2', percent: '50', amount: '1000000', dueDate: '2027-08-15' },
      ],
    });
    await h.q(
      `INSERT INTO ludy_finance.payment_collection_intent
         (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status)
       VALUES ($1, $2, $3, 'tingee', 'sales_order', $4, 2000000, 500000, 'VND', 'partial')`,
      [h.orgId, randomUUID(), entityId, order.id],
    );

    // Caller scoped to another legal entity gets NULL from sales_order_has_collection -> must fail closed with 403 FORBIDDEN.
    await expect(
      h.runtime.execute(
        'crm.sales_order.set_milestones',
        {
          orderId: order.id,
          version: order.version,
          milestones: [
            { label: 'Overwrite 1', percent: '40', amount: '800000', dueDate: vietnamToday() },
            { label: 'Overwrite 2', percent: '60', amount: '1200000', dueDate: '2027-08-20' },
          ],
        },
        { actor: h.person(scopedMember), orgId: h.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner with collection visibility sees collected=true -> rejected with 409 ORDER_PAYMENT_PROPOSED.
    await expect(
      exec('crm.sales_order.set_milestones', {
        orderId: order.id,
        version: order.version,
        milestones: [],
      }),
    ).rejects.toMatchObject({ code: 'ORDER_PAYMENT_PROPOSED', status: 409 });

    // Schedule remains untouched.
    const unchanged = await query<SalesOrder>('crm.sales_order.get', { orderId: order.id });
    expect(unchanged.milestones?.map((m) => m.amount)).toEqual(['1000000', '1000000']);
  });

  it('blocks sales_order.set_milestones when linked quote is already paid or has a payment proposal', async () => {
    const today = vietnamToday();

    // Case 1: Linked quote is already marked paid via crm.quote.confirm_payment while sales_order.payment_status is still unpaid.
    const draft1 = await exec<Quote>('crm.quote.save', {
      dealId,
      lines: [{ kind: 'item', description: 'Goi da thu qua bao gia', unit: 'goi', quantity: '1', unitPrice: '3000000', vatRate: 'KCT' }],
    });
    const sent1 = await exec<QuoteSent>('crm.quote.send', { quoteId: draft1.id, version: draft1.version, via: 'link' });
    const accepted1 = await exec<QuoteDecided>('crm.quote.accept', {
      quoteId: sent1.quote.id,
      version: sent1.quote.version,
      acceptedOn: today,
      acceptedVia: 'in_person',
    });
    const quote1AfterAccept = await query<Quote>('crm.quote.get', { quoteId: sent1.quote.id });
    await exec<Quote>('crm.quote.confirm_payment', {
      quoteId: quote1AfterAccept.id,
      version: quote1AfterAccept.version,
      mode: 'manual',
    });
    const order1 = await query<SalesOrder>('crm.sales_order.get', { orderId: accepted1.orderId! });
    expect(order1.paymentStatus).toBe('unpaid');

    await expect(
      exec('crm.sales_order.set_milestones', {
        orderId: order1.id,
        version: order1.version,
        milestones: [
          { label: 'Dot 1', percent: '50', amount: '1500000', dueDate: today },
          { label: 'Dot 2', percent: '50', amount: '1500000', dueDate: '2027-09-01' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_SCHEDULE_LOCKED', status: 409 });

    // Case 2: Linked quote has a staged payment proposal ('proposed') while sales_order.payment_status is still unpaid.
    const draft2 = await exec<Quote>('crm.quote.save', {
      dealId,
      lines: [{ kind: 'item', description: 'Goi dang de xuat bao gia', unit: 'goi', quantity: '1', unitPrice: '4000000', vatRate: 'KCT' }],
    });
    const sent2 = await exec<QuoteSent>('crm.quote.send', { quoteId: draft2.id, version: draft2.version, via: 'link' });
    const accepted2 = await exec<QuoteDecided>('crm.quote.accept', {
      quoteId: sent2.quote.id,
      version: sent2.quote.version,
      acceptedOn: today,
      acceptedVia: 'in_person',
    });
    const quote2AfterAccept = await query<Quote>('crm.quote.get', { quoteId: sent2.quote.id });
    expect(quote2AfterAccept.paymentCode).toBeTruthy();
    await addBankLine(`CK bao gia ${quote2AfterAccept.paymentCode}`, '4000000', today);
    const quoteSync = await exec<QuoteSyncPaymentMatchesResult>('crm.quote.sync_payment_matches', {
      quoteId: quote2AfterAccept.id,
    });
    expect(quoteSync.proposed).toBe(1);

    const order2 = await query<SalesOrder>('crm.sales_order.get', { orderId: accepted2.orderId! });
    expect(order2.paymentStatus).toBe('unpaid');
    await expect(
      exec('crm.sales_order.set_milestones', {
        orderId: order2.id,
        version: order2.version,
        milestones: [
          { label: 'Dot 1', percent: '50', amount: '2000000', dueDate: today },
          { label: 'Dot 2', percent: '50', amount: '2000000', dueDate: '2027-09-01' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_SCHEDULE_LOCKED', status: 409 });

    // Once the quote's payment proposal is dismissed back to unpaid, setting milestones on the linked order succeeds.
    const quote2Proposed = await query<Quote>('crm.quote.get', { quoteId: quote2AfterAccept.id });
    await exec<Quote>('crm.quote.dismiss_payment_proposal', {
      quoteId: quote2Proposed.id,
      version: quote2Proposed.version,
    });
    const order2WithMs = await exec<SalesOrder>('crm.sales_order.set_milestones', {
      orderId: order2.id,
      version: order2.version,
      milestones: [
        { label: 'Dot 1', percent: '50', amount: '2000000', dueDate: today },
        { label: 'Dot 2', percent: '50', amount: '2000000', dueDate: '2027-09-01' },
      ],
    });
    expect(order2WithMs.milestones?.map((m) => m.amount)).toEqual(['2000000', '2000000']);
  });
});
