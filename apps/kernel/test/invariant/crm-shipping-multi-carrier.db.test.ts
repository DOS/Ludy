// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for multi-carrier shipping (#12305 Wave E3):
// - Cross-org RLS isolation on `ludy_crm.shipping_carrier_config` and `ludy_crm.sales_order_shipment` across GHN, GHTK, and Viettel Post.
// - `crm.salesOrders.recommendShipment` AI gates:
//   * `viewer` role short-circuits to deterministic fallback without invoking `conversationReader.recommendShipping`.
//   * Global AI kill switch (`ludy_kernel.global_kill_switch_on('ai')`), active org/module `ludy_kernel.kill_switch`,
//     and `ludy_kernel.conversation_setting.auto_draft = false` fall back cleanly to deterministic output without calling AI.
//   * `DraftBudget` exhaustion falls back cleanly to deterministic output without calling AI, while an allowed call invokes AI
//     and releases its budget ticket.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/code under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeShippingRecommendation } from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  shippingCarrierProvider,
  type OrderShipmentView,
  type ShippingCarrierConfigView,
  type ShippingCarrierId,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import type { ConversationReader } from '../../src/conversations-ai.ts';
import { createRpcHandler, type RpcContext } from '../../src/rpc.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.invariant.crm.shipping' };

suite('Multi-carrier shipping cross-org RLS and recommendShipment AI gate invariants (#12305)', () => {
  const dbName = `ludy_test_inv_crm_ship_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  const queryAdmin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function setupOrg(label: string) {
    const db = createDb(pools[0] as pg.Pool);
    const ownerEmail = `owner-${label}-${randomUUID().slice(0, 8)}@ship-inv.test`;
    const viewerEmail = `viewer-${label}-${randomUUID().slice(0, 8)}@ship-inv.test`;
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: ownerEmail, name: `Owner ${label}` });
    const viewer = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: viewerEmail, name: `Viewer ${label}` });
    const { orgId, slug } = await createOrg(app, asUser(owner), `Org ${label}`);
    await queryAdmin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]);

    const connectCarrier = async (carrier: ShippingCarrierId, shopId: string) => {
      const provider = shippingCarrierProvider(carrier);
      const sealed = vault.seal(`${carrier}-secret-${label}`, { orgId, provider, externalAccountId: shopId });
      const { connectionId } = await app.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        {
          provider,
          externalAccountId: shopId,
          displayName: `${carrier.toUpperCase()} ${shopId}`,
          scopes: ['shipping'],
          expiresAt: null,
          credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        },
        { actor: asUser(owner, true), orgId },
      );
      await app.execute(
        'crm.shipping.carrier_config_set',
        {
          carrier,
          channelConnectionId: connectionId,
          shopId,
          enabled: true,
          fromAddress: '10 Nguyen Hue',
          fromProvince: 'TP. Ho Chi Minh',
          fromDistrict: 'Quan 1',
          fromProvinceId: 2,
          fromDistrictId: 1442,
          fromWardCode: '20101',
        },
        { actor: asUser(owner, true), orgId },
      );
      return connectionId;
    };

    const stageId = randomUUID();
    const partyId = randomUUID();
    const entityId = randomUUID();
    await queryAdmin(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Khach Inv')`, [orgId, partyId]);
    await queryAdmin(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgId, stageId]);
    await queryAdmin(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Cong ty Inv', 'branch', $3)`, [orgId, entityId, owner]);

    let seq = 0;
    const makeOrder = async () => {
      seq += 1;
      const dealId = randomUUID();
      const quoteId = randomUUID();
      const orderId = randomUUID();
      await queryAdmin(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, $3, $4, $5, 'A', $6)`, [orgId, dealId, partyId, `Deal ${seq}`, stageId, owner]);
      await queryAdmin(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', $6, now(), 'link', $7, 500000, 0, 500000)`,
        [orgId, quoteId, dealId, partyId, owner, `BG-2026-I${seq}`, entityId],
      );
      await queryAdmin(
        `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-23', 'Khach Inv', 500000, 0, 500000, $8, now())`,
        [orgId, orderId, quoteId, dealId, partyId, entityId, `DH-2026-I${seq}`, owner],
      );
      await queryAdmin(
        `INSERT INTO ludy_crm.sales_order_line (org_id, order_id, line_no, kind, description, quantity, unit, unit_price, amount, vat_rate, vat_amount, total)
         VALUES ($1, $2, 1, 'item', 'Hop qua Tet', 1, 'hop', 500000, 500000, 0, 0, 500000)`,
        [orgId, orderId],
      );
      return orderId;
    };

    return { orgId, slug, owner, ownerEmail, viewer, viewerEmail, connectCarrier, makeOrder };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const roleUrl = (role: 'ludy_app' | 'ludy_worker', password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(role) : role;
      u.password = password;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);

    app = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('enforces cross-org RLS isolation across shipping_carrier_config and sales_order_shipment', async () => {
    const orgA = await setupOrg('rls-a');
    const orgB = await setupOrg('rls-b');

    await orgA.connectCarrier('ghn', '100101');
    await orgA.connectCarrier('ghtk', 'pick-rls-a');
    await orgA.connectCarrier('viettel_post', '200202');
    const orderA = await orgA.makeOrder();

    const quoteA = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: orderA,
        carrier: 'ghtk',
        recipientName: 'Khach Org A',
        recipientPhone: '0901112223',
        recipientAddress: '12 Le Loi',
        toProvince: 'TP. Ho Chi Minh',
        toDistrict: 'Quan 1',
        weightGrams: 500,
        codAmountVnd: '250000.00',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const configsA = await app.query<ShippingCarrierConfigView[]>('crm.shipping.carrier_configs', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const configsB = await app.query<ShippingCarrierConfigView[]>('crm.shipping.carrier_configs', {}, { actor: asUser(orgB.owner), orgId: orgB.orgId });
    expect(configsA.filter((c) => c.enabled).map((c) => c.carrier).sort()).toEqual(['ghn', 'ghtk', 'viettel_post']);
    expect(configsB.every((c) => !c.configured)).toBe(true);

    const shipmentsB = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: orderA }, { actor: asUser(orgB.owner), orgId: orgB.orgId });
    expect(shipmentsB).toEqual([]);

    await expect(
      app.execute('crm.order.shipment_cancel', { orderId: orderA, shipmentId: quoteA.shipmentId }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('enforces viewer short-circuit, AI kill switches, auto_draft, and DraftBudget fallback on recommendShipment', async () => {
    const org = await setupOrg('ai-gate');
    await org.connectCarrier('ghn', '300101');
    await org.connectCarrier('ghtk', 'pick-ai-gate');
    const orderId = await org.makeOrder();

    const compare = await app.execute<{ quotes: Array<{ carrier: ShippingCarrierId; shipmentId: string }> }>(
      'crm.order.shipment_compare_request',
      {
        orderId,
        recipientName: 'Khach AI Gate',
        recipientPhone: '0909888777',
        recipientAddress: '88 Tran Hung Dao',
        toProvince: 'TP. Ho Chi Minh',
        toDistrict: 'Quan 1',
        toDistrictId: 1442,
        toWardCode: '20101',
        weightGrams: 600,
        codAmountVnd: '300000.00',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const ghnId = compare.quotes.find((q) => q.carrier === 'ghn')!.shipmentId;
    const ghtkId = compare.quotes.find((q) => q.carrier === 'ghtk')!.shipmentId;
    await worker.execute('crm.order.shipment_quote_settle', { shipmentId: ghnId, status: 'quoted', quotedFeeVnd: '30000.00' }, { actor: SYSTEM, orgId: org.orgId });
    await worker.execute('crm.order.shipment_quote_settle', { shipmentId: ghtkId, status: 'quoted', quotedFeeVnd: '24000.00' }, { actor: SYSTEM, orgId: org.orgId });

    let aiCalls = 0;
    const stubReader: ConversationReader = {
      intents: async () => [],
      rank: async () => [],
      rankCompanies: async () => [],
      recommendShipping: async (candidates) => {
        aiCalls += 1;
        return {
          recommendation: computeShippingRecommendation(candidates),
          rationale: 'GHTK tiết kiệm 6.000đ so với GHN; bạn duyệt trước khi tạo vận đơn.',
          aiUsed: true,
          tainted: true,
        };
      },
    };
    const drafts = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const handler = createRpcHandler(
      app,
      undefined,
      undefined,
      undefined,
      undefined,
      drafts,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      stubReader,
    );

    const callRecommend = async (userId: string, email: string) => {
      const ctx: RpcContext = {
        user: { userId, email, name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null },
        orgSlug: org.slug,
      };
      const req = new Request('http://localhost/api/rpc/crm/salesOrders/recommendShipment', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: { orderId } }),
      });
      const res = await handler.handle(req, { prefix: '/api/rpc', context: ctx });
      expect(res.matched).toBe(true);
      expect(res.response?.status).toBe(200);
      const body = (await res.response?.json()) as {
        json: { recommendedCarrier: string | null; savingsVnd: string; aiUsed: boolean; tainted: boolean; rationale: string };
      };
      return body.json;
    };

    // 1. Viewer role short-circuits before AI and never consumes DraftBudget.
    const viewerRes = await callRecommend(org.viewer, org.viewerEmail);
    expect(viewerRes).toMatchObject({ recommendedCarrier: 'ghtk', savingsVnd: '6000.00', aiUsed: false, tainted: false });
    expect(aiCalls).toBe(0);

    // 2. Global AI kill switch pauses AI and falls back deterministically.
    await queryAdmin(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'invariant test', 'test')`);
    try {
      const globalPaused = await callRecommend(org.owner, org.ownerEmail);
      expect(globalPaused).toMatchObject({ recommendedCarrier: 'ghtk', aiUsed: false, tainted: false });
      expect(aiCalls).toBe(0);
    } finally {
      await queryAdmin(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'invariant test done', 'test')`);
    }

    // 3. Org-level kill switch pauses AI and falls back deterministically.
    const [orgKill] = await queryAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'org', '*', 'test org pause', $2) RETURNING id`,
      [org.orgId, org.owner],
    );
    try {
      const orgPaused = await callRecommend(org.owner, org.ownerEmail);
      expect(orgPaused).toMatchObject({ recommendedCarrier: 'ghtk', aiUsed: false, tainted: false });
      expect(aiCalls).toBe(0);
    } finally {
      await queryAdmin(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND id = $3`, [org.orgId, org.owner, orgKill!.id]);
    }

    // 4. CRM module kill switch pauses AI and falls back deterministically.
    const [crmKill] = await queryAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'module', 'crm', 'test crm pause', $2) RETURNING id`,
      [org.orgId, org.owner],
    );
    try {
      const crmPaused = await callRecommend(org.owner, org.ownerEmail);
      expect(crmPaused).toMatchObject({ recommendedCarrier: 'ghtk', aiUsed: false, tainted: false });
      expect(aiCalls).toBe(0);
    } finally {
      await queryAdmin(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND id = $3`, [org.orgId, org.owner, crmKill!.id]);
    }

    // 5. conversation_setting.auto_draft = false pauses AI and falls back deterministically.
    await app.execute('kernel.conversation.auto_draft_set', { autoDraft: false }, { actor: asUser(org.owner), orgId: org.orgId });
    try {
      const autoDraftOff = await callRecommend(org.owner, org.ownerEmail);
      expect(autoDraftOff).toMatchObject({ recommendedCarrier: 'ghtk', aiUsed: false, tainted: false });
      expect(aiCalls).toBe(0);
    } finally {
      await app.execute('kernel.conversation.auto_draft_set', { autoDraft: true }, { actor: asUser(org.owner), orgId: org.orgId });
    }

    // 6. Owner call with all gates open invokes AI once; second call hits DraftBudget (1/min) and falls back cleanly.
    const aiRes = await callRecommend(org.owner, org.ownerEmail);
    expect(aiRes).toMatchObject({
      recommendedCarrier: 'ghtk',
      savingsVnd: '6000.00',
      aiUsed: true,
      tainted: true,
      rationale: 'GHTK tiết kiệm 6.000đ so với GHN; bạn duyệt trước khi tạo vận đơn.',
    });
    expect(aiCalls).toBe(1);

    const budgetExhausted = await callRecommend(org.owner, org.ownerEmail);
    expect(budgetExhausted).toMatchObject({ recommendedCarrier: 'ghtk', savingsVnd: '6000.00', aiUsed: false, tainted: false });
    expect(aiCalls).toBe(1);
  });
});
