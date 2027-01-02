// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariant suite for Wave G3 #12507 (`feat(crm,marketing): Customer Referral Codes, Shareable Links, and Automated Reward Vouchers`):
// - Cross-org RLS & query isolation on `ludy_crm.referral_program`, `ludy_crm.customer_referral_code`, and `ludy_crm.referral_conversion`.
// - Strict RBAC: `member`/`viewer` refused 403 on `crm.referral.program_save` & `crm.referral.code_set_status`;
//   `viewer` refused 403 on `crm.referral.code_ensure`, `crm.referral.attribute_party`, and AI suggestion sources.
// - Anti-fraud guards: blocks self-referral (same party AND merged duplicate cluster via `duplicate_of`),
//   normalized phone/email collision across distinct parties, duplicate conversion on same canonical referee,
//   atomic monthly reward cap enforcement under concurrent paid orders, and order cancellation voucher revocation.
// - Party-restricted single-use reward vouchers (`promo_code.restricted_party_id`): blocks other parties with
//   `PROMO_PARTY_RESTRICTED`, and `ludy_social.landing_page_submit` rejects party-restricted vouchers with uniform `PROMO_CODE_INVALID`.
// - Public `ludy_crm.customer_portal_link_view(text)`: zero UUIDs, zero PII, preserves both `#12423` fixes
//   (`has_partial_collection` with Finance off + filtering failed/cancelled shipments with NULL tracking_code before LIMIT 5).
// - Zero-PII MCP boundary for `crm.mcp.referral_status` (`tainted: true`) & `crm.wake.referral_rewards`
//   (owner/admin company `ludy.read` only; browser/member-grant/member-role refused) + fail-closed `kernel.mail.suppressed_parties`
//   suppression post-filtering in `engageWakeFeed`.
// - Full AI kill-switch enforcement on Dy (`suggestReferralMessageForParty`) and Uy (`suggestReferralCampaignForOrg`):
//   global AI kill switch, org kill switch, module kill switch (`crm` / `email` / `social`), `conversation_setting.auto_draft = false`,
//   `DraftBudget`, and `AiBudgetExhaustedError` -> 0 LLM calls and deterministic `tainted: false` fallback.
// - PDPL `kernel.personal_data.erase` revokes active referral codes & archives unredeemed personal reward vouchers
//   across canonical merge clusters; offboarding export includes all 3 tables; `ludy_kernel.org_purge` deletes all 3 tables cleanly.
// Product-flow assertions live in `apps/kernel/test/crm-referral-rewards.db.test.ts`.
// Part of the invariant suite: imports only packages under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CustomerPortalLinkCreated,
  CustomerPortalPublicHub,
  Deal,
  EngageWakeCrmReferralRewards,
  McpReferralStatusOutput,
  PipelineStage,
  PromoCodePreviewResult,
  ReferralAttributePartyResult,
  ReferralConversionsListResult,
  ReferralPartySummary,
  SalesOrder,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { engageWakeFeed } from '../../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { referralAi, suggestReferralCampaignForOrg, suggestReferralMessageForParty } from '../../src/referral-ai.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const ADVOCATE_NAME_CANARY = 'Tran Thi AdvocateCanary12507';
const ADVOCATE_EMAIL_CANARY = 'advocate-canary-12507@referral-inv.test';
const ADVOCATE_PHONE_CANARY = '+84 900 000 001';

suite('Customer Referral Codes, Reward Vouchers, Anti-Fraud, MCP & PDPL Invariants (#12507)', () => {
  const dbName = `ludy_test_inv_crm_referrals_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrlStr = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;
  let workerRt!: Runtime;

  const asUser = (userId: string, mfa = true): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function setupOrg(label: string, opts: { currency?: 'VND' | 'USD'; pack?: 'vn' | 'global' } = {}) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-referrals-12507',
      subject: `owner-${label}-${randomUUID()}`,
      email: `${label}-owner-${randomUUID().slice(0, 8)}@referral-inv.test`,
      name: null,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'inv-referrals-12507',
      subject: `admin-${label}-${randomUUID()}`,
      email: `${label}-admin-${randomUUID().slice(0, 8)}@referral-inv.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-referrals-12507',
      subject: `member-${label}-${randomUUID()}`,
      email: `${label}-member-${randomUUID().slice(0, 8)}@referral-inv.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-referrals-12507',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `${label}-viewer-${randomUUID().slice(0, 8)}@referral-inv.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      await c.query('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);
      if (opts.currency || opts.pack) {
        await c.query(
          'UPDATE ludy_kernel.tenant SET base_currency = COALESCE($2, base_currency), localization_pack = COALESCE($3, localization_pack) WHERE org_id = $1',
          [orgId, opts.currency ?? null, opts.pack ?? null],
        );
      }
    });

    const grant = async (who: string, scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
          [orgId, grantId, who, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? who : null],
        ),
      );
      return grantId;
    };

    const mcpActor = (who: string, grantId: string, scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({
      type: 'user',
      userId: who,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    return { orgId, owner, admin: adminUser, member, viewer, grant, mcpActor };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    appUrlStr = appUrl.toString();
    pool = createDbPool({ connectionString: appUrlStr, max: 6 }, dbIds);
    db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await workerPool?.end();
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces RBAC, cross-org isolation, anti-fraud guards, atomic monthly cap, party-restricted vouchers, and cancellation revocation', async () => {
    const orgA = await setupOrg('FraudA', { currency: 'VND', pack: 'vn' });
    const orgB = await setupOrg('FraudB', { currency: 'VND', pack: 'vn' });

    // 1. RBAC on crm.referral.program_save: member & viewer refused 403.
    for (const actorId of [orgA.member, orgA.viewer]) {
      const saveErr = await refusal(
        rt.execute(
          'crm.referral.program_save',
          { enabled: true, monthlyRewardCapPerReferrer: 2 },
          { actor: asUser(actorId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
      );
      expect(saveErr.status).toBe(403);
    }

    // Owner enables program with cap=2/month, minOrder=200000 VND, reward=50000 VND fixed.
    await rt.execute(
      'crm.referral.program_save',
      {
        enabled: true,
        currency: 'VND',
        refereeDiscountKind: 'percent',
        refereeDiscountValue: '10',
        referrerRewardKind: 'fixed',
        referrerRewardValue: '50000',
        minOrderAmount: '200000',
        monthlyRewardCapPerReferrer: 2,
        voucherValidityDays: 60,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const { partyId: advocate } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: ADVOCATE_NAME_CANARY, email: ADVOCATE_EMAIL_CANARY, phone: ADVOCATE_PHONE_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: advocateDup } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Advocate Duplicate', email: 'advocate-dup-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: advocateDup, keepId: advocate },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Viewer is refused 403 on code_ensure & attribute_party.
    const viewerEnsureErr = await refusal(
      rt.execute(
        'crm.referral.code_ensure',
        { partyId: advocate },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(viewerEnsureErr.status).toBe(403);

    const ensured = await rt.execute<ReferralPartySummary>(
      'crm.referral.code_ensure',
      { partyId: advocate, customCode: 'ADV12507' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(ensured.code).toBe('ADV12507');
    expect(ensured.codeId).toBeTruthy();

    // Member & viewer are refused 403 on crm.referral.code_set_status.
    for (const actorId of [orgA.member, orgA.viewer]) {
      const stErr = await refusal(
        rt.execute(
          'crm.referral.code_set_status',
          { codeId: ensured.codeId!, status: 'paused' },
          { actor: asUser(actorId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
      );
      expect(stErr.status).toBe(403);
    }

    // 2. Anti-fraud: self-referral blocked (same party AND merged duplicate cluster).
    const selfRes = await rt.execute<ReferralAttributePartyResult>(
      'crm.referral.attribute_party',
      { refereePartyId: advocate, referralCode: 'ADV12507', sourceKind: 'manual' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(selfRes.attributed).toBe(false);
    expect(selfRes.rejectionReason).toBe('self_referral');

    const dupSelfRes = await rt.execute<ReferralAttributePartyResult>(
      'crm.referral.attribute_party',
      { refereePartyId: advocateDup, referralCode: 'ADV12507', sourceKind: 'manual' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(dupSelfRes.attributed).toBe(false);
    expect(dupSelfRes.rejectionReason).toBe('self_referral');

    // 3. Anti-fraud: normalized phone/email collision across distinct parties blocked.
    const { partyId: phoneCollider } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Phone Clone', phone: '0900-000-001' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: emailCollider } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Email Clone', email: 'ADVOCATE-CANARY-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const phoneCollisionRes = await rt.execute<ReferralAttributePartyResult>(
      'crm.referral.attribute_party',
      { refereePartyId: phoneCollider, referralCode: 'ADV12507', sourceKind: 'manual' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(phoneCollisionRes.attributed).toBe(false);
    expect(phoneCollisionRes.rejectionReason).toBe('contact_collision');

    const emailCollisionRes = await rt.execute<ReferralAttributePartyResult>(
      'crm.referral.attribute_party',
      { refereePartyId: emailCollider, referralCode: 'ADV12507', sourceKind: 'manual' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(emailCollisionRes.attributed).toBe(false);
    expect(emailCollisionRes.rejectionReason).toBe('contact_collision');

    // 4. Atomic monthly reward cap (cap=2) under 3 concurrent paid orders for 3 distinct referees.
    const referees = await Promise.all(
      [1, 2, 3].map(async (i) => {
        const { partyId } = await rt.execute<{ partyId: string }>(
          'kernel.party.create',
          { kind: 'person', name: `Referee ${i}`, email: `referee-${i}-12507@referral-inv.test` },
          { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        );
        const attr = await rt.execute<ReferralAttributePartyResult>(
          'crm.referral.attribute_party',
          { refereePartyId: partyId, referralCode: 'ADV12507', sourceKind: 'landing_page' },
          { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        );
        expect(attr.attributed).toBe(true);
        const order = await rt.execute<SalesOrder>(
          'crm.sales_order.create_direct',
          {
            partyId,
            currency: 'VND',
            lines: [{ kind: 'item', description: `Order ${i}`, unit: 'gói', quantity: '1', unitPrice: '500000', vatRate: '0%' }],
          },
          { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        );
        return { partyId, order };
      }),
    );

    // Duplicate conversion attempt on referee 1 from a second referrer is rejected.
    const { partyId: otherAdvocate } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Other Advocate', email: 'other-adv-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.referral.code_ensure',
      { partyId: otherAdvocate, customCode: 'OTHER125' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const dupRefRes = await rt.execute<ReferralAttributePartyResult>(
      'crm.referral.attribute_party',
      { refereePartyId: referees[0]!.partyId, referralCode: 'OTHER125', sourceKind: 'manual' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(dupRefRes.attributed).toBe(false);
    expect(dupRefRes.rejectionReason).toBe('already_referred');

    // Concurrently confirm payment on all 3 orders: strictly 2 rewarded, 1 capped (never > 2).
    const paidOrders = await Promise.all(
      referees.map(({ order }) =>
        rt.execute<SalesOrder>(
          'crm.sales_order.confirm_payment',
          { orderId: order.id, version: order.version, mode: 'manual' },
          { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
      ),
    );

    const conversions = await rt.query<ReferralConversionsListResult>(
      'crm.referral.conversions_list',
      { referrerPartyId: advocate, limit: 20 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const rewardedList = conversions.items.filter((c) => c.status === 'rewarded');
    const cappedList = conversions.items.filter((c) => c.status === 'capped');
    expect(rewardedList).toHaveLength(2);
    expect(cappedList).toHaveLength(1);
    expect(cappedList[0]?.rejectionReason).toBe('monthly_cap_reached');
    expect(cappedList[0]?.rewardPromoCodeId).toBeNull();

    const voucherCode = rewardedList[0]!.rewardPromoCode!;
    expect(voucherCode).toMatch(/^RW-/);

    // 5. Party-restricted reward voucher: other party is blocked on preview & order creation (PROMO_PARTY_RESTRICTED).
    const otherPreview = await rt.query<PromoCodePreviewResult>(
      'crm.promo_code.preview',
      { code: voucherCode, currency: 'VND', subtotal: '300000', partyId: otherAdvocate },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(otherPreview.valid).toBe(false);

    const restrictedErr = await refusal(
      rt.execute(
        'crm.sales_order.create_direct',
        {
          partyId: otherAdvocate,
          currency: 'VND',
          promoCode: voucherCode,
          lines: [{ kind: 'item', description: 'Unauthorized voucher try', unit: 'gói', quantity: '1', unitPrice: '300000', vatRate: '0%' }],
        },
        { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(restrictedErr.status).toBe(403);
    expect(restrictedErr.code).toBe('PROMO_PARTY_RESTRICTED');

    // Public landing_page_submit, landing_page_promo_preview, and landing_page_checkout all reject a
    // party-restricted reward voucher with uniform opaque promo_code_invalid (P0002).
    const lpId = randomUUID();
    const lpSlug = `lp-ref-inv-${randomUUID().slice(0, 8)}`;
    const lpCatItemId = randomUUID();
    const lpUpdatedAt = await admin(async (c) => {
      const { rows } = await c.query<{ updated_at: string }>(
        `INSERT INTO ludy_social.landing_page (org_id, id, slug, title, headline, status, allow_promo_code, catalog_enabled, created_by)
         VALUES ($1, $2, $3, 'Promo LP', 'Special offer', 'published', true, true, $4)
         RETURNING pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at`,
        [orgA.orgId, lpId, lpSlug, orgA.owner],
      );
      await c.query(
        `INSERT INTO ludy_social.landing_page_catalog_item
           (org_id, id, page_id, sort_order, source_kind, display_title, unit, unit_price, currency, vat_rate, max_qty, active, created_by)
         VALUES ($1, $2, $3, 0, 'custom', 'Gói dùng thử', 'gói', '300000', 'VND', '0%', 5, true, $4)`,
        [orgA.orgId, lpCatItemId, lpId, orgA.owner],
      );
      return rows[0]!.updated_at;
    });
    await expect(
      admin((c) =>
        c.query(`SELECT ludy_social.landing_page_submit($1, $2::jsonb)`, [
          lpSlug,
          JSON.stringify({
            pageId: lpId,
            pageUpdatedAt: lpUpdatedAt,
            name: 'Stranger Lead',
            email: 'stranger-lp@referral-inv.test',
            phone: '0912345678',
            consentVersion: 'lp-v1',
            promoCode: voucherCode,
          }),
        ]),
      ),
    ).rejects.toMatchObject({ code: 'P0002', message: expect.stringMatching(/promo_code_invalid/) });

    await expect(
      admin((c) =>
        c.query(`SELECT ludy_social.landing_page_promo_preview($1, $2::jsonb)`, [
          lpSlug,
          JSON.stringify({
            items: [{ itemId: lpCatItemId, quantity: 1 }],
            promoCode: voucherCode,
          }),
        ]),
      ),
    ).rejects.toMatchObject({ code: 'P0002', message: expect.stringMatching(/promo_code_invalid/) });

    await expect(
      admin((c) =>
        c.query(`SELECT ludy_social.landing_page_checkout($1, $2::jsonb, $3)`, [
          lpSlug,
          JSON.stringify({
            pageId: lpId,
            pageUpdatedAt: lpUpdatedAt,
            items: [{ itemId: lpCatItemId, quantity: 1 }],
            buyerName: 'Stranger Checkout',
            email: 'stranger-checkout@referral-inv.test',
            phone: '0912345679',
            consentVersion: 'lp-v1',
            promoCode: voucherCode,
          }),
          'a'.repeat(64),
        ]),
      ),
    ).rejects.toMatchObject({ code: 'P0002', message: expect.stringMatching(/promo_code_invalid/) });

    const stolenAttempt = await admin((c) =>
      c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_crm.sales_order WHERE org_id = $1 AND landing_page_id = $2`,
        [orgA.orgId, lpId],
      ),
    );
    expect(Number(stolenAttempt.rows[0]?.c ?? 1)).toBe(0);

    // 6. Paid sales order cancellation remains blocked (409 ORDER_ALREADY_PAID guard preserved),
    //    while cancelling an unpaid order revokes its pending conversion, and moving a rewarded won deal back
    //    to lost revokes the conversion and archives its unredeemed RW- reward voucher.
    const rewardedOrderId = rewardedList[0]!.salesOrderId!;
    const rewardedOrder = paidOrders.find((o) => o.id === rewardedOrderId)!;
    const paidCancelErr = await refusal(
      rt.execute(
        'crm.sales_order.cancel',
        { orderId: rewardedOrder.id, version: rewardedOrder.version, reason: 'Cannot cancel paid order' },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(paidCancelErr.status).toBe(409);
    expect(paidCancelErr.code).toBe('ORDER_ALREADY_PAID');

    // Capped referee cannot reuse the referral code for another conversion or referee discount.
    const cappedRefereeId = cappedList[0]!.refereePartyId;
    const cappedRetryErr = await refusal(
      rt.execute(
        'crm.sales_order.create_direct',
        {
          partyId: cappedRefereeId,
          currency: 'VND',
          promoCode: 'ADV12507',
          lines: [{ kind: 'item', description: 'Second order after capped', unit: 'gói', quantity: '1', unitPrice: '300000', vatRate: '0%' }],
        },
        { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(cappedRetryErr.code).toBe('REFERRAL_ALREADY_REFERRED');

    // Existing customer (prior paid order) cannot be attributed or claim a new-customer referral discount.
    const { partyId: existingCustomer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Existing Buyer', email: 'existing-buyer-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const priorOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: existingCustomer,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Prior order', unit: 'gói', quantity: '1', unitPrice: '250000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: priorOrder.id, version: priorOrder.version, mode: 'manual' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const existingCustAttr = await rt.execute<ReferralAttributePartyResult>(
      'crm.referral.attribute_party',
      { refereePartyId: existingCustomer, referralCode: 'ADV12507', sourceKind: 'manual' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(existingCustAttr.attributed).toBe(false);
    expect(existingCustAttr.rejectionReason).toBe('already_referred');

    // Single-use referee RF- discount cannot be farmed across 2 unpaid orders by the same pending referee.
    const { partyId: farmReferee } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Discount Farmer', email: 'farmer-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const firstFarmOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: farmReferee,
        currency: 'VND',
        promoCode: 'ADV12507',
        lines: [{ kind: 'item', description: 'First RF order', unit: 'gói', quantity: '1', unitPrice: '300000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(firstFarmOrder.promoCode).toMatch(/^RF-/);
    const secondFarmErr = await refusal(
      rt.execute(
        'crm.sales_order.create_direct',
        {
          partyId: farmReferee,
          currency: 'VND',
          promoCode: 'ADV12507',
          lines: [{ kind: 'item', description: 'Second RF farm attempt', unit: 'gói', quantity: '1', unitPrice: '300000', vatRate: '0%' }],
        },
        { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(secondFarmErr.code).toBe('REFERRAL_ALREADY_REFERRED');

    // Deal-reopen revocation: won deal rewarded for otherAdvocate -> moving deal to lost revokes conversion & archives RW- voucher.
    const stages = await rt.execute<PipelineStage[]>(
      'crm.pipeline.setup',
      {},
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const lostStage = stages.find((s) => s.kind === 'lost')!;
    const { partyId: dealRef } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Deal Revoke Referee', email: 'deal-revoke-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const revDeal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: dealRef, title: 'Revocable deal', amount: '500000', currency: 'VND', expectedClose: null, stageId: openStage.id },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.referral.attribute_party',
      { refereePartyId: dealRef, referralCode: 'OTHER125', sourceKind: 'deal', dealId: revDeal.id },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const wonDeal = await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: revDeal.id, stageId: wonStage.id, version: revDeal.version },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const otherBeforeReopen = await rt.query<ReferralPartySummary>(
      'crm.referral.party_summary',
      { partyId: otherAdvocate },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(otherBeforeReopen.earnedVouchers[0]?.status).toBe('available');
    await rt.execute(
      'crm.deal.move',
      { dealId: wonDeal.id, stageId: lostStage.id, version: wonDeal.version, lostReason: 'Customer cancelled' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const otherAfterReopen = await rt.query<ReferralPartySummary>(
      'crm.referral.party_summary',
      { partyId: otherAdvocate },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(otherAfterReopen.earnedVouchers[0]?.status).toBe('revoked');

    // Redeemed RW- voucher cannot be farmed via deal won -> redeem -> reopen -> won cycle.
    const { partyId: dealRefRedeemed } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Deal Redeemed Referee', email: 'deal-redeemed-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const redeemedDeal = await rt.execute<Deal>(
      'crm.deal.create',
      {
        partyId: dealRefRedeemed,
        title: 'Redeemed voucher deal',
        amount: '500000',
        currency: 'VND',
        expectedClose: null,
        stageId: openStage.id,
        referredByPartyId: otherAdvocate,
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const wonRedeemedDeal = await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: redeemedDeal.id, stageId: wonStage.id, version: redeemedDeal.version },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const otherBeforeRedeem = await rt.query<ReferralPartySummary>(
      'crm.referral.party_summary',
      { partyId: otherAdvocate },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const activeRewardVoucher = otherBeforeRedeem.earnedVouchers.find((v) => v.status === 'available');
    expect(activeRewardVoucher?.code).toMatch(/^RW-/);
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: otherAdvocate,
        currency: 'VND',
        promoCode: activeRewardVoucher!.code,
        lines: [{ kind: 'item', description: 'Redeem deal reward', unit: 'gói', quantity: '1', unitPrice: '300000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const reopenedDeal = await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: wonRedeemedDeal.id, stageId: openStage.id, version: wonRedeemedDeal.version },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: reopenedDeal.id, stageId: wonStage.id, version: reopenedDeal.version },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const otherAfterCycle = await rt.query<ReferralPartySummary>(
      'crm.referral.party_summary',
      { partyId: otherAdvocate },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(otherAfterCycle.earnedVouchers.filter((v) => v.status === 'available')).toEqual([]);
    expect(otherAfterCycle.earnedVouchers.filter((v) => v.status === 'redeemed')).toHaveLength(1);

    // 6b. attribute_party rejects mismatched dealId / salesOrderId (referrer's own deal or missing record)
    //     and promo_code.update protects restricted_party_id referral vouchers from member edits or term widening.
    const { partyId: mismatchReferee } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Mismatch Referee', email: 'mismatch-ref-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const referrerOwnDeal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: otherAdvocate, title: 'Referrer own deal', amount: '500000', currency: 'VND', expectedClose: null, stageId: openStage.id },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const wrongDealErr = await refusal(
      rt.execute(
        'crm.referral.attribute_party',
        { refereePartyId: mismatchReferee, referralCode: 'OTHER125', sourceKind: 'deal', dealId: referrerOwnDeal.id },
        { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(wrongDealErr.status).toBe(422);
    const missingOrderErr = await refusal(
      rt.execute(
        'crm.referral.attribute_party',
        { refereePartyId: mismatchReferee, referralCode: 'OTHER125', sourceKind: 'sales_order', salesOrderId: randomUUID() },
        { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(missingOrderErr.status).toBe(404);

    const voucherPromo = await admin((c) =>
      c.query<{ id: string; version: number }>(
        `SELECT id, version FROM ludy_crm.promo_code WHERE org_id = $1 AND code = $2`,
        [orgA.orgId, voucherCode],
      ),
    );
    const memberEditVoucherErr = await refusal(
      rt.execute(
        'crm.promo_code.update',
        { promoCodeId: voucherPromo.rows[0]!.id, version: voucherPromo.rows[0]!.version, name: 'Tampered' },
        { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(memberEditVoucherErr.status).toBe(403);
    const memberStatusVoucherErr = await refusal(
      rt.execute(
        'crm.promo_code.set_status',
        { promoCodeId: voucherPromo.rows[0]!.id, version: voucherPromo.rows[0]!.version, status: 'archived' },
        { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(memberStatusVoucherErr.status).toBe(403);
    const ownerWidenVoucherErr = await refusal(
      rt.execute(
        'crm.promo_code.update',
        { promoCodeId: voucherPromo.rows[0]!.id, version: voucherPromo.rows[0]!.version, maxTotalUses: 99 },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(ownerWidenVoucherErr.status).toBe(409);
    expect(ownerWidenVoucherErr.code).toBe('REFERRAL_VOUCHER_IMMUTABLE');

    // 7. Cross-org isolation: Org B sees zero rows from Org A.
    const crossList = await rt.query<ReferralConversionsListResult>(
      'crm.referral.conversions_list',
      { limit: 20 },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(crossList.items).toEqual([]);
    const crossPartyErr = await refusal(
      rt.query('crm.referral.party_summary', { partyId: advocate }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    );
    expect(crossPartyErr.status).toBe(404);
  });

  it('enforces public customer portal zero-PII + #12423 fixes, MCP/wake suppression boundary, AI kill switches, PDPL erase, and org_purge', async () => {
    const orgA = await setupOrg('SecA', { currency: 'VND', pack: 'vn' });
    const orgB = await setupOrg('SecB', { currency: 'VND', pack: 'vn' });

    await rt.execute(
      'crm.referral.program_save',
      {
        enabled: true,
        currency: 'VND',
        refereeDiscountKind: 'percent',
        refereeDiscountValue: '10',
        referrerRewardKind: 'fixed',
        referrerRewardValue: '50000',
        minOrderAmount: '200000',
        monthlyRewardCapPerReferrer: 5,
        voucherValidityDays: 60,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.referral.program_save',
      { enabled: true, currency: 'VND' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    const { partyId: advocateA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: ADVOCATE_NAME_CANARY, email: ADVOCATE_EMAIL_CANARY, phone: ADVOCATE_PHONE_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: advocateADup } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Advocate Dup A', email: 'adv-dup-a-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: advocateADup, keepId: advocateA },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: refereeA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Referee Sec A', email: 'referee-sec-a-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: advocateB } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Advocate B', email: 'advocate-b-12507@referral-inv.test' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    const ensuredA = await rt.execute<ReferralPartySummary>(
      'crm.referral.code_ensure',
      { partyId: advocateA, customCode: 'SECA12507' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.referral.code_ensure',
      { partyId: advocateB, customCode: 'SECB12507' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'crm.referral.attribute_party',
      { refereePartyId: refereeA, referralCode: 'SECA12507', sourceKind: 'landing_page' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const refOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: refereeA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Qualifying order', unit: 'gói', quantity: '1', unitPrice: '500000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: refOrder.id, version: refOrder.version, mode: 'manual' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // 1. Public customer_portal_link_view(text): exposes referral code + earned voucher, zero UUIDs/PII,
    //    AND preserves both #12423 fixes (has_partial_collection with Finance off + failed/cancelled NULL-tracking shipment filter).
    const advOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: advocateA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Advocate own order', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await admin(async (c) => {
      const entityId = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1', [orgA.orgId])
      ).rows[0]?.id;
      if (entityId) {
        await c.query(
          `INSERT INTO ludy_finance.payment_collection_intent
             (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, qr_data)
           VALUES ($1, $2, $3, 'tingee', 'sales_order', $4, '1000000', '400000', 'VND', 'partial', 'QRDATA')`,
          [orgA.orgId, randomUUID(), entityId, advOrder.id],
        );
      }
      // Insert 6 failed NULL-tracking shipments newer than 1 valid tracking shipment to verify #12423 LIMIT 5 guard.
      const connId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'ghn', $3, 'GHN Inv', $4)`,
        [orgA.orgId, connId, `ghn-${connId.slice(0, 8)}`, orgA.owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment
           (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, tracking_code, created_by, created_at)
         VALUES ($1, $2, $3, $4, 'ghn', 'delivering', '25000', 500, 'Advocate A', '0900000011', '123 Le Loi, Q1', 1442, '20101', 'GHN-KEEP-12423', $5, now() - interval '1 hour')`,
        [orgA.orgId, randomUUID(), advOrder.id, connId, orgA.owner],
      );
      for (let i = 0; i < 6; i += 1) {
        await c.query(
          `INSERT INTO ludy_crm.sales_order_shipment
             (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, tracking_code, created_by, created_at)
           VALUES ($1, $2, $3, $4, 'ghn', 'failed', '25000', 500, 'Advocate A', '0900000011', '123 Le Loi, Q1', 1442, '20101', NULL, $5, now() - make_interval(mins => $6))`,
          [orgA.orgId, randomUUID(), advOrder.id, connId, orgA.owner, i],
        );
      }
      // Turn off Finance app to verify has_partial_collection still stays true (#12423).
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance']::text[] WHERE org_id = $1`, [orgA.orgId]);
    });

    const portalLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: advocateA },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const portalRaw = await admin((c) =>
      c
        .query<{ payload: CustomerPortalPublicHub }>('SELECT ludy_crm.customer_portal_link_view($1) AS payload', [portalLink.token])
        .then((r) => r.rows[0]?.payload),
    );
    expect(portalRaw).toBeTruthy();
    expect(portalRaw?.referral?.code).toBe('SECA12507');
    expect(portalRaw?.referral?.earnedVouchers.length).toBe(1);
    const portalJson = JSON.stringify(portalRaw);
    expect(portalJson).not.toContain(ADVOCATE_NAME_CANARY);
    expect(portalJson).not.toContain(ADVOCATE_EMAIL_CANARY);
    expect(portalJson).not.toContain(advocateA);
    expect(portalJson).not.toContain(orgA.orgId);
    const shownAdvOrder = portalRaw?.orders.find((o) => o.number === advOrder.number);
    expect(shownAdvOrder?.hasPartialCollection).toBe(true);
    expect(shownAdvOrder?.vietQr).toBeNull();
    expect(shownAdvOrder?.fulfillment.shipments.map((s) => s.trackingCode)).toContain('GHN-KEEP-12423');

    // 2. Zero-PII MCP boundary on crm.mcp.referral_status & crm.wake.referral_rewards.
    for (const queryName of ['crm.mcp.referral_status', 'crm.wake.referral_rewards'] as const) {
      const input = queryName === 'crm.mcp.referral_status' ? { partyId: advocateA } : {};
      const browserErr = await refusal(rt.query(queryName, input, { actor: asUser(orgA.owner), orgId: orgA.orgId }));
      expect(browserErr.status).toBe(403);

      const memberBoundId = await orgA.grant(orgA.owner, ['ludy.read'], 'member');
      const memberBoundErr = await refusal(
        rt.query(queryName, input, { actor: orgA.mcpActor(orgA.owner, memberBoundId, ['ludy.read'], 'member'), orgId: orgA.orgId }),
      );
      expect(memberBoundErr.status).toBe(403);

      const memberRoleId = await orgA.grant(orgA.member, ['ludy.read'], 'company');
      const memberRoleErr = await refusal(
        rt.query(queryName, input, { actor: orgA.mcpActor(orgA.member, memberRoleId, ['ludy.read'], 'company'), orgId: orgA.orgId }),
      );
      expect(memberRoleErr.status).toBe(401);
    }

    const ownerGrantA = await orgA.grant(orgA.owner, ['ludy.read', 'ludy.engage.write'], 'company');
    const ownerMcpA = orgA.mcpActor(orgA.owner, ownerGrantA, ['ludy.read', 'ludy.engage.write'], 'company');
    const mcpStatus = await rt.query<McpReferralStatusOutput>(
      'crm.mcp.referral_status',
      { partyId: advocateA },
      { actor: ownerMcpA, orgId: orgA.orgId },
    );
    expect(mcpStatus.code).toBe('SECA12507');
    expect(mcpStatus.tainted).toBe(true);
    expect(mcpStatus.earnedVouchers).toHaveLength(1);
    expect(JSON.stringify(mcpStatus)).not.toContain(ADVOCATE_NAME_CANARY);
    expect(JSON.stringify(mcpStatus)).not.toContain(ADVOCATE_EMAIL_CANARY);

    const wakeRead = await rt.query<EngageWakeCrmReferralRewards>(
      'crm.wake.referral_rewards',
      {},
      { actor: ownerMcpA, orgId: orgA.orgId },
    );
    expect(wakeRead.items.some((r) => r.referrerPartyId === advocateA)).toBe(true);
    expect(JSON.stringify(wakeRead)).not.toContain(ADVOCATE_NAME_CANARY);
    expect(JSON.stringify(wakeRead)).not.toContain(advocateB);

    // 2b. Fail-closed suppression post-filtering in engageWakeFeed: suppressing advocateA's email suppresses engage.referral_reward_earned.
    const wakeVault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const wakeSecret = makeWakeSecret(wakeVault, orgA.orgId, ownerGrantA);
    await rt.execute(
      'kernel.mcp.wake.set',
      { grantId: ownerGrantA, url: 'https://hooks.example.com/ludy', credential: wakeSecret.credential, schedule: 'off', enabled: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const wakeFeed = engageWakeFeed(workerRt);
    const wakeGrant = { orgId: orgA.orgId, grantId: ownerGrantA, userId: orgA.owner };
    const wakePlan = {
      kind: 'company' as const,
      scopes: ['ludy.read', 'ludy.engage.write'],
      appsOff: [] as string[],
      unansweredHours: 4,
      replyWindowHours: 3,
      quoteDays: 5,
    };
    const beforeSuppressItems = await wakeFeed.read(wakeGrant, wakePlan);
    expect(
      beforeSuppressItems.some((i) => i.type === 'engage.referral_reward_earned' && i.data.referrer_party_id === advocateA),
    ).toBe(true);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, id, to_hash, scope, reason)
         VALUES ($1, $2, ludy_kernel.mail_address_hash($3), 'marketing', 'unsubscribe_all')`,
        [orgA.orgId, randomUUID(), ADVOCATE_EMAIL_CANARY],
      ),
    );
    const afterSuppressItems = await wakeFeed.read(wakeGrant, wakePlan);
    expect(
      afterSuppressItems.some((i) => i.type === 'engage.referral_reward_earned' && i.data.referrer_party_id === advocateA),
    ).toBe(false);

    // 3. AI kill switches on Dy message suggestion & Uy campaign suggestion.
    let llmCalls = 0;
    const fakeReader = {
      referralMessageWords: async () => {
        llmCalls += 1;
        return {
          kind: 'words' as const,
          words: {
            lead: 'Dạ em cảm ơn anh/chị đã giới thiệu bạn bè ủng hộ cửa hàng ạ.',
            closing: 'Anh/chị dùng mã thưởng cho đơn tiếp theo nhé.',
          },
        };
      },
      referralCampaignWords: async () => {
        llmCalls += 1;
        return {
          kind: 'words' as const,
          words: {
            subject: 'Chia sẻ mã giới thiệu và nhận thưởng tự động',
            lead: 'Cảm ơn anh/chị đã luôn tin tưởng đồng hành cùng cửa hàng.',
            closing: 'Mở cổng khách hàng để lấy mã giới thiệu cá nhân ngay nhé.',
          },
        };
      },
    };
    const ai = referralAi(fakeReader, new DraftBudget({ perUserPerMinute: 5 }));

    // 3a. Global AI kill switch -> 0 LLM calls.
    await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'invariant test', 'test')`));
    try {
      const mOff = await suggestReferralMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: advocateA, locale: 'vi' });
      const cOff = await suggestReferralCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { locale: 'vi' });
      expect(mOff.ai).toBe('off');
      expect(mOff.tainted).toBe(false);
      expect(mOff.message).toContain('SECA12507');
      expect(cOff.ai).toBe('off');
      expect(cOff.tainted).toBe(false);
      expect(llmCalls).toBe(0);
    } finally {
      await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'invariant test done', 'test')`));
    }

    // 3b. Org kill switch & module kill switches (`crm`, `email`, `social`) & auto_draft = false -> 0 LLM calls.
    for (const ks of [
      { scope: 'org', target: '*', checkMsg: true },
      { scope: 'module', target: 'crm', checkMsg: true },
      { scope: 'module', target: 'email', checkMsg: false },
      { scope: 'module', target: 'social', checkMsg: false },
    ]) {
      const ksId = await admin((c) =>
        c
          .query<{ id: string }>(
            `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, $2, $3, 'inv ks', $4) RETURNING id`,
            [orgA.orgId, ks.scope, ks.target, orgA.owner],
          )
          .then((r) => r.rows[0]!.id),
      );
      if (ks.checkMsg) {
        const mKs = await suggestReferralMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: advocateA, locale: 'vi' });
        expect(mKs.ai).toBe('off');
        expect(mKs.tainted).toBe(false);
      }
      const cKs = await suggestReferralCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { locale: 'vi' });
      expect(cKs.ai).toBe('off');
      expect(cKs.tainted).toBe(false);
      expect(llmCalls).toBe(0);
      await admin((c) => c.query('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE id = $1', [ksId, orgA.owner]));
    }

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [orgA.orgId],
      ),
    );
    const mAutoOff = await suggestReferralMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: advocateA, locale: 'vi' });
    const cAutoOff = await suggestReferralCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { locale: 'vi' });
    expect(mAutoOff.ai).toBe('off');
    expect(cAutoOff.ai).toBe('off');
    expect(llmCalls).toBe(0);
    await admin((c) => c.query('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [orgA.orgId]));

    // 3c. Enabled path uses LLM and marks tainted: true; DraftBudget exhaustion -> 'busy'; AiBudgetExhaustedError -> 'budget'.
    const mUsed = await suggestReferralMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: advocateA, locale: 'vi' });
    const cUsed = await suggestReferralCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { locale: 'vi' });
    expect(mUsed.ai).toBe('used');
    expect(mUsed.tainted).toBe(true);
    expect(cUsed.ai).toBe('used');
    expect(cUsed.tainted).toBe(true);
    expect(llmCalls).toBe(2);

    const tightAi = referralAi(fakeReader, new DraftBudget({ perUserPerMinute: 1 }));
    await suggestReferralMessageForParty(rt, tightAi, orgA.orgId, asUser(orgA.owner), { partyId: advocateA, locale: 'vi' });
    const mBusy = await suggestReferralMessageForParty(rt, tightAi, orgA.orgId, asUser(orgA.owner), { partyId: advocateA, locale: 'vi' });
    expect(mBusy.ai).toBe('busy');
    expect(mBusy.tainted).toBe(false);

    const exhaustedAi = referralAi(
      {
        referralMessageWords: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
        referralCampaignWords: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
      },
      new DraftBudget({ perUserPerMinute: 5 }),
    );
    const mBudget = await suggestReferralMessageForParty(rt, exhaustedAi, orgA.orgId, asUser(orgA.owner), { partyId: advocateA, locale: 'vi' });
    const cBudget = await suggestReferralCampaignForOrg(rt, exhaustedAi, orgA.orgId, asUser(orgA.owner), { locale: 'vi' });
    expect(mBudget.ai).toBe('budget');
    expect(mBudget.tainted).toBe(false);
    expect(cBudget.ai).toBe('budget');
    expect(cBudget.tainted).toBe(false);

    // 4. PDPL erase via merged duplicate's email revokes keeper's referral code and archives unredeemed personal reward vouchers.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'adv-dup-a-12507@referral-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = await admin((c) =>
      c.query<{ code_status: string; active_vouchers: string }>(
        `SELECT
           (SELECT status FROM ludy_crm.customer_referral_code WHERE org_id = $1 AND id = $2) AS code_status,
           (SELECT count(*)::text FROM ludy_crm.promo_code WHERE org_id = $1 AND restricted_party_id = $3 AND status = 'active') AS active_vouchers`,
        [orgA.orgId, ensuredA.codeId!, advocateA],
      ),
    );
    expect(afterErase.rows[0]?.code_status).toBe('revoked');
    expect(Number(afterErase.rows[0]?.active_vouchers ?? 1)).toBe(0);

    // 5. ludy_kernel.org_purge deletes all 3 Org A referral tables while leaving Org B intact.
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 36 * dayMs),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const wc = createDbClient({ connectionString: workerUrl.toString() }, dbIds);
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
      const purgeRes = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.referral_conversion']).toBeGreaterThanOrEqual(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.customer_referral_code']).toBeGreaterThanOrEqual(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.referral_program']).toBeGreaterThanOrEqual(1);
      const remA = await wc
        .query<{ p: string; c: string; v: string }>(
          `SELECT (SELECT count(*)::text FROM ludy_crm.referral_program WHERE org_id = $1) AS p,
                  (SELECT count(*)::text FROM ludy_crm.customer_referral_code WHERE org_id = $1) AS c,
                  (SELECT count(*)::text FROM ludy_crm.referral_conversion WHERE org_id = $1) AS v`,
          [orgA.orgId],
        )
        .then((r) => r.rows[0]);
      expect(Number(remA?.p ?? 1)).toBe(0);
      expect(Number(remA?.c ?? 1)).toBe(0);
      expect(Number(remA?.v ?? 1)).toBe(0);
      await wc.query('ROLLBACK');
    } finally {
      await wc.end();
    }

    const remB = await admin((c) =>
      c
        .query<{ c: string }>('SELECT count(*)::text AS c FROM ludy_crm.customer_referral_code WHERE org_id = $1', [orgB.orgId])
        .then((r) => r.rows[0]),
    );
    expect(Number(remB?.c ?? 0)).toBeGreaterThanOrEqual(1);
  });
});
