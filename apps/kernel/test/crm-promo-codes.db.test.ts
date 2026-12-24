// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB tests for Wave F1 promo & voucher codes across Quotes, Sales Orders, Landing Pages,
// Finance ADR-0050 handoff, Uy/Dy kill switches & AI-off deterministic fallback, and org_purge (#12387).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { money } from '@ludy/l10n-vn';
import {
  LANDING_PAGE_CONSENT_VERSION,
  type ConversationEvent,
  type Deal,
  type LandingPageDetail,
  type LandingPageSubmissionItem,
  type OrderLinkCreated,
  type PipelineStage,
  type ProjectCreateFromCrmQuoteResult,
  type PromoCodeDetail,
  type PromoCodePreviewResult,
  type PromoCodeSummary,
  type Quote,
  type QuoteDecided,
  type QuoteLinkCreated,
  type QuoteSent,
  type SalesOrder,
  type SalesOrderCommissionFactsResult,
  type SalesOrderHandoff,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, sentQuotePdfSha256, type ChatOrderSuggestSource, type QuoteDocumentData } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { chatOrderAi, suggestChatOrderForConversation } from '../src/chat-order-ai.ts';
import { runConversationIntake } from '../src/conversations-worker.ts';
import { landingPageSubmit, landingPageView } from '../src/landing-page-http.ts';
import { orderView } from '../src/order-link.ts';
import { quoteAcceptPublic, quoteView } from '../src/quote-link.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CRM & Marketing promo and voucher codes (#12387, Wave F1)', () => {
  const dbName = `ludy_test_promo_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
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
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@promo.test`,
      name: `Owner ${tag}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    const viewer = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-viewer-${randomUUID().slice(0, 8)}@promo.test`,
      name: `Viewer ${tag}`,
    });
    const partyId = await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'viewer')`,
        [orgId, viewer],
      );
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, phone) VALUES ($1::uuid, $2, 'person', '0901234567') RETURNING id`,
        [orgId, `Khách ${tag}`],
      );
      return r.rows[0]!.id;
    });
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId, title: `Deal ${tag}`, amount: '2000000', expectedClose: '2031-12-31' },
      { actor: asUser(owner), orgId },
    );
    return { orgId, owner, viewer, partyId, dealId: deal.id };
  }

  async function createQuoteWithLine(
    orgId: string,
    owner: string,
    dealId: string,
    unitPrice = '1000000',
    quantity = '1',
    vatRate = '10%',
  ): Promise<Quote> {
    const draft = await rt.execute<Quote>(
      'crm.quote.save',
      { dealId, lines: [] },
      { actor: asUser(owner), orgId },
    );
    return rt.execute<Quote>(
      'crm.quote.save',
      {
        quoteId: draft.id,
        version: draft.version,
        validUntil: '2031-12-31',
        lines: [
          {
            kind: 'item',
            description: 'Gói dịch vụ chuẩn',
            unit: 'gói',
            quantity,
            unitPrice,
            vatRate,
          },
        ],
      },
      { actor: asUser(owner), orgId },
    );
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const setupClient = new pg.Client({ connectionString: ADMIN! });
    await setupClient.connect();
    try {
      await setupClient.query(`CREATE DATABASE "${dbName}"`);
    } finally {
      await setupClient.end();
    }
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPassword = `app_${randomUUID().replace(/-/g, '')}`;
    const workerPassword = `wrk_${randomUUID().replace(/-/g, '')}`;
    await setRolePasswords(adminUrl, { ludy_app: appPassword, ludy_worker: workerPassword });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPassword;
    const workerUrlObj = new URL(adminUrl);
    workerUrlObj.username = 'ludy_worker';
    workerUrlObj.password = workerPassword;
    workerUrl = workerUrlObj.toString();

    appPool = createPool({ connectionString: appUrl.toString(), max: 16 });
    workerPool = createPool({ connectionString: workerUrl, max: 8 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const reg = {
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...projectsCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries, ...projectsQueries, ...socialQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(reg);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(reg);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const c = new pg.Client({ connectionString: ADMIN });
    await c.connect();
    try {
      await c.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await c.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } finally {
      await c.end();
    }
  });

  it('enforces RBAC, decimal.js math, quote->order transfer without double count, and cancel release', async () => {
    const orgA = await makeOrg('alpha');
    const orgB = await makeOrg('beta');

    // Viewer is read-only.
    await expect(
      rt.execute(
        'crm.promo_code.create',
        { code: 'VIEWER10', name: 'Blocked', discountKind: 'percent', discountValue: '10' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Create 15% promo capped at 200,000 VND, min order 500,000 VND, max 2 total uses.
    const promo = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      {
        code: 'save15',
        name: 'Giảm 15% tối đa 200k',
        discountKind: 'percent',
        discountValue: '15',
        currency: 'VND',
        minOrderAmount: '500000',
        maxDiscountAmount: '200000',
        maxTotalUses: 2,
        maxUsesPerParty: 2,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(promo.code).toBe('SAVE15');

    // Cross-org isolation: Org B cannot read Org A's promo.
    await expect(
      rt.query('crm.promo_code.get', { promoCodeId: promo.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'PROMO_CODE_NOT_FOUND' });

    // Preview math: subtotal 2,000,000 * 15% = 300,000 -> capped at 200,000.
    const preview = await rt.query<PromoCodePreviewResult>(
      'crm.promo_code.preview',
      { code: 'SAVE15', subtotal: '2000000', vatAmount: '200000', currency: 'VND', partyId: orgA.partyId },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(preview.valid).toBe(true);
    expect(preview.discountAmount).toBe('200000');
    expect(preview.netSubtotal).toBe('1800000');

    // Apply promo to draft quote (subtotal 2,000,000, VAT 10% = 200,000 -> total = 2,000,000).
    const q1 = await createQuoteWithLine(orgA.orgId, orgA.owner, orgA.dealId, '2000000', '1', '10%');
    const qApplied = await rt.execute<Quote>(
      'crm.quote.apply_promo',
      { quoteId: q1.id, version: q1.version, code: 'SAVE15' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(qApplied.promoCode).toBe('SAVE15');
    expect(qApplied.promoDiscountAmount).toBe('200000');
    expect(qApplied.total).toBe('2000000');

    // Send & accept quote -> transfers redemption to sales_order without double-counting (redemptionCount stays 1).
    const sent = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: qApplied.id, version: qApplied.version, via: 'link' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const sentDoc = await rt.query<QuoteDocumentData>(
      'crm.quote.document',
      { quoteId: sent.quote.id },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(sent.quote.sentPdfSha256).toBe(sentQuotePdfSha256(sentDoc));
    const decided = await rt.execute<QuoteDecided>(
      'crm.quote.accept',
      { quoteId: sent.quote.id, version: sent.quote.version },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(decided.orderId).toBeTruthy();
    const order = await rt.query<SalesOrder>(
      'crm.sales_order.get',
      { orderId: decided.orderId! },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(order.promoCode).toBe('SAVE15');
    expect(order.promoDiscountAmount).toBe('200000');
    expect(order.total).toBe('2000000');

    const afterAccept = await rt.query<PromoCodeDetail>(
      'crm.promo_code.get',
      { promoCodeId: promo.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(afterAccept.redemptionCount).toBe(1);
    expect(afterAccept.recentRedemptions.filter((r) => r.status === 'applied')).toHaveLength(1);
    expect(afterAccept.recentRedemptions.find((r) => r.status === 'applied')?.targetKind).toBe('sales_order');

    // ADR-0050 handoff carries promoDiscountAmount; e-invoice draft refuses promo-discounted order cleanly.
    const handoff = await rt.query<SalesOrderHandoff>(
      'crm.sales_order.handoff',
      { orderId: order.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(handoff.promoDiscountAmount).toBe('200000');
    await expect(
      rt.execute(
        'finance.einvoice.draft_from_order',
        { handoff },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_PROMO_DISCOUNTED', status: 422 });

    // Sales commission pre-VAT basis deducts promoDiscountAmount (2,000,000 - 200,000 = 1,800,000).
    const commFacts = await rt.query<SalesOrderCommissionFactsResult>(
      'crm.sales_order.commission_facts',
      { orderIds: [order.id] },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(commFacts.items[0]?.subtotal).toBe('1800000');
    expect(commFacts.items[0]?.total).toBe('2000000');

    // Public order tracking link exposes promoCode and promoDiscountAmount.
    const orderLink = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.create_link',
      { orderId: order.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const pubOrder = await orderView(rt, { token: orderLink.token });
    expect(pubOrder?.promoCode).toBe('SAVE15');
    expect(pubOrder?.promoDiscountAmount).toBe('200000');
    expect(pubOrder?.total).toBe('2000000');

    // Cancel sales order -> releases redemption back to 0.
    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: order.id, version: order.version, reason: 'Khách đổi nhu cầu' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const afterCancel = await rt.query<PromoCodeDetail>(
      'crm.promo_code.get',
      { promoCodeId: promo.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(afterCancel.redemptionCount).toBe(0);
    expect(afterCancel.recentRedemptions.every((r) => r.status === 'released')).toBe(true);
  });

  it('revises a sent quote using a single-use code and recomputes promo on public optional-line self-accept', async () => {
    const org = await makeOrg('rev-opt');
    const singleUse = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      {
        code: 'ONCE10',
        name: 'Giảm 10% dùng 1 lần',
        discountKind: 'percent',
        discountValue: '10',
        currency: 'VND',
        minOrderAmount: '1500000',
        maxTotalUses: 1,
        maxUsesPerParty: 1,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Quote with mandatory line (1,000,000) + optional line (1,000,000) = 2,000,000 subtotal.
    const draft = await rt.execute<Quote>(
      'crm.quote.save',
      { dealId: org.dealId, lines: [] },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const saved = await rt.execute<Quote>(
      'crm.quote.save',
      {
        quoteId: draft.id,
        version: draft.version,
        validUntil: '2031-12-31',
        lines: [
          { kind: 'item', description: 'Gói cơ bản', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '10%' },
          { kind: 'item', description: 'Gói mở rộng', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '10%', optional: true, selected: true },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const withPromo = await rt.execute<Quote>(
      'crm.quote.apply_promo',
      { quoteId: saved.id, version: saved.version, code: 'ONCE10' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(withPromo.promoDiscountAmount).toBe('200000');

    const sentV1 = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: withPromo.id, version: withPromo.version, via: 'link' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Revise v1 and re-apply the same single-use code on v2 draft (allowed because v1 is superseded on send).
    const revDraft = await rt.execute<Quote>(
      'crm.quote.revise',
      { quoteId: sentV1.quote.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const revWithPromo = await rt.execute<Quote>(
      'crm.quote.apply_promo',
      { quoteId: revDraft.id, version: revDraft.version, code: 'ONCE10' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    // While the revision draft temporarily shares the single-use slot (redemption_count = 2 > max_total_uses = 1),
    // editing non-cap fields like name must still succeed without spuriously failing PROMO_CAP_BELOW_USED.
    const renamedWhileRevising = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.update',
      { promoCodeId: singleUse.id, name: 'Giảm 10% dùng 1 lần (đã đổi tên)' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(renamedWhileRevising.name).toBe('Giảm 10% dùng 1 lần (đã đổi tên)');
    const sentV2 = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: revWithPromo.id, version: revWithPromo.version, via: 'link' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // After sending v2, v1 is superseded & released so redemptionCount is back to exactly 1.
    const promoAfterRev = await rt.query<PromoCodeDetail>(
      'crm.promo_code.get',
      { promoCodeId: singleUse.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(promoAfterRev.redemptionCount).toBe(1);

    // Public quote view exposes promoCode, promoDiscountAmount, and promoTerms.
    const link = await rt.execute<QuoteLinkCreated>(
      'crm.quote.create_link',
      { quoteId: sentV2.quote.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const pubDoc = await quoteView(rt, { token: link.token });
    expect(pubDoc?.promoCode).toBe('ONCE10');
    expect(pubDoc?.promoDiscountAmount).toBe('200000');
    expect(pubDoc?.promoTerms?.minOrderAmount).toBe('1500000');

    // Deselecting optional line drops subtotal to 1,000,000 (< 1,500,000 min_order_amount) -> refused cleanly.
    await expect(
      quoteAcceptPublic(rt, {
        token: link.token,
        selectedLineNos: [1],
        acceptedByName: 'Khách hàng thử',
        acceptedNote: null,
      }),
    ).rejects.toMatchObject({ code: 'PROMO_MIN_ORDER_NOT_MET', status: 422 });

    // Keeping both lines (2,000,000) succeeds with 200,000 discount (total = 2,000,000).
    const acceptedPub = await quoteAcceptPublic(rt, {
      token: link.token,
      selectedLineNos: [1, 2],
      acceptedByName: 'Khách hàng thử',
      acceptedNote: null,
    });
    expect(acceptedPub?.total).toBe('2000000');

    // Project kickoff from a promo-discounted quote allocates net subtotal (1,800,000) to budget & milestones.
    const kickoff = await rt.execute<ProjectCreateFromCrmQuoteResult>(
      'projects.project.create_from_crm_quote',
      {
        quoteId: sentV2.quote.id,
        createMilestonesFromLines: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(money(kickoff.budgetAmount ?? '0').toFixed()).toBe('1800000');
    const msRows = await admin(async (c) => {
      const ms = await c.query<{ billable_amount: string }>(
        `SELECT billable_amount::text FROM ludy_projects.project_milestone WHERE org_id = $1::uuid AND project_id = $2::uuid ORDER BY id`,
        [org.orgId, kickoff.projectId],
      );
      return ms.rows.map((r) => r.billable_amount);
    });
    const milestoneSum = msRows.reduce((acc, v) => acc.plus(money(v)), money('0'));
    expect(milestoneSum.toFixed()).toBe('1800000');

    // Partial selectedLineNos must allocate the promo across ALL accepted quote lines first (900,000 each, not 800,000 on the single chosen line).
    await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      {
        code: 'PARTIAL10',
        name: 'Giảm 10% chọn dòng',
        discountKind: 'percent',
        discountValue: '10',
        currency: 'VND',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const partialDraft = await rt.execute<Quote>(
      'crm.quote.save',
      { dealId: org.dealId, lines: [] },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const partialSaved = await rt.execute<Quote>(
      'crm.quote.save',
      {
        quoteId: partialDraft.id,
        version: partialDraft.version,
        validUntil: '2031-12-31',
        lines: [
          { kind: 'item', description: 'Hạng mục A', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '10%' },
          { kind: 'item', description: 'Hạng mục B', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '10%' },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const partialWithPromo = await rt.execute<Quote>(
      'crm.quote.apply_promo',
      { quoteId: partialSaved.id, version: partialSaved.version, code: 'PARTIAL10' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const partialSent = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: partialWithPromo.id, version: partialWithPromo.version, via: 'link' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await rt.execute<QuoteDecided>(
      'crm.quote.accept',
      { quoteId: partialSent.quote.id, version: partialSent.quote.version },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const partialKickoff = await rt.execute<ProjectCreateFromCrmQuoteResult>(
      'projects.project.create_from_crm_quote',
      {
        quoteId: partialSent.quote.id,
        createMilestonesFromLines: true,
        createBudgetLinesFromQuote: true,
        selectedLineNos: [1],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const partialCheck = await admin(async (c) => {
      const ms = await c.query<{ billable_amount: string }>(
        `SELECT billable_amount::text FROM ludy_projects.project_milestone WHERE org_id = $1::uuid AND project_id = $2::uuid`,
        [org.orgId, partialKickoff.projectId],
      );
      const bl = await c.query<{ planned_amount: string }>(
        `SELECT planned_amount::text FROM ludy_projects.project_budget_line WHERE org_id = $1::uuid AND project_id = $2::uuid`,
        [org.orgId, partialKickoff.projectId],
      );
      return {
        ms: ms.rows.map((r) => money(r.billable_amount).toFixed()),
        bl: bl.rows.map((r) => money(r.planned_amount).toFixed()),
      };
    });
    expect(partialCheck.ms).toEqual(['900000']);
    expect(partialCheck.bl).toEqual(['900000']);
  });

  it('enforces atomic max_total_uses under concurrent direct sales order checkouts', async () => {
    const org = await makeOrg('race');
    const promo = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      {
        code: 'FLASH1',
        name: 'Chỉ 1 suất duy nhất',
        discountKind: 'fixed',
        discountValue: '50000',
        currency: 'VND',
        maxTotalUses: 1,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const attempts = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        rt.execute<SalesOrder>(
          'crm.sales_order.create_direct',
          {
            buyerName: `Khách đua ${i + 1}`,
            currency: 'VND',
            promoCode: 'FLASH1',
            lines: [
              {
                kind: 'item',
                description: 'Sản phẩm giới hạn',
                quantity: '1',
                unitPrice: '300000',
                vatRate: '10%',
              },
            ],
          },
          { actor: asUser(org.owner), orgId: org.orgId },
        ),
      ),
    );

    const fulfilled = attempts.filter((r) => r.status === 'fulfilled');
    const rejected = attempts.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(5);
    for (const rej of rejected) {
      expect(rej.reason).toBeInstanceOf(DomainError);
      expect((rej.reason as DomainError).code).toBe('PROMO_USAGE_LIMIT_REACHED');
    }

    const detail = await rt.query<PromoCodeDetail>(
      'crm.promo_code.get',
      { promoCodeId: promo.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(detail.redemptionCount).toBe(1);

    // Concurrent quote acceptance + direct sales order on the same promo code and numbering series must not deadlock (FOR NO KEY UPDATE).
    const sharedPromo = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      {
        code: 'CONC2',
        name: 'Ưu đãi đồng thời',
        discountKind: 'fixed',
        discountValue: '50000',
        currency: 'VND',
        maxTotalUses: 4,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const qConc = await createQuoteWithLine(org.orgId, org.owner, org.dealId, '500000', '1', '10%');
    const qConcPromo = await rt.execute<Quote>(
      'crm.quote.apply_promo',
      { quoteId: qConc.id, version: qConc.version, code: 'CONC2' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const qConcSent = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: qConcPromo.id, version: qConcPromo.version, via: 'link' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const [acceptRes, directRes] = await Promise.all([
      rt.execute<QuoteDecided>(
        'crm.quote.accept',
        { quoteId: qConcSent.quote.id, version: qConcSent.quote.version },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
      rt.execute<SalesOrder>(
        'crm.sales_order.create_direct',
        {
          buyerName: 'Khách đồng thời',
          currency: 'VND',
          promoCode: 'CONC2',
          lines: [{ kind: 'item', description: 'Gói song song', quantity: '1', unitPrice: '500000', vatRate: '10%' }],
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ]);
    expect(acceptRes.orderId).toBeTruthy();
    expect(directRes.promoCode).toBe('CONC2');
    const concAfter = await rt.query<PromoCodeDetail>(
      'crm.promo_code.get',
      { promoCodeId: sharedPromo.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(concAfter.redemptionCount).toBe(2);

    // Pausing a promo code after applying it to a draft blocks sending that draft until the promo is removed or resumed.
    const qPausedDraft = await createQuoteWithLine(org.orgId, org.owner, org.dealId, '500000', '1', '10%');
    const qPausedApplied = await rt.execute<Quote>(
      'crm.quote.apply_promo',
      { quoteId: qPausedDraft.id, version: qPausedDraft.version, code: 'CONC2' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await rt.execute(
      'crm.promo_code.set_status',
      { promoCodeId: sharedPromo.id, version: concAfter.version, status: 'paused' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await expect(
      rt.execute(
        'crm.quote.send',
        { quoteId: qPausedApplied.id, version: qPausedApplied.version, via: 'link' },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PROMO_NOT_ACTIVE', status: 422 });
  });

  it('validates landing page promo codes server-side with uniform opaque errors and no enumeration', async () => {
    const orgA = await makeOrg('lp-a');
    const orgB = await makeOrg('lp-b');

    await rt.execute(
      'crm.promo_code.create',
      { code: 'LPOPEN10', name: 'Ưu đãi trang đích', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const paused = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      { code: 'LPPAUSED', name: 'Mã tạm dừng', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'crm.promo_code.set_status',
      { promoCodeId: paused.id, version: paused.version, status: 'paused' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'crm.promo_code.create',
      { code: 'ORGBONLY', name: 'Mã của Org B', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    const slug = `promo-lp-${randomUUID().slice(0, 8)}`;
    const page = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Chiến dịch ưu đãi',
        headline: 'Nhận tư vấn ngay',
        ctaLabel: 'Gửi ngay',
        allowPromoCode: true,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'social.landing_page.publish',
      { id: page.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const pubView = await landingPageView(rt, slug);
    expect(pubView?.allowPromoCode).toBe(true);

    // Paused, non-existent, and Org B's active code MUST all return the exact same opaque error.
    const errors: Array<{ code: string; status: number; message: string }> = [];
    for (const badCode of ['LPPAUSED', 'DOESNOTEXIST', 'ORGBONLY']) {
      try {
        await landingPageSubmit(rt, slug, {
          pageId: pubView!.pageId,
          pageUpdatedAt: pubView!.pageUpdatedAt,
          name: 'Khách thử',
          phone: '0912345678',
          promoCode: badCode,
          consent: true,
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
        });
        expect.unreachable(`expected ${badCode} to fail`);
      } catch (err) {
        const d = err as DomainError;
        errors.push({ code: d.code, status: d.status, message: d.message });
      }
    }
    expect(errors[0]).toEqual({
      code: 'PROMO_CODE_INVALID',
      status: 422,
      message: 'Mã ưu đãi không hợp lệ hoặc đã hết hiệu lực',
    });
    expect(errors[1]).toEqual(errors[0]);
    expect(errors[2]).toEqual(errors[0]);

    // Valid active Org A code succeeds and links through conversation intake worker.
    const ok = await landingPageSubmit(rt, slug, {
      pageId: pubView!.pageId,
      pageUpdatedAt: pubView!.pageUpdatedAt,
      name: 'Khách hợp lệ',
      phone: '0987654321',
      promoCode: 'lpopen10',
      consent: true,
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
    });
    expect(ok?.accepted).toBe(true);
    await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });

    const subs = await rt.query<{ items: LandingPageSubmissionItem[] }>(
      'social.landing_page.submissions',
      { pageId: page.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(subs.items[0]?.promoCodeId).toBeTruthy();
  });

  it('enforces global/org/module AI kill switches on Uy & Dy and keeps deterministic AI-off promo detection', async () => {
    const org = await makeOrg('ai-gates');
    const promo = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      { code: 'CHAT10', name: 'Ưu đãi chat 10%', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Seed an inbound conversation where customer mentions CHAT10 via real ingest command.
    const connId = randomUUID();
    const threadId = `promo-thread-${randomUUID().slice(0, 8)}`;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1::uuid, $2::uuid, 'zalo_oa', $3, 'Test OA', $4::uuid)`,
        [org.orgId, connId, `oa-${threadId}`, org.owner],
      );
    });
    const event: ConversationEvent = {
      kind: 'direct',
      threadId,
      messageId: `zm-${threadId}`,
      direction: 'in',
      contact: { id: `zu-${threadId}`, name: 'Khách Chat' },
      text: 'Cho mình đặt 1 gói, dùng mã CHAT10 nhé',
      at: new Date().toISOString(),
    };
    await workerRt.execute(
      'kernel.conversation.ingest',
      { connectionId: connId, events: [event] },
      { actor: { type: 'system', component: 'conversations' }, orgId: org.orgId },
    );
    const convId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.conversation WHERE org_id = $1::uuid AND channel_connection_id = $2::uuid AND external_thread_id = $3`,
        [org.orgId, connId, threadId],
      );
      const id = r.rows[0]!.id;
      await c.query(
        `UPDATE ludy_kernel.conversation SET party_id = $3::uuid, party_linked_by = 'person' WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, id, org.partyId],
      );
      return id;
    });

    // AI off: Dy still deterministically detects CHAT10 without calling any LLM.
    const offRes = await suggestChatOrderForConversation(
      rt,
      chatOrderAi(null, new DraftBudget()),
      org.orgId,
      asUser(org.owner),
      { conversationId: convId },
    );
    expect(offRes.ai).toBe('off');
    expect(offRes.suggestedPromo?.code).toBe('CHAT10');
    expect(offRes.suggestedPromo?.valid).toBe(true);

    // Module kill switch blocks model call AND flips crm.promo_code.ai_status.aiStopped = true.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1::uuid, 'module', 'crm', 'test pause', $2::uuid)`,
        [org.orgId, org.owner],
      );
    });

    let modelCalled = false;
    const pausedRes = await suggestChatOrderForConversation(
      rt,
      chatOrderAi(
        {
          chatOrderDraft: async () => {
            modelCalled = true;
            return { kind: 'none', code: 'EMPTY' };
          },
        },
        new DraftBudget(),
      ),
      org.orgId,
      asUser(org.owner),
      { conversationId: convId },
    );
    expect(modelCalled).toBe(false);
    expect(pausedRes.ai).toBe('off');
    expect(pausedRes.suggestedPromo?.code).toBe('CHAT10');

    const uyGate = await rt.query<{ aiStopped: boolean }>(
      'crm.promo_code.ai_status',
      { promoCodeId: promo.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(uyGate.aiStopped).toBe(true);

    // Verify source also reports aiStopped = true.
    const src = await rt.query<ChatOrderSuggestSource>(
      'crm.sales_order.chat_suggest_source',
      { conversationId: convId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(src.aiStopped).toBe(true);

    // Verify org_purge removes promo_code and promo_redemption rows cleanly without FK errors.
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [org.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          org.orgId,
          new Date(Date.now() - 36 * dayMs),
          org.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });
    const wc = new pg.Client({ connectionString: workerUrl });
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [org.orgId]);
      const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      expect(r.rows[0]?.counts.deleted['ludy_crm.promo_code']).toBe(1);
      await wc.query('ROLLBACK');
    } finally {
      await wc.end();
    }
  });
});
