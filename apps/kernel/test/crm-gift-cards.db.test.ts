// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB product-flow tests for Digital Gift Cards and Prepaid Store Credit Wallets VND (#12629, Wave H3):
// - Issuing digital gift cards (preset/custom VND amounts, custom/auto codes, optional one-time public link token)
//   and customer-bound prepaid store credit wallets (enforcing party requirement and deriving party from sourceOrderId).
// - Standalone partial and full redemptions with exact decimal arithmetic and append-only ledger rows.
// - Quote integration: redeeming a gift card onto a draft quote, auto-restoring on draft quote delete and quote decline.
// - Sales Order integration: redeeming a gift card onto an unpaid confirmed order, auto-restoring on order cancel,
//   and 1-click retention store credit issuance linked to a cancelled order.
// - Voiding a gift card (owner/admin), public balance viewer (/-/gift#<token>) + link rotation/revocation,
//   and Customer Hub (`customerPortalView`) giftCards section.
// - Landing-page mini-catalog promo preview & checkout atomic gift card redemption + uniform invalid errors.
// - Dy expiry reminder draft (AI-off fallback + AI-on + kill switch) & R2 email send, plus Uy seasonal promo copy draft.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  type CustomerPortalLinkCreated,
  type Deal,
  type EngageWakeCrm,
  type GiftCardDetail,
  type GiftCardIssueResult,
  type GiftCardLedgerListResult,
  type GiftCardLinkCreated,
  type GiftCardListResult,
  type GiftCardPartySummaryResult,
  type GiftCardRedeemResult,
  type GiftCardRestoreResult,
  type GiftCardSendExpiryReminderResult,
  type GiftCardVoidResult,
  type OrderPaymentInfo,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteLinkCreated,
  type QuoteSent,
  type QuoteSyncPaymentMatchesResult,
  type SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeQueries } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { customerPortalView } from '../src/customer-portal-link.ts';
import {
  draftGiftCardExpiryReminder,
  draftGiftCardPromoCopy,
  giftCardAi,
} from '../src/gift-card-ai.ts';
import { giftCardView } from '../src/gift-card-link.ts';
import { finalizeQuoteSelfAcceptAndWake } from '../src/mcp-wake-quote.ts';
import { quoteAcceptPublic, quoteView } from '../src/quote-link.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CRM Digital Gift Cards and Prepaid Store Credit Wallets VND (#12629, Wave H3)', () => {
  const dbName = `ludy_test_gift_cards_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(tag: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test-gift-cards',
      subject: `${tag}-${randomUUID()}`,
      email: `${tag}-${randomUUID().slice(0, 8)}@giftcards.test`,
      name: `Owner ${tag}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Spa ${tag}`);
    const { partyId, otherPartyId } = await admin(async (c) => {
      const p1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901234567')
         RETURNING id`,
        [orgId, `Khach ${tag}`, `${tag}-customer@giftcards.test`],
      );
      const p2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0907654321')
         RETURNING id`,
        [orgId, `Khach Khac ${tag}`, `${tag}-other@giftcards.test`],
      );
      return { partyId: p1.rows[0]!.id, otherPartyId: p2.rows[0]!.id };
    });
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    return { orgId, owner, partyId, otherPartyId };
  }

  async function createDraftQuote(orgId: string, owner: string, partyId: string, unitPrice = '1500000') {
    const actor = asUser(owner);
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor, orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      {
        title: `Deal ${randomUUID().slice(0, 6)}`,
        stageId: openStage.id,
        partyId,
        amount: unitPrice,
        currency: 'VND',
        expectedClose: '2027-07-01',
      },
      { actor, orgId },
    );
    const quote = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: deal.id,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: 'Goi cham soc da cao cap',
            unit: 'goi',
            quantity: '1',
            unitPrice,
            vatRate: '0%',
          },
        ],
      },
      { actor, orgId },
    );
    return { deal, quote };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    appDb = createDb(appPool);
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries],
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('issues digital gift cards and store credit wallets, redeems partially and fully, restores, and voids', async () => {
    const { orgId, owner, partyId } = await makeOrg('issue-redeem');
    const actor = asUser(owner);

    // Store credit requires a partyId or sourceOrderId.
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        { kind: 'store_credit', amount: '500000', currency: 'VND' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'STORE_CREDIT_REQUIRES_PARTY', status: 422 });

    // Issue a 1,000,000 VND digital gift card with optional custom prefix (server appends 60-bit CSPRNG suffix),
    // then mint a one-time public link.
    const issued = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'gift_card',
        code: 'gc-tet2027',
        amount: '1000000',
        currency: 'VND',
        partyId,
        recipientLabel: 'Tang chi Lan dip Tet',
        note: 'Khach da chuyen khoan 1M',
        expiresInDays: 10,
      },
      { actor, orgId },
    );
    expect(issued.card.code).toMatch(/^GC-TET2027-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(issued.card.initialAmount).toBe('1000000');
    expect(issued.card.balanceAmount).toBe('1000000');
    expect(issued.card.status).toBe('active');
    expect(issued.card.expiringSoon).toBe(true);
    expect(issued.card.hasActiveLink).toBe(false);
    expect(issued.entry.entryKind).toBe('issue');
    expect(issued.entry.deltaAmount).toBe('1000000');

    const initialLink = await rt.execute<GiftCardLinkCreated>(
      'crm.gift_card.link_create',
      { giftCardId: issued.card.id },
      { actor, orgId },
    );
    expect(initialLink.path).toBe(`/-/gift#${initialLink.token}`);

    // Issuing another card with the same prefix generates a distinct high-entropy code.
    const secondSamePrefix = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', code: 'GC-TET2027', amount: '500000', currency: 'VND' },
      { actor, orgId },
    );
    expect(secondSamePrefix.card.code).toMatch(/^GC-TET2027-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(secondSamePrefix.card.code).not.toBe(issued.card.code);

    // Partial redemption of 350,000 VND (case-insensitive full code).
    const r1 = await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { code: issued.card.code.toLowerCase(), amount: '350000', note: 'Dich vu goi dau' },
      { actor, orgId },
    );
    expect(r1.appliedAmount).toBe('350000');
    expect(r1.card.balanceAmount).toBe('650000');
    expect(r1.card.status).toBe('active');
    expect(r1.entry.entryKind).toBe('redeem');
    expect(r1.entry.deltaAmount).toBe('-350000');
    expect(r1.entry.balanceAfter).toBe('650000');

    // Overdraw redemption is refused.
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: issued.card.id, amount: '700000' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_INSUFFICIENT_BALANCE', status: 409 });

    // Restore 150,000 VND back to the card.
    const restored = await rt.execute<GiftCardRestoreResult>(
      'crm.gift_card.restore',
      { giftCardId: issued.card.id, amount: '150000', note: 'Hoan huy dich vu phu' },
      { actor, orgId },
    );
    expect(restored.card.balanceAmount).toBe('800000');
    expect(restored.entry.entryKind).toBe('refund_restore');
    expect(restored.entry.deltaAmount).toBe('150000');

    // Public balance viewer works with the minted token and shows append-only history without PII.
    const pub = await giftCardView(rt, { token: initialLink.token });
    expect(pub).not.toBeNull();
    expect(pub?.code).toBe(issued.card.code);
    expect(pub?.balanceAmount).toBe('800000');
    expect(pub?.initialAmount).toBe('1000000');
    expect(pub?.recentHistory.length).toBe(3);

    // Rotate link invalidates the old token; revoke makes the new token return null.
    const rotated = await rt.execute<GiftCardLinkCreated>(
      'crm.gift_card.link_create',
      { giftCardId: issued.card.id },
      { actor, orgId },
    );
    expect(rotated.token).not.toBe(initialLink.token);
    expect(await giftCardView(rt, { token: initialLink.token })).toBeNull();
    expect((await giftCardView(rt, { token: rotated.token }))?.balanceAmount).toBe('800000');

    await rt.execute('crm.gift_card.revoke_link', { giftCardId: issued.card.id }, { actor, orgId });
    expect(await giftCardView(rt, { token: rotated.token })).toBeNull();

    // Full redemption depletes the card.
    const r2 = await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: issued.card.id, amount: '800000' },
      { actor, orgId },
    );
    expect(r2.card.balanceAmount).toBe('0');
    expect(r2.card.status).toBe('depleted');

    // List, get, ledger, and party summary queries match exact state.
    const detail = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: issued.card.id }, { actor, orgId });
    expect(detail.ledger.length).toBe(4);
    const ledgerRes = await rt.query<GiftCardLedgerListResult>(
      'crm.gift_card.ledger_list',
      { giftCardId: issued.card.id },
      { actor, orgId },
    );
    expect(ledgerRes.entries.length).toBe(4);

    // Issue a second card and void it.
    const toVoid = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'store_credit', amount: '500000', currency: 'VND', partyId },
      { actor, orgId },
    );
    const voided = await rt.execute<GiftCardVoidResult>(
      'crm.gift_card.void',
      { giftCardId: toVoid.card.id, reason: 'Phat hanh nham menh gia' },
      { actor, orgId },
    );
    expect(voided.card.status).toBe('voided');
    expect(voided.card.balanceAmount).toBe('0');
    expect(voided.entry?.entryKind).toBe('void');
    expect(voided.entry?.deltaAmount).toBe('-500000');

    await expect(
      rt.execute('crm.gift_card.redeem', { giftCardId: toVoid.card.id, amount: '100000' }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_VOIDED', status: 409 });

    const listRes = await rt.query<GiftCardListResult>('crm.gift_card.list', {}, { actor, orgId });
    expect(listRes.cards.length).toBe(3);
    expect(listRes.activeCount).toBe(1);
    expect(listRes.totalActiveBalanceVnd).toBe('500000');

    const summary = await rt.query<GiftCardPartySummaryResult>(
      'crm.gift_card.party_summary',
      { partyId },
      { actor, orgId },
    );
    expect(summary.cards.length).toBe(2);
  });

  it('applies gift cards on quotes and sales orders, auto-restores on delete/decline/cancel, and issues retention store credit', async () => {
    const { orgId, owner, partyId } = await makeOrg('quote-order');
    const actor = asUser(owner);

    const card = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '500000', currency: 'VND', partyId },
      { actor, orgId },
    );

    // 1. Apply onto draft quote, refuse manual restore while active, then delete draft -> balance auto-restores!
    const { quote: q1 } = await createDraftQuote(orgId, owner, partyId, '1200000');
    const appliedQ1 = await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, quoteId: q1.id },
      { actor, orgId },
    );
    expect(appliedQ1.appliedAmount).toBe('500000');
    expect(appliedQ1.targetAmountDue).toBe('700000');
    expect(appliedQ1.card.balanceAmount).toBe('0');

    await expect(
      rt.execute(
        'crm.gift_card.restore',
        { giftCardId: card.card.id, quoteId: q1.id, amount: '500000', note: 'Should reject active quote' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_STILL_APPLIED', status: 409 });

    await rt.execute('crm.quote.delete_draft', { quoteId: q1.id }, { actor, orgId });
    const afterDelete = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(afterDelete.card.balanceAmount).toBe('500000');
    expect(afterDelete.card.status).toBe('active');
    expect(afterDelete.ledger[0]?.entryKind).toBe('refund_restore');

    // 2. Apply onto another quote, send, then decline -> balance auto-restores!
    const { quote: q2 } = await createDraftQuote(orgId, owner, partyId, '800000');
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, quoteId: q2.id, amount: '300000' },
      { actor, orgId },
    );
    const q2Sent = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: q2.id, version: q2.version + 1, via: 'link' },
      { actor, orgId },
    );
    await rt.execute<QuoteDecided>(
      'crm.quote.decline',
      { quoteId: q2.id, version: q2Sent.quote.version, reason: 'Khach tam hoan' },
      { actor, orgId },
    );
    const afterDecline = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(afterDecline.card.balanceAmount).toBe('500000');

    // 2b. Apply onto a quote, send, then supersede by sending a revision -> balance auto-restores!
    const { quote: qSup } = await createDraftQuote(orgId, owner, partyId, '900000');
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, quoteId: qSup.id, amount: '200000' },
      { actor, orgId },
    );
    await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: qSup.id, version: qSup.version + 1, via: 'link' },
      { actor, orgId },
    );
    const qSupRev = await rt.execute<Quote>('crm.quote.revise', { quoteId: qSup.id }, { actor, orgId });
    await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: qSupRev.id, version: qSupRev.version, via: 'link' },
      { actor, orgId },
    );
    const afterSupersede = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(afterSupersede.card.balanceAmount).toBe('500000');

    // 3. Create confirmed Sales Order (via accepted quote), apply gift card on unpaid order, cancel order -> auto-restore!
    const { quote: q3 } = await createDraftQuote(orgId, owner, partyId, '1500000');
    const q3Sent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: q3.id, version: q3.version, via: 'link' }, { actor, orgId });
    const accepted = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: q3.id, version: q3Sent.quote.version }, { actor, orgId });
    expect(accepted.orderId).toBeTruthy();

    const appliedOrder = await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, salesOrderId: accepted.orderId! },
      { actor, orgId },
    );
    expect(appliedOrder.appliedAmount).toBe('500000');
    expect(appliedOrder.targetAmountDue).toBe('1000000');

    const orderView = await rt.query<SalesOrder>(
      'crm.sales_order.get',
      { orderId: accepted.orderId! },
      { actor, orgId },
    );
    expect(orderView.giftCardId).toBe(card.card.id);
    expect(orderView.giftCardAppliedAmount).toBe('500000');

    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: accepted.orderId!, version: orderView.version, reason: 'Khach huy don truoc giao' },
      { actor, orgId },
    );
    const afterCancel = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(afterCancel.card.balanceAmount).toBe('500000');

    // 3b. Confirming manual payment on a gift-card-covered order records exact net amountDue (including 0 when 100% covered).
    const { quote: q4 } = await createDraftQuote(orgId, owner, partyId, '500000');
    const q4Sent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: q4.id, version: q4.version, via: 'link' }, { actor, orgId });
    const acc4 = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: q4.id, version: q4Sent.quote.version }, { actor, orgId });
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, salesOrderId: acc4.orderId! },
      { actor, orgId },
    );
    const o4BeforePay = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: acc4.orderId! }, { actor, orgId });
    const o4Paid = await rt.execute<SalesOrder>(
      'crm.sales_order.confirm_payment',
      { orderId: acc4.orderId!, version: o4BeforePay.version, mode: 'manual' },
      { actor, orgId },
    );
    expect(o4Paid.paymentStatus).toBe('paid');
    expect(o4Paid.paymentPaidAmount).toBe('0');

    // 4. Retention store credit issued from cancelled order enforces cancelled status, party match, and net cap (total - giftCardAppliedAmount).
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        {
          kind: 'store_credit',
          amount: '100000',
          currency: 'VND',
          sourceOrderId: acc4.orderId!,
          note: 'Should fail on non-cancelled order',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SALES_ORDER_NOT_CANCELLED', status: 409 });

    await expect(
      rt.execute(
        'crm.gift_card.issue',
        {
          kind: 'store_credit',
          amount: '1500000',
          currency: 'VND',
          sourceOrderId: accepted.orderId!,
          note: 'Exceeds net 1,000,000 cap after 500,000 gift card restore',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'STORE_CREDIT_EXCEEDS_ORDER_TOTAL', status: 422 });

    const retention = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'store_credit',
        amount: '1000000',
        currency: 'VND',
        sourceOrderId: accepted.orderId!,
        note: 'Hoan giu gia tri don huy thanh vi tra truoc',
      },
      { actor, orgId },
    );
    expect(retention.card.kind).toBe('store_credit');
    expect(retention.card.partyId).toBe(partyId);
    expect(retention.card.sourceOrderId).toBe(accepted.orderId);

    // Subsequent store credit on the same cancelled order cannot exceed the remaining net cap (0 left).
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        {
          kind: 'store_credit',
          amount: '1',
          currency: 'VND',
          sourceOrderId: accepted.orderId!,
          note: 'Cumulative cap overflow',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'STORE_CREDIT_EXCEEDS_ORDER_TOTAL', status: 422 });

    // Customer Hub shows the active store credit card (the first card is now depleted) with zero internal IDs exposed.
    const portalLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId },
      { actor, orgId },
    );
    const hub = await customerPortalView(rt, { token: portalLink.token });
    expect(hub).not.toBeNull();
    expect(hub?.giftCards.some((g) => g.code === retention.card.code && g.balanceAmount === '1000000')).toBe(true);
  });

  it('restores quote-redeemed cards on staff & public accept order cancel, handles optional-line total drops, blocks paid/collected orders, and caps untargeted restores', async () => {
    const { orgId, owner, partyId, otherPartyId } = await makeOrg('quote-cancel-guards');
    const actor = asUser(owner);

    const card = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '500000', currency: 'VND', partyId },
      { actor, orgId },
    );

    // 1. Quote redeem -> staff accept -> order cancel restores full balance via (quote_id OR sales_order_id).
    const { quote: qStaff } = await createDraftQuote(orgId, owner, partyId, '1000000');
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, quoteId: qStaff.id, amount: '400000' },
      { actor, orgId },
    );
    // Untargeted manual restore cannot re-credit balance tied to an active quote/order.
    await expect(
      rt.execute(
        'crm.gift_card.restore',
        { giftCardId: card.card.id, amount: '400000', note: 'Untargeted bypass attempt' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_RESTORE_EXCEEDS_INITIAL', status: 422 });

    const qStaffSent = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: qStaff.id, version: qStaff.version + 1, via: 'link' },
      { actor, orgId },
    );
    const staffAcc = await rt.execute<QuoteDecided>(
      'crm.quote.accept',
      { quoteId: qStaff.id, version: qStaffSent.quote.version },
      { actor, orgId },
    );
    expect(staffAcc.orderId).toBeTruthy();
    const staffOrder = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: staffAcc.orderId! }, { actor, orgId });
    expect(staffOrder.giftCardId).toBe(card.card.id);
    expect(staffOrder.giftCardAppliedAmount).toBe('400000');

    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: staffAcc.orderId!, version: staffOrder.version, reason: 'Khach huy don tu bao gia' },
      { actor, orgId },
    );
    const afterStaffCancel = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(afterStaffCancel.card.balanceAmount).toBe('500000');

    // Mismatched partyId on cancelled sourceOrderId is rejected.
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        { kind: 'store_credit', amount: '100000', currency: 'VND', partyId: otherPartyId, sourceOrderId: staffAcc.orderId! },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'STORE_CREDIT_PARTY_MISMATCH', status: 422 });

    // 2. Public quote self-accept deselecting an optional line so total < gift_card_applied_amount clamps & restores excess,
    //    then cancelling that order restores the remaining applied balance.
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor, orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const dealOpt = await rt.execute<Deal>(
      'crm.deal.create',
      { title: 'Deal Optional Lines', stageId: openStage.id, partyId, amount: '700000', currency: 'VND', expectedClose: '2027-07-01' },
      { actor, orgId },
    );
    const qOpt = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: dealOpt.id,
        currency: 'VND',
        lines: [
          { kind: 'item', description: 'Goi co ban', unit: 'goi', quantity: '1', unitPrice: '300000', vatRate: '0%', optional: false, selected: true },
          { kind: 'item', description: 'Goi mo rong tuy chon', unit: 'goi', quantity: '1', unitPrice: '400000', vatRate: '0%', optional: true, selected: true },
        ],
      },
      { actor, orgId },
    );
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, quoteId: qOpt.id, amount: '500000' },
      { actor, orgId },
    );
    await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: qOpt.id, version: qOpt.version + 1, via: 'link' },
      { actor, orgId },
    );
    const qOptLink = await rt.execute<QuoteLinkCreated>('crm.quote.create_link', { quoteId: qOpt.id }, { actor, orgId });
    const pubAccepted = await quoteAcceptPublic(
      rt,
      { token: qOptLink.token, selectedLineNos: [1], acceptedByName: 'Khach Hang Public' },
      { idempotencyKey: randomUUID() },
    );
    expect(pubAccepted).not.toBeNull();
    expect(pubAccepted?.total).toBe('300000');

    const outboxEventId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event
         WHERE org_id = $1::uuid AND type = 'crm.quote.self_accepted'
         ORDER BY created_at DESC LIMIT 1`,
        [orgId],
      );
      return r.rows[0]!.id;
    });
    const finalized = await finalizeQuoteSelfAcceptAndWake(
      { runtime: workerRt, send: null },
      { orgId, eventId: outboxEventId },
    );
    expect(finalized.createdOrder).toBe(true);
    expect(finalized.orderId).toBeTruthy();

    const afterPubFinalize = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(afterPubFinalize.card.balanceAmount).toBe('200000');
    const pubOrder = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: finalized.orderId! }, { actor, orgId });
    expect(pubOrder.total).toBe('300000');
    expect(pubOrder.giftCardAppliedAmount).toBe('300000');

    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: finalized.orderId!, version: pubOrder.version, reason: 'Huy don sau self-accept' },
      { actor, orgId },
    );
    const afterPubCancel = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(afterPubCancel.card.balanceAmount).toBe('500000');

    // 3. Untargeted standalone redeem can be restored untargeted up to its untargeted net only.
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, amount: '100000', note: 'Khau tru tai quay' },
      { actor, orgId },
    );
    await rt.execute<GiftCardRestoreResult>(
      'crm.gift_card.restore',
      { giftCardId: card.card.id, amount: '100000', note: 'Hoan khau tru tai quay' },
      { actor, orgId },
    );
    await expect(
      rt.execute(
        'crm.gift_card.restore',
        { giftCardId: card.card.id, amount: '1', note: 'Vuot muc hoan thu cong' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_RESTORE_EXCEEDS_INITIAL', status: 422 });

    // 4. giftCardRedeem rejects an order whose linked quote is already paid or that has an existing collection.
    const { quote: qPaid } = await createDraftQuote(orgId, owner, partyId, '800000');
    const qPaidSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qPaid.id, version: qPaid.version, via: 'link' }, { actor, orgId });
    const accPaid = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qPaid.id, version: qPaidSent.quote.version }, { actor, orgId });
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.quote SET payment_status = 'paid' WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, qPaid.id],
      );
    });
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: card.card.id, salesOrderId: accPaid.orderId!, amount: '100000' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SALES_ORDER_ALREADY_PAID', status: 409 });

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.quote SET payment_status = 'unpaid' WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, qPaid.id],
      );
      const ordRow = await c.query<{ issuer_entity_id: string }>(
        `SELECT issuer_entity_id FROM ludy_crm.sales_order WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, accPaid.orderId!],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, qr_data)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'tingee', 'sales_order', $4, '800000', '200000', 'VND', 'partial', 'QRDATA')`,
        [orgId, randomUUID(), ordRow.rows[0]!.issuer_entity_id, accPaid.orderId!],
      );
    });
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: card.card.id, salesOrderId: accPaid.orderId!, amount: '100000' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_ORDER_PAYMENT_LOCKED', status: 409 });

    // 5. Redeeming a gift card on a quote-derived sales order reflects in salesOrderPaymentInfo,
    //    public quoteView (net VietQR/amount due), and crm.quote.confirm_payment (including 0-VND full coverage).
    const { quote: qNet } = await createDraftQuote(orgId, owner, partyId, '500000');
    const qNetSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qNet.id, version: qNet.version, via: 'link' }, { actor, orgId });
    const qNetLink = await rt.execute<QuoteLinkCreated>('crm.quote.create_link', { quoteId: qNet.id }, { actor, orgId });
    const accNet = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qNet.id, version: qNetSent.quote.version }, { actor, orgId });
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, salesOrderId: accNet.orderId!, amount: '500000' },
      { actor, orgId },
    );

    const payInfoNet = await rt.query<OrderPaymentInfo>('crm.sales_order.payment_info', { orderId: accNet.orderId! }, { actor, orgId });
    expect(payInfoNet.giftCardCode).toBe(card.card.code);
    expect(payInfoNet.giftCardAppliedAmount).toBe('500000');
    expect(payInfoNet.amountDue).toBe('0');

    const qNetView = await quoteView(rt, { token: qNetLink.token });
    expect(qNetView).not.toBeNull();
    const expectedMaskedNetCode = `••••-${card.card.code.slice(-4)}`;
    expect(qNetView?.giftCardCode).toBe(expectedMaskedNetCode);
    expect(qNetView?.giftCardCode).not.toBe(card.card.code);
    expect(qNetView?.giftCardAppliedAmount).toBe('500000');

    const qNetAfter = await rt.query<Quote>('crm.quote.get', { quoteId: qNet.id }, { actor, orgId });
    const qNetConfirmed = await rt.execute<Quote>(
      'crm.quote.confirm_payment',
      { quoteId: qNet.id, version: qNetAfter.version, mode: 'manual' },
      { actor, orgId },
    );
    expect(qNetConfirmed.paymentStatus).toBe('paid');
    expect(qNetConfirmed.paymentPaidAmount).toBe('0');

    // 6. Restoring a gift card stranded on an expired unpaid sent quote succeeds, restores balance,
    //    and clears the quote's applied gift card fields atomically.
    const expQuoteCard = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '300000', currency: 'VND', partyId },
      { actor, orgId },
    );
    const { quote: qExp } = await createDraftQuote(orgId, owner, partyId, '600000');
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: expQuoteCard.card.id, quoteId: qExp.id, amount: '300000' },
      { actor, orgId },
    );
    await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qExp.id, version: qExp.version + 1, via: 'link' }, { actor, orgId });

    // Non-expired sent quote still blocks manual restore.
    await expect(
      rt.execute(
        'crm.gift_card.restore',
        { giftCardId: expQuoteCard.card.id, quoteId: qExp.id, amount: '300000', note: 'Before expiry' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_STILL_APPLIED', status: 409 });

    // Once valid_until has elapsed on an unpaid sent quote, manual restore releases the card and clears the quote.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.quote
         SET valid_until = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 2
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, qExp.id],
      );
    });
    const expRestored = await rt.execute<GiftCardRestoreResult>(
      'crm.gift_card.restore',
      { giftCardId: expQuoteCard.card.id, quoteId: qExp.id, amount: '300000', note: 'Release from expired quote' },
      { actor, orgId },
    );
    expect(expRestored.card.balanceAmount).toBe('300000');
    expect(expRestored.card.status).toBe('active');

    const qExpAfter = await rt.query<Quote>('crm.quote.get', { quoteId: qExp.id }, { actor, orgId });
    expect(qExpAfter.giftCardId).toBeNull();
    expect(qExpAfter.giftCardCode).toBeNull();
    expect(qExpAfter.giftCardAppliedAmount).toBe('0');

    // 7. Accepted quote whose order later gets a gift card syncs bank credit at net amount due.
    const { quote: qBank } = await createDraftQuote(orgId, owner, partyId, '1000000');
    const qBankSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qBank.id, version: qBank.version, via: 'link' }, { actor, orgId });
    const accBank = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qBank.id, version: qBankSent.quote.version }, { actor, orgId });
    const bankCard = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '400000', currency: 'VND', partyId },
      { actor, orgId },
    );
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: bankCard.card.id, salesOrderId: accBank.orderId!, amount: '400000' },
      { actor, orgId },
    );
    const legalEntityId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid ORDER BY is_default DESC, created_at ASC LIMIT 1',
        [orgId],
      );
      return r.rows[0]!.id;
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1::uuid, $2::uuid, '1121', '0071009991262', 'VCB')
         ON CONFLICT DO NOTHING`,
        [orgId, legalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, ambiguous)
         VALUES ($1::uuid, $2::uuid, '1121', $3::uuid, 1, $4, $5, '600000', false)`,
        [orgId, legalEntityId, randomUUID(), vietnamToday(), `Chuyen khoan ${qBankSent.quote.paymentCode}`],
      );
    });
    const bankSync = await rt.execute<QuoteSyncPaymentMatchesResult>(
      'crm.quote.sync_payment_matches',
      { quoteId: qBank.id },
      { actor, orgId },
    );
    expect(bankSync).toEqual({ checked: 1, proposed: 1, proposedQuoteIds: [qBank.id] });
    const qBankProposed = await rt.query<Quote>('crm.quote.get', { quoteId: qBank.id }, { actor, orgId });
    expect(qBankProposed.paymentStatus).toBe('proposed');
    expect(qBankProposed.paymentProposedAmount).toBe('600000');

    // 8. Issuing VND store credit from a cancelled non-VND (USD) order is rejected with GIFT_CARD_CURRENCY_MISMATCH.
    const { quote: qUsd } = await createDraftQuote(orgId, owner, partyId, '500000');
    const qUsdSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qUsd.id, version: qUsd.version, via: 'link' }, { actor, orgId });
    const accUsd = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qUsd.id, version: qUsdSent.quote.version }, { actor, orgId });
    const usdOrder = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: accUsd.orderId! }, { actor, orgId });
    await rt.execute('crm.sales_order.cancel', { orderId: accUsd.orderId!, version: usdOrder.version, reason: 'Huy don USD' }, { actor, orgId });
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.sales_order SET currency = 'USD' WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, accUsd.orderId!],
      );
    });
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        { kind: 'store_credit', amount: '100000', currency: 'VND', sourceOrderId: accUsd.orderId! },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_CURRENCY_MISMATCH', status: 422 });

    // 9. Concurrent giftCardRedeem(salesOrderId) vs quoteConfirmPayment(quoteId) serialize cleanly with exact money conservation.
    const { quote: qRace } = await createDraftQuote(orgId, owner, partyId, '800000');
    const qRaceSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qRace.id, version: qRace.version, via: 'link' }, { actor, orgId });
    const accRace = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qRace.id, version: qRaceSent.quote.version }, { actor, orgId });
    const raceCard = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '300000', currency: 'VND', partyId },
      { actor, orgId },
    );
    const qRaceAfter = await rt.query<Quote>('crm.quote.get', { quoteId: qRace.id }, { actor, orgId });
    const [redeemOutcome, confirmOutcome] = await Promise.allSettled([
      rt.execute<GiftCardRedeemResult>(
        'crm.gift_card.redeem',
        { giftCardId: raceCard.card.id, salesOrderId: accRace.orderId!, amount: '300000' },
        { actor, orgId },
      ),
      rt.execute<Quote>(
        'crm.quote.confirm_payment',
        { quoteId: qRace.id, version: qRaceAfter.version, mode: 'manual' },
        { actor, orgId },
      ),
    ]);
    expect(confirmOutcome.status).toBe('fulfilled');
    const raceQuoteFinal = await rt.query<Quote>('crm.quote.get', { quoteId: qRace.id }, { actor, orgId });
    const raceCardFinal = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: raceCard.card.id }, { actor, orgId });
    if (redeemOutcome.status === 'fulfilled') {
      // Redeem won the lock first: confirmPayment saw the redeemed amount and recorded exact net 500,000.
      expect(raceQuoteFinal.paymentPaidAmount).toBe('500000');
      expect(raceCardFinal.card.balanceAmount).toBe('0');
    } else {
      // confirmPayment won the lock first: redeem saw payment_status='paid' and rejected without debiting the card.
      expect(redeemOutcome.reason).toMatchObject({ code: 'SALES_ORDER_ALREADY_PAID', status: 409 });
      expect(raceQuoteFinal.paymentPaidAmount).toBe('800000');
      expect(raceCardFinal.card.balanceAmount).toBe('300000');
    }

    // 10. crm.wake.facts excludes 100%-gift-card-covered quotes/orders, reports net amount due on partial coverage,
    //     and crm.sales_order.payment_reminder_source rejects 100%-covered orders with ORDER_NOTHING_DUE.
    const wakeFullCard = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '1000000', currency: 'VND', partyId, note: 'Sensitive personal memo' },
      { actor, orgId },
    );
    // Issue ledger row does not duplicate free-text gift_card.note so PDPL erasure clears it cleanly.
    const wakeFullLedger = await rt.query<GiftCardLedgerListResult>(
      'crm.gift_card.ledger_list',
      { giftCardId: wakeFullCard.card.id },
      { actor, orgId },
    );
    expect(wakeFullLedger.entries.find((e) => e.entryKind === 'issue')?.note).toBeNull();

    const wakePartCard = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '400000', currency: 'VND', partyId },
      { actor, orgId },
    );
    const { quote: qFullCov } = await createDraftQuote(orgId, owner, partyId, '1000000');
    const qFullSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qFullCov.id, version: qFullCov.version, via: 'link' }, { actor, orgId });
    const accFull = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qFullCov.id, version: qFullSent.quote.version }, { actor, orgId });
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: wakeFullCard.card.id, salesOrderId: accFull.orderId!, amount: '1000000' },
      { actor, orgId },
    );

    const { quote: qPartCov } = await createDraftQuote(orgId, owner, partyId, '1000000');
    const qPartSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qPartCov.id, version: qPartCov.version, via: 'link' }, { actor, orgId });
    const accPart = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qPartCov.id, version: qPartSent.quote.version }, { actor, orgId });
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: wakePartCard.card.id, salesOrderId: accPart.orderId!, amount: '400000' },
      { actor, orgId },
    );

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.quote
         SET valid_until = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 2
         WHERE org_id = $1::uuid AND id IN ($2::uuid, $3::uuid)`,
        [orgId, qFullCov.id, qPartCov.id],
      );
      await c.query(
        `UPDATE ludy_crm.sales_order
         SET confirmed_at = now() - interval '72 hours'
         WHERE org_id = $1::uuid AND id IN ($2::uuid, $3::uuid)`,
        [orgId, accFull.orderId!, accPart.orderId!],
      );
    });

    const wakeFacts = await rt.query<EngageWakeCrm>('crm.wake.facts', {}, { actor, orgId });
    expect(wakeFacts.quotesOverdue?.some((q) => q.quoteId === qFullCov.id)).toBe(false);
    expect(wakeFacts.ordersUnpaid?.some((o) => o.orderId === accFull.orderId)).toBe(false);
    expect(wakeFacts.quotesOverdue?.find((q) => q.quoteId === qPartCov.id)?.amount).toBe('600000');
    expect(wakeFacts.ordersUnpaid?.find((o) => o.orderId === accPart.orderId)?.amount).toBe('600000');

    await expect(
      rt.query('crm.sales_order.payment_reminder_source', { orderId: accFull.orderId! }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_NOTHING_DUE', status: 409 });

    // 11. Partial spend before voiding a retention store credit still counts against the cancelled order cap,
    //     and void ledger row stores note: null (reason stays on gift_card.void_reason for PDPL erasure).
    const { quote: qCap } = await createDraftQuote(orgId, owner, partyId, '1000000');
    const qCapSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qCap.id, version: qCap.version, via: 'link' }, { actor, orgId });
    const accCap = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qCap.id, version: qCapSent.quote.version }, { actor, orgId });
    const capOrder = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: accCap.orderId! }, { actor, orgId });
    await rt.execute('crm.sales_order.cancel', { orderId: accCap.orderId!, version: capOrder.version, reason: 'Huy de thu cap' }, { actor, orgId });

    const capCard1 = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'store_credit', amount: '1000000', currency: 'VND', sourceOrderId: accCap.orderId! },
      { actor, orgId },
    );
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: capCard1.card.id, amount: '900000', note: 'Chi tieu 900k' },
      { actor, orgId },
    );
    const voidedCap1 = await rt.execute<GiftCardVoidResult>(
      'crm.gift_card.void',
      { giftCardId: capCard1.card.id, reason: 'Khach doi y huy phan du' },
      { actor, orgId },
    );
    expect(voidedCap1.entry?.note).toBeNull();

    // Only 100,000 remains available under the cancelled order's 1,000,000 cap (900,000 already spent).
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        { kind: 'store_credit', amount: '100001', currency: 'VND', sourceOrderId: accCap.orderId! },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'STORE_CREDIT_EXCEEDS_ORDER_TOTAL', status: 422 });

    const capCard2 = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'store_credit', amount: '100000', currency: 'VND', sourceOrderId: accCap.orderId! },
      { actor, orgId },
    );
    expect(capCard2.card.initialAmount).toBe('100000');

    // 12. Expiry reminder rejects stale expectedBalanceAmount with GIFT_CARD_STATE_CHANGED (409).
    await expect(
      rt.execute(
        'crm.gift_card.send_expiry_reminder',
        {
          giftCardId: capCard2.card.id,
          expectedBalanceAmount: '500000',
          subject: 'Outdated reminder',
          body: 'Outdated body',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_STATE_CHANGED', status: 409 });
  });

  it('redeems gift cards atomically in landing-page checkout and supports Dy expiry reminder + Uy promo copy (AI-off & AI-on)', async () => {
    const { orgId, owner, partyId } = await makeOrg('landing-ai');
    const actor = asUser(owner);

    const card = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'gift_card',
        code: 'LUDYLP500K',
        amount: '500000',
        currency: 'VND',
        partyId,
        expiresInDays: 7,
      },
      { actor, orgId },
    );
    const lpCardCode = card.card.code;
    expect(lpCardCode).toMatch(/^LUDYLP500K-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // Seed a published landing page with a mini-catalog item directly via admin for checkout SQL definer testing.
    const slug = `gc-shop-${randomUUID().slice(0, 8)}`;
    const itemId = randomUUID();
    const { id: pageId, updatedAt: pageUpdatedAt } = await admin(async (c) => {
      const lp = await c.query<{ id: string; updated_at: string }>(
        `INSERT INTO ludy_social.landing_page (org_id, slug, status, title, headline, catalog_enabled, created_by, updated_by, published_at)
         VALUES ($1::uuid, $2, 'published', 'Cua hang qua tang', 'Uu dai', true, $3::uuid, $3::uuid, now())
         RETURNING id, pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at`,
        [orgId, slug, owner],
      );
      await c.query(
        `INSERT INTO ludy_social.landing_page_catalog_item (org_id, id, page_id, sort_order, source_kind, display_title, unit_price, currency, vat_rate, active, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'custom', 'Combo Qua Tet', 1200000.0000, 'VND', '0%', true, $4::uuid)`,
        [orgId, itemId, lp.rows[0]!.id, owner],
      );
      return { id: lp.rows[0]!.id, updatedAt: lp.rows[0]!.updated_at };
    });

    // Bare short prefix without the high-entropy suffix is rejected with uniform P0003 gift_card_invalid.
    await expect(
      admin((c) =>
        c.query(`SELECT ludy_social.landing_page_promo_preview($1, $2::jsonb)`, [
          slug,
          JSON.stringify({ items: [{ itemId, quantity: 1 }], giftCardCode: 'LUDYLP500K' }),
        ]),
      ),
    ).rejects.toMatchObject({ code: 'P0003', message: expect.stringMatching(/gift_card_invalid/i) });

    // Promo preview validates giftCardCode and returns exact giftCardAppliedAmount + amountDue.
    const preview = await rt.orgless(async (db) => {
      const { rows } = await sql<{ out: Record<string, unknown> }>`
        SELECT ludy_social.landing_page_promo_preview(
          ${slug},
          ${JSON.stringify({ items: [{ itemId, quantity: 1 }], giftCardCode: lpCardCode.toLowerCase() })}::jsonb
        ) AS out
      `.execute(db);
      return rows[0]?.out ?? null;
    });
    expect(preview).toMatchObject({
      valid: true,
      subtotal: '1200000',
      giftCardCode: lpCardCode,
      giftCardAppliedAmount: '500000',
      total: '1200000',
      amountDue: '700000',
    });

    // Checkout atomically redeems 500,000 VND from the gift card onto the pending order.
    const orderTokenHash1 = createHash('sha256').update(`gc-checkout-1-${randomUUID()}`).digest('hex');
    const checkout = await rt.orgless(async (db) => {
      const { rows } = await sql<{ out: Record<string, unknown> }>`
        SELECT ludy_social.landing_page_checkout(
          ${slug},
          ${JSON.stringify({
            pageId,
            pageUpdatedAt,
            buyerName: 'Nguyen Minh',
            phone: '0901234567',
            email: 'minh@giftcards.test',
            consentVersion: 'v1',
            items: [{ itemId, quantity: 1 }],
            giftCardCode: lpCardCode,
          })}::jsonb,
          ${orderTokenHash1}
        ) AS out
      `.execute(db);
      return rows[0]?.out ?? null;
    });
    expect(checkout).toMatchObject({
      giftCardAppliedAmount: '500000',
      total: '1200000',
      amountDue: '700000',
    });

    const afterCheckout = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(afterCheckout.card.balanceAmount).toBe('0');
    expect(afterCheckout.card.status).toBe('depleted');

    // Reusing the depleted gift card on checkout returns uniform P0003 gift_card_invalid.
    const orderTokenHash2 = createHash('sha256').update(`gc-checkout-2-${randomUUID()}`).digest('hex');
    await expect(
      admin((c) =>
        c.query(`SELECT ludy_social.landing_page_checkout($1, $2::jsonb, $3)`, [
          slug,
          JSON.stringify({
            pageId,
            pageUpdatedAt,
            buyerName: 'Nguyen Minh',
            phone: '0901234567',
            email: 'minh@giftcards.test',
            consentVersion: 'v1',
            items: [{ itemId, quantity: 1 }],
            giftCardCode: lpCardCode,
          }),
          orderTokenHash2,
        ]),
      ),
    ).rejects.toMatchObject({ code: 'P0003', message: expect.stringMatching(/gift_card_invalid/i) });

    // Issue another expiring card for Dy expiry reminder + Uy promo copy tests.
    const expCard = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '1000000', currency: 'VND', partyId, expiresInDays: 5 },
      { actor, orgId },
    );

    // AI-off deterministic fallback for Dy expiry reminder & Uy promo copy.
    const offAi = giftCardAi(null, new DraftBudget());
    const draftOff = await draftGiftCardExpiryReminder(rt, offAi, orgId, actor, { giftCardId: expCard.card.id });
    expect(draftOff.ai).toBe('off');
    expect(draftOff.tainted).toBe(false);
    expect(draftOff.body).toContain(expCard.card.code);
    expect(draftOff.body).toContain('1.000.000');

    const promoOff = await draftGiftCardPromoCopy(rt, offAi, orgId, actor, { occasion: 'tet' });
    expect(promoOff.ai).toBe('off');
    expect(promoOff.tainted).toBe(false);
    expect(promoOff.socialPost).toContain('500.000');

    // AI-on with stubbed InboxReader marks output tainted: true and passes ONLY closed enums.
    let capturedExpiryReq: unknown = null;
    let capturedPromoReq: unknown = null;
    const onAi = giftCardAi(
      {
        giftCardExpiryWords: async (req) => {
          capturedExpiryReq = req;
          return {
            kind: 'words' as const,
            words: {
              lead: 'Chao anh/chi, ben em gui loi nhac nhe ve the qua tang sap het han.',
              closing: 'Rat han hanh duoc don tiep anh/chi som nhat.',
            },
          };
        },
        giftCardPromoWords: async (req) => {
          capturedPromoReq = req;
          return {
            kind: 'words' as const,
            words: {
              headline: 'Qua Tet tinh te cung The qua tang dien tu',
              bodyLead: 'Trao gui loi chuc nam moi thiet thuc va de dang su dung cho nguoi than.',
              cta: 'Nhan tin dat the ngay hom nay',
            },
          };
        },
      },
      new DraftBudget(),
    );
    const draftOn = await draftGiftCardExpiryReminder(rt, onAi, orgId, actor, { giftCardId: expCard.card.id });
    expect(draftOn.ai).toBe('used');
    expect(draftOn.tainted).toBe(true);
    expect(draftOn.body).toContain(expCard.card.code);
    expect(capturedExpiryReq).toEqual({ locale: 'vi', kind: 'gift_card', hasExpiryDate: true });

    const promoOn = await draftGiftCardPromoCopy(rt, onAi, orgId, actor, { occasion: 'tet' });
    expect(promoOn.ai).toBe('used');
    expect(promoOn.tainted).toBe(true);
    expect(capturedPromoReq).toEqual({ locale: 'vi', occasion: 'tet', hasPresetAmounts: true });

    // Human R2 send queues outbound transactional mail and records expiry_reminded_at.
    const sent = await rt.execute<GiftCardSendExpiryReminderResult>(
      'crm.gift_card.send_expiry_reminder',
      { giftCardId: expCard.card.id, subject: draftOn.subject, body: draftOn.body },
      { actor, orgId },
    );
    expect(sent.giftCardId).toBe(expCard.card.id);
    expect(sent.mailId).toBeTruthy();

    // Cooldown prevents duplicate reminder within 7 days.
    await expect(
      rt.execute(
        'crm.gift_card.send_expiry_reminder',
        { giftCardId: expCard.card.id, subject: draftOn.subject, body: draftOn.body },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_REMINDER_COOLDOWN', status: 409 });
  });

  it('rejects fractional VND amounts and blocks voiding a card with active quote or unpaid order references', async () => {
    const { orgId, owner, partyId } = await makeOrg('precision-void');
    const actor = asUser(owner);

    // Fractional VND is rejected on issue (VND minor_units = 0).
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        { kind: 'gift_card', amount: '50000.5', currency: 'VND', partyId },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_AMOUNT_INVALID', status: 422 });

    const issued = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '500000', currency: 'VND', partyId },
      { actor, orgId },
    );

    // Fractional VND is rejected on redeem and restore.
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: issued.card.id, amount: '10000.5' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_AMOUNT_INVALID', status: 422 });

    await rt.execute(
      'crm.gift_card.redeem',
      { giftCardId: issued.card.id, amount: '50000' },
      { actor, orgId },
    );

    await expect(
      rt.execute(
        'crm.gift_card.restore',
        { giftCardId: issued.card.id, amount: '10000.5' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_AMOUNT_INVALID', status: 422 });

    // Apply card to a draft quote: voiding must be rejected with 409 GIFT_CARD_ACTIVE_REFERENCE.
    const { quote: q } = await createDraftQuote(orgId, owner, partyId, '400000');
    await rt.execute(
      'crm.gift_card.redeem',
      { giftCardId: issued.card.id, quoteId: q.id, amount: '100000' },
      { actor, orgId },
    );
    await expect(
      rt.execute(
        'crm.gift_card.void',
        { giftCardId: issued.card.id, reason: 'Try void with active quote' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_ACTIVE_REFERENCE', status: 409 });

    // Apply card to an unpaid confirmed sales order: voiding must also be rejected with 409 GIFT_CARD_ACTIVE_REFERENCE.
    const issued2 = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '300000', currency: 'VND', partyId },
      { actor, orgId },
    );
    const { quote: q2 } = await createDraftQuote(orgId, owner, partyId, '500000');
    const q2Sent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: q2.id, version: q2.version, via: 'link' }, { actor, orgId });
    const q2Acc = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: q2.id, version: q2Sent.quote.version }, { actor, orgId });
    await rt.execute(
      'crm.gift_card.redeem',
      { giftCardId: issued2.card.id, salesOrderId: q2Acc.orderId!, amount: '100000' },
      { actor, orgId },
    );
    await expect(
      rt.execute(
        'crm.gift_card.void',
        { giftCardId: issued2.card.id, reason: 'Try void with unpaid order' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_ACTIVE_REFERENCE', status: 409 });

    // Public sales_order_link_view masks giftCardCode as ••••-XXXX so public order link bearers never get a reusable code.
    const orderLink = await rt.execute<{ token: string }>(
      'crm.sales_order.link_create',
      { orderId: q2Acc.orderId! },
      { actor, orgId },
    );
    const publicOrderDoc = await rt.orgless(async (db) => {
      const { rows } = await sql<{ out: { giftCardCode: string | null; giftCardAppliedAmount: string } | null }>`
        SELECT ludy_crm.sales_order_link_view(${orderLink.token}) AS out
      `.execute(db);
      return rows[0]?.out ?? null;
    });
    expect(publicOrderDoc?.giftCardCode).toBe(`••••-${issued2.card.code.slice(-4)}`);
    expect(publicOrderDoc?.giftCardCode).not.toBe(issued2.card.code);
    expect(publicOrderDoc?.giftCardAppliedAmount).toBe('100000');

    // Milestone schedule and gift card redemption are mutually exclusive on both quotes and sales orders.
    const qAfterGc = await rt.query<Quote>('crm.quote.get', { quoteId: q.id }, { actor, orgId });
    await expect(
      rt.execute(
        'crm.quote.set_milestones',
        {
          quoteId: q.id,
          version: qAfterGc.version,
          milestones: [
            { label: 'Dot 1', percent: '50', amount: '200000', dueKind: 'days_after_order', dueDays: 0 },
            { label: 'Dot 2', percent: '50', amount: '200000', dueKind: 'days_after_order', dueDays: 14 },
          ],
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'MILESTONE_GIFT_CARD_CONFLICT', status: 409 });

    const oAfterGc = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: q2Acc.orderId! }, { actor, orgId });
    await expect(
      rt.execute(
        'crm.sales_order.set_milestones',
        {
          orderId: q2Acc.orderId!,
          version: oAfterGc.version,
          milestones: [
            { label: 'Dot 1', percent: '50', amount: '250000' },
            { label: 'Dot 2', percent: '50', amount: '250000' },
          ],
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'MILESTONE_GIFT_CARD_CONFLICT', status: 409 });

    const { quote: qMs } = await createDraftQuote(orgId, owner, partyId, '600000');
    await rt.execute(
      'crm.quote.set_milestones',
      {
        quoteId: qMs.id,
        version: qMs.version,
        milestones: [
          { label: 'Coc 50%', percent: '50', amount: '300000', dueKind: 'days_after_order', dueDays: 0 },
          { label: 'Thanh toan 50%', percent: '50', amount: '300000', dueKind: 'days_after_order', dueDays: 7 },
        ],
      },
      { actor, orgId },
    );
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: issued2.card.id, quoteId: qMs.id, amount: '50000' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_MILESTONE_CONFLICT', status: 409 });

    const qMsSent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: qMs.id, version: qMs.version + 1, via: 'link' }, { actor, orgId });
    const qMsAcc = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: qMs.id, version: qMsSent.quote.version }, { actor, orgId });
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: issued2.card.id, salesOrderId: qMsAcc.orderId!, amount: '50000' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_MILESTONE_CONFLICT', status: 409 });

    // Restore rejects specifying both quoteId and salesOrderId simultaneously.
    await expect(
      rt.execute(
        'crm.gift_card.restore',
        { giftCardId: issued2.card.id, quoteId: q2.id, salesOrderId: q2Acc.orderId!, amount: '50000' },
        { actor, orgId },
      ),
    ).rejects.toThrow();
  });

  it('blocks cancelling a gift-card-backed sales order with paid/proposed linked quote or collections, and pins expectedRecipientEmail on expiry reminders (#12629 P1 guards)', async () => {
    const { orgId, owner, partyId } = await makeOrg('p1-guards');
    const actor = asUser(owner);

    // Issue a gift card and apply it to an order derived from a quote.
    const card = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '500000', currency: 'VND', partyId, expiresInDays: 10 },
      { actor, orgId },
    );

    const { quote: q1 } = await createDraftQuote(orgId, owner, partyId, '800000');
    const q1Sent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: q1.id, version: q1.version, via: 'link' }, { actor, orgId });
    const q1Acc = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: q1.id, version: q1Sent.quote.version }, { actor, orgId });
    const order1Id = q1Acc.orderId!;

    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: card.card.id, salesOrderId: order1Id, amount: '200000' },
      { actor, orgId },
    );
    const order1 = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: order1Id }, { actor, orgId });

    // 1a. Linked quote payment_status = 'paid' blocks salesOrderCancel and preserves gift card balance.
    await admin((c) =>
      c.query(`UPDATE ludy_crm.quote SET payment_status = 'paid' WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, q1.id]),
    );
    await expect(
      rt.execute(
        'crm.sales_order.cancel',
        { orderId: order1Id, version: order1.version, reason: 'Try cancel after quote paid' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_ALREADY_PAID', status: 409 });

    // 1b. Linked quote payment_status = 'proposed' blocks salesOrderCancel and preserves gift card balance.
    await admin((c) =>
      c.query(`UPDATE ludy_crm.quote SET payment_status = 'proposed' WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, q1.id]),
    );
    await expect(
      rt.execute(
        'crm.sales_order.cancel',
        { orderId: order1Id, version: order1.version, reason: 'Try cancel while quote proposed' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_PAYMENT_PROPOSAL_PENDING', status: 409 });

    // Reset quote to unpaid, then seed a partial payment collection intent on the sales order.
    await admin((c) =>
      c.query(`UPDATE ludy_crm.quote SET payment_status = 'unpaid' WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, q1.id]),
    );
    const defaultLeId = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default = true LIMIT 1`,
        [orgId],
      );
      return res.rows[0]!.id;
    });
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'tingee', 'sales_order', $4, 600000, 100000, 'VND', 'partial')`,
        [orgId, randomUUID(), defaultLeId, order1Id],
      ),
    );

    // 1c. Existing payment collection blocks salesOrderCancel with 409 and never restores gift card balance.
    await expect(
      rt.execute(
        'crm.sales_order.cancel',
        { orderId: order1Id, version: order1.version, reason: 'Try cancel after partial collection' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_ALREADY_PAID', status: 409 });

    const cardAfterBlockedCancels = await rt.query<GiftCardDetail>('crm.gift_card.get', { giftCardId: card.card.id }, { actor, orgId });
    expect(cardAfterBlockedCancels.card.balanceAmount).toBe('300000');

    // 2a. Direct expiry reminder rejects mismatched expectedRecipientEmail with 409 GIFT_CARD_RECIPIENT_CHANGED.
    await expect(
      rt.execute(
        'crm.gift_card.send_expiry_reminder',
        { giftCardId: card.card.id, expectedRecipientEmail: 'other@example.com' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_RECIPIENT_CHANGED', status: 409 });

    // 2b. MCP proposal pins normalized expectedRecipientEmail; editing party.email before approval fails closed with 409.
    const originalEmail = await admin(async (c) => {
      const res = await c.query<{ email: string }>(
        `SELECT email FROM ludy_kernel.party WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, partyId],
      );
      return res.rows[0]!.email.trim().toLowerCase();
    });

    const grantId = randomUUID();
    const oauthGrantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'c-gc-p1', 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4::uuid, now(), now() + interval '30 days', $3::uuid, 'company', NULL)`,
        [orgId, grantId, owner, oauthGrantId],
      ),
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'c-gc-p1', clientName: 'Dy', kind: 'company', scopes: ['ludy.read', 'ludy.engage.write'] },
    };

    const proposed = await rt.execute<{ proposalId: string; status: string }>(
      'crm.gift_card.send_expiry_reminder_approved',
      { payload: { giftCardId: card.card.id } },
      { actor: mcpActor, orgId },
    );
    expect(proposed.status).toBe('pending');

    const storedProposal = await admin((c) =>
      c.query<{ payload: { expectedRecipientEmail?: string } }>(
        `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, proposed.proposalId],
      ),
    );
    expect(storedProposal.rows[0]?.payload.expectedRecipientEmail).toBe(originalEmail);

    // Mutate party email to a different address before human approval -> approval must fail closed with 409.
    const mfaActor: UserActor = { ...actor, aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) };
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.party SET email = 'redirected@evil.example' WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, partyId]),
    );
    await expect(
      rt.execute(
        'kernel.proposal.approve',
        { id: proposed.proposalId, revision: 1 },
        { actor: mfaActor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_RECIPIENT_CHANGED', status: 409 });

    const redirectedMails = await admin((c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND to_address = 'redirected@evil.example'`,
        [orgId],
      ),
    );
    expect(redirectedMails.rows[0]?.count).toBe('0');

    // Restore original email -> approval succeeds and queues reminder to the pinned email.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.party SET email = $3 WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, partyId, originalEmail]),
    );
    const approved = await rt.execute<GiftCardSendExpiryReminderResult>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: mfaActor, orgId },
    );
    expect(approved.giftCardId).toBe(card.card.id);
    expect(approved.mailId).toBeTruthy();
  });

  it('scrubs queued and sent gift card expiry reminder mails on PDPL erasure by email and phone probes', async () => {
    const { orgId, owner, partyId, otherPartyId } = await makeOrg('pdpl-mail');
    const actor = asUser(owner);
    const mfaActor: UserActor = { ...actor, aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) };

    const cardQueued = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'gift_card',
        amount: '400000',
        currency: 'VND',
        partyId,
        recipientLabel: 'Khach PDPL Email',
        note: 'The nhac han queued',
      },
      { actor, orgId },
    );
    const cardSent = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'store_credit',
        amount: '250000',
        currency: 'VND',
        partyId,
        note: 'The nhac han sent',
      },
      { actor, orgId },
    );
    const otherCardQueued = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'gift_card',
        amount: '300000',
        currency: 'VND',
        partyId: otherPartyId,
        recipientLabel: 'Khach PDPL Phone',
      },
      { actor, orgId },
    );
    const otherCardSent = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'gift_card',
        amount: '350000',
        currency: 'VND',
        partyId: otherPartyId,
      },
      { actor, orgId },
    );

    const mailQueued = await rt.execute<GiftCardSendExpiryReminderResult>(
      'crm.gift_card.send_expiry_reminder',
      { giftCardId: cardQueued.card.id, subject: 'Nhac han queued', body: 'Con 400k de su dung' },
      { actor, orgId },
    );
    const mailSent = await rt.execute<GiftCardSendExpiryReminderResult>(
      'crm.gift_card.send_expiry_reminder',
      { giftCardId: cardSent.card.id, subject: 'Nhac han sent', body: 'Con 250k de su dung' },
      { actor, orgId },
    );
    const otherMailQueued = await rt.execute<GiftCardSendExpiryReminderResult>(
      'crm.gift_card.send_expiry_reminder',
      { giftCardId: otherCardQueued.card.id, subject: 'Nhac han other queued', body: 'Con 300k' },
      { actor, orgId },
    );
    const otherMailSent = await rt.execute<GiftCardSendExpiryReminderResult>(
      'crm.gift_card.send_expiry_reminder',
      { giftCardId: otherCardSent.card.id, subject: 'Nhac han other sent', body: 'Con 350k' },
      { actor, orgId },
    );

    // Transition the two "sent" reminder mails via valid mail_message_guard lifecycle steps.
    await admin(async (c) => {
      for (const id of [mailSent.mailId, otherMailSent.mailId]) {
        await c.query(
          `UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, id],
        );
        await c.query(
          `UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now() WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, id],
        );
      }
    });

    // 1. Email probe erases partyId's queued (suppressed) and sent (status preserved) reminder mails,
    //    while leaving otherPartyId's mails untouched.
    const erasedByEmail = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: 'pdpl-mail-customer@giftcards.test' },
      { actor: mfaActor, orgId, idempotencyKey: randomUUID() },
    );
    const emailCounts = new Map(erasedByEmail.erased.map((e) => [e.column, e.rows]));
    expect(emailCounts.get('ludy_kernel.mail_message.payload')).toBe(2);
    expect(emailCounts.get('ludy_kernel.mail_message.subject')).toBe(2);
    expect(emailCounts.get('ludy_kernel.mail_message.to_address')).toBe(2);

    const rowsAfterEmail = await admin((c) =>
      c.query<{ id: string; payload: unknown; subject: string | null; to_address: string | null; status: string }>(
        `SELECT id, payload, subject, to_address, status
           FROM ludy_kernel.mail_message
          WHERE org_id = $1::uuid
            AND id = ANY($2::uuid[])`,
        [orgId, [mailQueued.mailId, mailSent.mailId, otherMailQueued.mailId, otherMailSent.mailId]],
      ),
    );
    const byIdAfterEmail = new Map(rowsAfterEmail.rows.map((r) => [r.id, r]));
    expect(byIdAfterEmail.get(mailQueued.mailId)).toMatchObject({
      payload: null,
      subject: null,
      to_address: null,
      status: 'suppressed',
    });
    expect(byIdAfterEmail.get(mailSent.mailId)).toMatchObject({
      payload: null,
      subject: null,
      to_address: null,
      status: 'sent',
    });
    expect(byIdAfterEmail.get(otherMailQueued.mailId)).toMatchObject({
      subject: 'Nhac han other queued',
      to_address: 'pdpl-mail-other@giftcards.test',
      status: 'queued',
    });
    expect(byIdAfterEmail.get(otherMailQueued.mailId)?.payload).not.toBeNull();
    expect(byIdAfterEmail.get(otherMailSent.mailId)?.payload).not.toBeNull();

    // 2. Mark otherCardQueued as already erased before phone-probe erasure so we verify already-erased
    //    gift cards still have their reminder mails scrubbed via the cluster-ID query.
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.gift_card
            SET recipient_label = NULL,
                note = NULL,
                void_reason = NULL,
                token_sha256 = NULL,
                erased_at = now()
          WHERE org_id = $1::uuid
            AND id = $2::uuid`,
        [orgId, otherCardQueued.card.id],
      ),
    );

    const erasedByPhone = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: '0907654321' },
      { actor: mfaActor, orgId, idempotencyKey: randomUUID() },
    );
    const phoneCounts = new Map(erasedByPhone.erased.map((e) => [e.column, e.rows]));
    expect(phoneCounts.get('ludy_kernel.mail_message.payload')).toBe(2);
    expect(phoneCounts.get('ludy_kernel.mail_message.subject')).toBe(2);
    expect(phoneCounts.get('ludy_kernel.mail_message.to_address')).toBe(2);

    const rowsAfterPhone = await admin((c) =>
      c.query<{ id: string; payload: unknown; subject: string | null; to_address: string | null; status: string }>(
        `SELECT id, payload, subject, to_address, status
           FROM ludy_kernel.mail_message
          WHERE org_id = $1::uuid
            AND id = ANY($2::uuid[])`,
        [orgId, [otherMailQueued.mailId, otherMailSent.mailId]],
      ),
    );
    const byIdAfterPhone = new Map(rowsAfterPhone.rows.map((r) => [r.id, r]));
    expect(byIdAfterPhone.get(otherMailQueued.mailId)).toMatchObject({
      payload: null,
      subject: null,
      to_address: null,
      status: 'suppressed',
    });
    expect(byIdAfterPhone.get(otherMailSent.mailId)).toMatchObject({
      payload: null,
      subject: null,
      to_address: null,
      status: 'sent',
    });

    // 3. Recipient-address fallback: if party.email changed after sending a reminder, erasing the old
    //    email still scrubs payload/subject/to_address and suppresses queued mail.
    const movedPartyId = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, 'Khach Doi Email', 'person', 'old-address@giftcards.test', NULL)
         RETURNING id`,
        [orgId],
      );
      return res.rows[0]!.id;
    });
    const movedCard = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '200000', currency: 'VND', partyId: movedPartyId },
      { actor, orgId },
    );
    const movedMail = await rt.execute<GiftCardSendExpiryReminderResult>(
      'crm.gift_card.send_expiry_reminder',
      { giftCardId: movedCard.card.id, subject: 'Nhac han dia chi cu', body: 'Con 200k' },
      { actor, orgId },
    );
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.party SET email = 'new-address@giftcards.test' WHERE org_id = $1::uuid AND id = $2::uuid`, [
        orgId,
        movedPartyId,
      ]),
    );
    const erasedOldEmail = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: 'old-address@giftcards.test' },
      { actor: mfaActor, orgId, idempotencyKey: randomUUID() },
    );
    const oldEmailCounts = new Map(erasedOldEmail.erased.map((e) => [e.column, e.rows]));
    expect(oldEmailCounts.get('ludy_kernel.mail_message.payload')).toBe(1);
    expect(oldEmailCounts.get('ludy_kernel.mail_message.subject')).toBe(1);
    expect(oldEmailCounts.get('ludy_kernel.mail_message.to_address')).toBe(1);
    const movedMailAfter = await admin((c) =>
      c.query<{ payload: unknown; subject: string | null; to_address: string | null; status: string }>(
        `SELECT payload, subject, to_address, status
           FROM ludy_kernel.mail_message
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, movedMail.mailId],
      ),
    );
    expect(movedMailAfter.rows[0]).toMatchObject({
      payload: null,
      subject: null,
      to_address: null,
      status: 'suppressed',
    });
  });
});
