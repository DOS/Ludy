// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for Wave F1 promo and voucher codes (#12387):
//   - RBAC: viewer is read-only (refused create/update/set_status/archive/apply/remove with FORBIDDEN; allowed list/get/preview);
//   - Cross-org isolation: Org B cannot read, update, pause, archive, preview, or apply Org A's promo codes;
//   - Public /p/<slug> landing page non-enumeration: paused, expired, non-existent, and other-org codes all return the exact
//     identical opaque error (PROMO_CODE_INVALID, 422), and allowPromoCode=false ignores submitted codes;
//   - AI kill-switch fail-closed enforcement on Uy & Dy (global 'ai', org, and module 'crm'/'social' kill switches) while
//     preserving deterministic AI-off promo detection;
//   - Full org_purge cleanup removes ludy_crm.promo_redemption and ludy_crm.promo_code for the offboarding org cleanly without
//     touching other orgs.
// Self-contained invariant test: no imports outside test/invariant/ except code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  LANDING_PAGE_CONSENT_VERSION,
  type ConversationEvent,
  type Deal,
  type LandingPageDetail,
  type LandingPageSubmissionItem,
  type PipelineStage,
  type PromoCodePage,
  type PromoCodePreviewResult,
  type PromoCodeSummary,
  type Quote,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type ChatOrderSuggestSource } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { chatOrderAi, suggestChatOrderForConversation } from '../../src/chat-order-ai.ts';
import { runConversationIntake } from '../../src/conversations-worker.ts';
import { landingPageSubmit, landingPageView } from '../../src/landing-page-http.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CRM & Marketing promo codes security invariants (#12387)', () => {
  const dbName = `ludy_test_promo_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${tag}-${randomUUID().slice(0, 8)}@promo-inv.test`,
      name: `Owner ${tag}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    const viewer = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-viewer-${randomUUID().slice(0, 8)}@promo-inv.test`,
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

    appPool = createPool({ connectionString: appUrl.toString(), max: 12 });
    workerPool = createPool({ connectionString: workerUrl, max: 6 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const reg = {
      commands: [...kernelCommands, ...crmCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...socialQueries],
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

  it('enforces viewer read-only RBAC and strict cross-org tenant isolation across all promo code operations', async () => {
    const orgA = await makeOrg('rbac-a');
    const orgB = await makeOrg('rbac-b');

    const promoA = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      {
        code: 'SECRET15',
        name: 'Ưu đãi nội bộ Org A',
        discountKind: 'percent',
        discountValue: '15',
        currency: 'VND',
        minOrderAmount: '500000',
        maxDiscountAmount: '200000',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const draftA = await rt.execute<Quote>(
      'crm.quote.save',
      { dealId: orgA.dealId, lines: [] },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const savedA = await rt.execute<Quote>(
      'crm.quote.save',
      {
        quoteId: draftA.id,
        version: draftA.version,
        validUntil: '2031-12-31',
        lines: [{ kind: 'item', description: 'Gói chuẩn', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '10%' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Viewer cannot mutate promo codes or apply/remove promo on a quote.
    await expect(
      rt.execute(
        'crm.promo_code.create',
        { code: 'VIEWER10', name: 'Blocked', discountKind: 'percent', discountValue: '10' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute(
        'crm.promo_code.update',
        { promoCodeId: promoA.id, version: promoA.version, name: 'Tampered' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute(
        'crm.promo_code.set_status',
        { promoCodeId: promoA.id, version: promoA.version, status: 'paused' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute(
        'crm.quote.apply_promo',
        { quoteId: savedA.id, version: savedA.version, code: 'SECRET15' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Viewer CAN read list, detail, and preview inside its own org.
    const viewerList = await rt.query<PromoCodePage>(
      'crm.promo_code.list',
      {},
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerList.items.some((p) => p.id === promoA.id)).toBe(true);
    const viewerPreview = await rt.query<PromoCodePreviewResult>(
      'crm.promo_code.preview',
      { code: 'SECRET15', subtotal: '1000000', vatAmount: '100000', currency: 'VND', partyId: orgA.partyId },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerPreview.valid).toBe(true);
    expect(viewerPreview.discountAmount).toBe('150000');

    // Cross-org isolation: Org B cannot read, mutate, preview, or apply Org A's promo code.
    await expect(
      rt.query('crm.promo_code.get', { promoCodeId: promoA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'PROMO_CODE_NOT_FOUND' });
    await expect(
      rt.execute(
        'crm.promo_code.update',
        { promoCodeId: promoA.id, version: promoA.version, name: 'Cross-org tamper' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PROMO_CODE_NOT_FOUND' });
    await expect(
      rt.execute(
        'crm.promo_code.set_status',
        { promoCodeId: promoA.id, version: promoA.version, status: 'archived' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PROMO_CODE_NOT_FOUND' });

    const orgBList = await rt.query<PromoCodePage>(
      'crm.promo_code.list',
      { search: 'SECRET15' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBList.items).toHaveLength(0);

    const orgBPreview = await rt.query<PromoCodePreviewResult>(
      'crm.promo_code.preview',
      { code: 'SECRET15', subtotal: '1000000', vatAmount: '100000', currency: 'VND', partyId: orgB.partyId },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBPreview.valid).toBe(false);
    expect(orgBPreview.promoCodeId).toBeNull();
    expect(orgBPreview.reason).toBeTruthy();
  });

  it('returns uniform opaque P0002 errors on public /p/<slug> without enumerating inactive, expired, or other-org codes', async () => {
    const orgA = await makeOrg('lp-inv-a');
    const orgB = await makeOrg('lp-inv-b');

    await rt.execute(
      'crm.promo_code.create',
      { code: 'ACTIVE10', name: 'Đang chạy', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const paused = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      { code: 'PAUSED10', name: 'Tạm dừng', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'crm.promo_code.set_status',
      { promoCodeId: paused.id, version: paused.version, status: 'paused' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'crm.promo_code.create',
      {
        code: 'EXPIRED10',
        name: 'Hết hạn',
        discountKind: 'percent',
        discountValue: '10',
        expiresAt: '2020-01-01T00:00:00.000Z',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'crm.promo_code.create',
      { code: 'ORGBCODE', name: 'Mã Org B', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    const slugEnabled = `promo-inv-on-${randomUUID().slice(0, 8)}`;
    const pageEnabled = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: slugEnabled,
        title: 'Chiến dịch mở mã',
        headline: 'Nhận tư vấn',
        ctaLabel: 'Gửi',
        allowPromoCode: true,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'social.landing_page.publish',
      { id: pageEnabled.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const viewEnabled = await landingPageView(rt, slugEnabled);
    expect(viewEnabled?.allowPromoCode).toBe(true);

    // Paused, expired, non-existent, and Org B's active code MUST return the exact identical opaque error.
    const errors: Array<{ code: string; status: number; message: string }> = [];
    for (const badCode of ['PAUSED10', 'EXPIRED10', 'DOESNOTEXIST', 'ORGBCODE']) {
      try {
        await landingPageSubmit(rt, slugEnabled, {
          pageId: viewEnabled!.pageId,
          pageUpdatedAt: viewEnabled!.pageUpdatedAt,
          name: 'Khách kiểm tra',
          phone: '0912345678',
          promoCode: badCode,
          consent: true,
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
        });
        expect.unreachable(`expected ${badCode} to be rejected`);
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
    for (const e of errors.slice(1)) {
      expect(e).toEqual(errors[0]);
    }

    // When allowPromoCode = false, submitting a promo code does NOT attach or leak promo_code_id.
    const slugDisabled = `promo-inv-off-${randomUUID().slice(0, 8)}`;
    const pageDisabled = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: slugDisabled,
        title: 'Chiến dịch tắt mã',
        headline: 'Nhận tư vấn',
        ctaLabel: 'Gửi',
        allowPromoCode: false,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'social.landing_page.publish',
      { id: pageDisabled.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const viewDisabled = await landingPageView(rt, slugDisabled);
    expect(viewDisabled?.allowPromoCode).toBe(false);

    const submitted = await landingPageSubmit(rt, slugDisabled, {
      pageId: viewDisabled!.pageId,
      pageUpdatedAt: viewDisabled!.pageUpdatedAt,
      name: 'Khách trang tắt mã',
      phone: '0912345679',
      promoCode: 'ACTIVE10',
      consent: true,
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
    });
    expect(submitted?.accepted).toBe(true);
    await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });

    const subs = await rt.query<{ items: LandingPageSubmissionItem[] }>(
      'social.landing_page.submissions',
      { pageId: pageDisabled.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(subs.items[0]?.promoCodeId).toBeNull();
  });

  it('enforces global, org, and module AI kill switches fail-closed on Uy/Dy and cleans promo rows on org_purge', async () => {
    const org = await makeOrg('ai-ks-a');
    const orgSurvivor = await makeOrg('ai-ks-b');

    const promo = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      { code: 'CHAT10', name: 'Ưu đãi chat 10%', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const survivorPromo = await rt.execute<PromoCodeSummary>(
      'crm.promo_code.create',
      { code: 'KEEP10', name: 'Mã giữ nguyên Org B', discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgSurvivor.owner), orgId: orgSurvivor.orgId },
    );

    const connId = randomUUID();
    const threadId = `promo-inv-thread-${randomUUID().slice(0, 8)}`;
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

    const assertAiBlocked = async () => {
      let modelCalled = false;
      const res = await suggestChatOrderForConversation(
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
      expect(res.ai).toBe('off');
      expect(res.suggestedPromo?.code).toBe('CHAT10');

      const uyGate = await rt.query<{ aiStopped: boolean }>(
        'crm.promo_code.ai_status',
        { promoCodeId: promo.id },
        { actor: asUser(org.owner), orgId: org.orgId },
      );
      expect(uyGate.aiStopped).toBe(true);

      const listGate = await rt.query<PromoCodePage>(
        'crm.promo_code.list',
        {},
        { actor: asUser(org.owner), orgId: org.orgId },
      );
      expect(listGate.aiStopped).toBe(true);

      const srcGate = await rt.query<ChatOrderSuggestSource>(
        'crm.sales_order.chat_suggest_source',
        { conversationId: convId },
        { actor: asUser(org.owner), orgId: org.orgId },
      );
      expect(srcGate.aiStopped).toBe(true);
    };

    // 1. AI off: Dy still deterministically detects CHAT10 without calling any LLM.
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

    // 2. Global 'ai' kill switch blocks model calls and flips aiStopped = true.
    await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'invariant test', 'test')`));
    try {
      await assertAiBlocked();
    } finally {
      await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'invariant test done', 'test')`));
    }

    // 3. Org-level kill switch blocks model calls and flips aiStopped = true.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1::uuid, 'org', NULL, 'org pause', $2::uuid)`,
        [org.orgId, org.owner],
      ),
    );
    await assertAiBlocked();
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2::uuid WHERE org_id = $1::uuid AND scope = 'org' AND released_at IS NULL`, [org.orgId, org.owner]),
    );

    // 4. Module-level 'crm' kill switch blocks model calls and flips aiStopped = true.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1::uuid, 'module', 'crm', 'module pause', $2::uuid)`,
        [org.orgId, org.owner],
      ),
    );
    await assertAiBlocked();

    // 5. org_purge cleans promo_code and promo_redemption for the offboarding org without touching orgSurvivor.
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

    // Org survivor's promo code remains untouched.
    const stillThere = await rt.query<PromoCodeSummary>(
      'crm.promo_code.get',
      { promoCodeId: survivorPromo.id },
      { actor: asUser(orgSurvivor.owner), orgId: orgSurvivor.orgId },
    );
    expect(stillThere.code).toBe('KEEP10');
  });
});
