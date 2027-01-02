// SPDX-License-Identifier: AGPL-3.0-only
// Multi-carrier shipping end-to-end DB tests (#12305 Wave E3) on PostgreSQL 17:
// - Per-carrier config (GHN, GHTK, Viettel Post) with fresh MFA and sealed credentials (cross-org RLS invariants live in test/invariant/crm-shipping-multi-carrier.db.test.ts).
// - Carrier connection test queue flow (carrier_test_request -> carrier_test_read -> carrier_test_record).
// - Parallel multi-carrier quote comparison with partial skip/failure isolation, province-ID destination matching, and deterministic recommendation.
// - Single-live shipment enforcement across carriers + local and live shipment cancellation.
// - Multi-carrier tracking sweep with fair carrier round-robin selection and per-carrier HTTP 429 rate-limit isolation (GHN 429 never blocks GHTK/VTP).
// - Dy MCP multi-carrier quote -> crm.mcp.order_shipments recommendation (zero PII/tokens) -> approval flow.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ShippingCarrierAdapter, ShippingOrderDetailResult } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  shippingCarrierProvider,
  type McpOrderShipment,
  type OrderShipmentCancelResult,
  type OrderShipmentCompareResult,
  type OrderShipmentRecommendationView,
  type OrderShipmentView,
  type ShippingCarrierConfigView,
  type ShippingCarrierId,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { sweepShipmentTracking, sweepStaleOrderShipments } from '../src/crm-worker.ts';
import { processOrderShipmentCreateJob } from '../src/worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.crm.shipping.multi' };

suite('Multi-carrier shipping (GHN, GHTK, Viettel Post) (#12305)', () => {
  const dbName = `ludy_test_crm_ship_multi_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let app: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const register = (db: Db, mcpEntry?: 'worker') =>
    new Runtime(db, { manifests: TEST_MANIFESTS, ...(mcpEntry ? { mcpEntry } : {}) }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: base.toString() });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const roleUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);
    app = register(createDb(appPool));
    worker = register(workerDb, 'worker');
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  async function setupOrg(label: string) {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}@test.local`,
      name: `Owner ${label}`,
    });
    const { orgId } = await createOrg(app, asUser(owner), `Org ${label}`);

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
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Khach Multi')`, [orgId, partyId]);
      await c.query(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgId, stageId]);
      await c.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Cong ty Multi', 'branch', $3)`, [orgId, entityId, owner]);
    });

    let seq = 0;
    const makeOrder = async () => {
      seq += 1;
      const dealId = randomUUID();
      const quoteId = randomUUID();
      const orderId = randomUUID();
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, $3, $4, $5, 'A', $6)`, [orgId, dealId, partyId, `Deal ${seq}`, stageId, owner]);
        await c.query(
          `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', $6, now(), 'link', $7, 500000, 0, 500000)`,
          [orgId, quoteId, dealId, partyId, owner, `BG-2026-M${seq}`, entityId],
        );
        await c.query(
          `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-23', 'Khach Multi', 500000, 0, 500000, $8, now())`,
          [orgId, orderId, quoteId, dealId, partyId, entityId, `DH-2026-M${seq}`, owner],
        );
        await c.query(
          `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
           VALUES ($1, $2, $3, 1, 'item', 'San pham Multi', 1, 500000, '0%', 500000, 0)`,
          [orgId, randomUUID(), orderId],
        );
      });
      return orderId;
    };

    const makeMcpActor = async (): Promise<UserActor> => {
      const grantId = randomUUID();
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
           VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.org', ARRAY['ludy.read', 'ludy.engage.write'], $5, now(), now() + interval '30 days', $3, 'company')`,
          [orgId, grantId, owner, `client-${grantId}`, `oauth-${grantId}`],
        );
      });
      return {
        type: 'user',
        userId: owner,
        aal: 'aal1',
        mcp: { grantId, clientId: 'dy', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
      };
    };

    return { orgId, owner, connectCarrier, makeOrder, makeMcpActor };
  }

  function stubAdapter(carrier: ShippingCarrierId, responses: Map<string, ShippingOrderDetailResult>): ShippingCarrierAdapter {
    return {
      carrier,
      quoteFee: async () => ({ kind: 'quoted', quotedFeeVnd: '25000.00', expectedDeliveryAt: null }),
      createShipment: async () => ({ kind: 'created', trackingCode: `${carrier.toUpperCase()}-1`, carrierOrderId: `${carrier.toUpperCase()}-1`, actualFeeVnd: '25000.00', expectedDeliveryAt: null }),
      cancelShipment: async () => ({ kind: 'cancelled' }),
      testConnection: async () => ({ status: 'ok' }),
      getOrderDetail: async ({ orderCode }) => responses.get(orderCode) ?? { kind: 'failed', code: 'NO_MOCK' },
    };
  }

  it('supports multi-carrier config, connection test, parallel compare, single-live cross-carrier guard, cancel, isolated tracking, and Dy MCP flow', async () => {
    const a = await setupOrg('multi-a');

    await a.connectCarrier('ghn', '123456');
    const ghtkConnId = await a.connectCarrier('ghtk', 'pick-1');
    await a.connectCarrier('viettel_post', '2002');

    // Updating carrier config with omitted optional pickup fields must preserve existing pickup address rather than clobbering it.
    await app.execute(
      'crm.shipping.carrier_config_set',
      { carrier: 'ghtk', channelConnectionId: ghtkConnId, shopId: 'pick-1', enabled: true },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );

    const configsA = await app.query<ShippingCarrierConfigView[]>('crm.shipping.carrier_configs', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(configsA.filter((c) => c.enabled).map((c) => c.carrier).sort()).toEqual(['ghn', 'ghtk', 'viettel_post']);
    expect(configsA.find((c) => c.carrier === 'ghtk')).toMatchObject({ fromProvince: 'TP. Ho Chi Minh', fromDistrict: 'Quan 1' });

    // Carrier connection test flow.
    await app.execute('crm.shipping.carrier_test_request', { carrier: 'ghtk' }, { actor: asUser(a.owner), orgId: a.orgId });
    const testPayload = await worker.query<{ carrier: string; channelConnectionId: string; configVersion: string } | null>(
      'crm.shipping.carrier_test_read',
      { carrier: 'ghtk' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(testPayload?.carrier).toBe('ghtk');
    await worker.execute('crm.shipping.carrier_test_record', { carrier: 'ghtk', configVersion: testPayload!.configVersion, status: 'ok', errorCode: null }, { actor: SYSTEM, orgId: a.orgId });
    const afterTest = await app.query<ShippingCarrierConfigView[]>('crm.shipping.carrier_configs', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(afterTest.find((c) => c.carrier === 'ghtk')?.lastTestStatus).toBe('ok');

    // Rotating the token on the same channelConnectionId must clear stale lastTestStatus.
    await app.execute(
      'crm.shipping.carrier_config_set',
      { carrier: 'ghtk', channelConnectionId: ghtkConnId, shopId: 'pick-1', enabled: true, credentialRotated: true },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    const afterRotate = await app.query<ShippingCarrierConfigView[]>('crm.shipping.carrier_configs', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(afterRotate.find((c) => c.carrier === 'ghtk')?.lastTestStatus).toBeNull();

    // A test that was still running when the config changed must not write its result onto the new config (#12424).
    expect(
      await worker.execute<{ updated: boolean }>(
        'crm.shipping.carrier_test_record',
        { carrier: 'ghtk', configVersion: testPayload!.configVersion, status: 'ok', errorCode: null },
        { actor: SYSTEM, orgId: a.orgId },
      ),
    ).toEqual({ updated: false });
    const afterLateResult = await app.query<ShippingCarrierConfigView[]>('crm.shipping.carrier_configs', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(afterLateResult.find((c) => c.carrier === 'ghtk')?.lastTestStatus).toBeNull();

    // Parallel quote comparison across all 3 enabled carriers.
    const order1 = await a.makeOrder();

    // Conflicting toProvince and toProvinceId (e.g., AI sending Ha Noi with HCM ID 2) must be rejected on both quote and compare paths.
    await expect(
      app.execute(
        'crm.order.shipment_quote_request',
        {
          orderId: order1,
          carrier: 'viettel_post',
          recipientName: 'Nguyen Van Mismatch',
          recipientPhone: '0901234567',
          recipientAddress: '55 Xuan Thuy',
          toProvince: 'Hà Nội',
          toDistrict: 'Quận Cầu Giấy',
          toProvinceId: 2,
          weightGrams: 700,
          codAmountVnd: '500000.00',
        },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      app.execute(
        'crm.order.shipment_compare_request',
        {
          orderId: order1,
          recipientName: 'Nguyen Van Mismatch',
          recipientPhone: '0901234567',
          recipientAddress: '55 Xuan Thuy',
          toProvince: 'Hà Nội',
          toDistrict: 'Quận Cầu Giấy',
          toProvinceId: 2,
          weightGrams: 700,
          codAmountVnd: '500000.00',
        },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    const compared = await app.execute<OrderShipmentCompareResult>(
      'crm.order.shipment_compare_request',
      {
        orderId: order1,
        recipientName: 'Nguyen Van Multi',
        recipientPhone: '0901234567',
        recipientAddress: '55 Xuan Thuy',
        toProvince: 'Ha Noi',
        toDistrict: 'Quan Cau Giay',
        toDistrictId: 1485,
        toWardCode: '1A0607',
        weightGrams: 700,
        codAmountVnd: '500000.00',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(compared.quotes.map((r) => r.carrier).sort()).toEqual(['ghn', 'ghtk', 'viettel_post']);
    expect(compared.skipped).toEqual([]);

    // Settle quotes: GHTK cheapest (24,000), GHN fastest (32,000), Viettel Post failed (isolated).
    const ghnQuoteId = compared.quotes.find((r) => r.carrier === 'ghn')!.shipmentId;
    const ghtkQuoteId = compared.quotes.find((r) => r.carrier === 'ghtk')!.shipmentId;
    const vtpQuoteId = compared.quotes.find((r) => r.carrier === 'viettel_post')!.shipmentId;
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: ghnQuoteId, status: 'quoted', quotedFeeVnd: '32000.00', expectedDeliveryAt: '2026-12-25T09:00:00.000Z' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: ghtkQuoteId, status: 'quoted', quotedFeeVnd: '24000.00', expectedDeliveryAt: '2026-12-27T09:00:00.000Z' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: vtpQuoteId, status: 'failed', errorCode: 'VTP_RATE_LIMITED' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    // Dy MCP read sees enabledCarriers + deterministic recommendation (GHTK, saves 8000.00) with zero PII or tokens.
    const dyActor = await a.makeMcpActor();
    const mcpRead = await app.query<{
      shipments: McpOrderShipment[];
      enabledCarriers: ShippingCarrierId[];
      recommendation: OrderShipmentRecommendationView;
    }>('crm.mcp.order_shipments', { orderId: order1 }, { actor: dyActor, orgId: a.orgId });
    expect(mcpRead.enabledCarriers.sort()).toEqual(['ghn', 'ghtk', 'viettel_post']);
    expect(mcpRead.recommendation.recommendedCarrier).toBe('ghtk');
    expect(mcpRead.recommendation.cheapestCarrier).toBe('ghtk');
    expect(mcpRead.recommendation.fastestCarrier).toBe('ghn');
    expect(mcpRead.recommendation.savingsVnd).toBe('8000.00');
    expect(JSON.stringify(mcpRead)).not.toContain('0901234567');
    expect(JSON.stringify(mcpRead)).not.toContain('ghtk-secret');

    // Dy proposal approval card must show carrier label and full destination (street + district + province) from authoritative DB row.
    const dyProposal = await app.execute<{ proposalId: string; status: string }>(
      'crm.order.shipment_create_approved',
      { payload: { orderId: order1, shipmentId: ghtkQuoteId } },
      { actor: dyActor, orgId: a.orgId },
    );
    expect(dyProposal.status).toBe('pending');
    const inboxDetail = await app.query<{ engage: { about: Array<{ label: string; value: string }> } | null }>(
      'kernel.inbox.get',
      { id: dyProposal.proposalId },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    const aboutByLabel = new Map((inboxDetail.engage?.about ?? []).map((item) => [item.label, item.value]));
    expect(aboutByLabel.get('carrier')).toBe('GHTK');
    expect(aboutByLabel.get('shipmentAddress')).toBe('55 Xuan Thuy, Quan Cau Giay, Ha Noi');

    // Create live GHTK shipment even when full form payload (including GHN toDistrictId/toWardCode) is submitted;
    // attempting to create GHN shipment on same order is blocked by single-live rule.
    await app.execute(
      'crm.order.shipment_create',
      {
        orderId: order1,
        shipmentId: ghtkQuoteId,
        recipientName: 'Nguyen Van Multi',
        recipientPhone: '0901234567',
        recipientAddress: '55 Xuan Thuy',
        toProvince: 'Ha Noi',
        toDistrict: 'Quan Cau Giay',
        toDistrictId: 1485,
        toWardCode: '1A0607',
        weightGrams: 700,
        codAmountVnd: '500000.00',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await expect(
      app.execute('crm.order.shipment_create', { orderId: order1, shipmentId: ghnQuoteId }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'SHIPMENT_ALREADY_LIVE' });

    // Local cancel of quoted GHN row succeeds immediately; live cancel of created GHTK row queues and settles.
    const localCancel = await app.execute<OrderShipmentCancelResult>(
      'crm.order.shipment_cancel',
      { orderId: order1, shipmentId: ghnQuoteId },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(localCancel).toMatchObject({ shipmentId: ghnQuoteId, status: 'cancelled' });

    await worker.execute('crm.order.shipment_claim', { shipmentId: ghtkQuoteId, expectedStatus: 'queued' }, { actor: SYSTEM, orgId: a.orgId });
    await worker.execute(
      'crm.order.shipment_settle',
      { shipmentId: ghtkQuoteId, status: 'created', trackingCode: 'GHTK-LIVE-1', carrierOrderId: 'GHTK-LIVE-1', actualFeeVnd: '24000.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    // Per-carrier rate-limit isolation during tracking sweep: GHN 429 must NOT block GHTK tracking in same org.
    const order2 = await a.makeOrder();
    const ghnQuote2 = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: order2,
        carrier: 'ghn',
        recipientName: 'Khach 2',
        recipientPhone: '0908888888',
        recipientAddress: '10 Le Loi',
        toDistrictId: 1450,
        toWardCode: '20804',
        weightGrams: 500,
        codAmountVnd: '0.00',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute('crm.order.shipment_quote_settle', { shipmentId: ghnQuote2.shipmentId, status: 'quoted', quotedFeeVnd: '30000.00' }, { actor: SYSTEM, orgId: a.orgId });
    await app.execute('crm.order.shipment_create', { orderId: order2, shipmentId: ghnQuote2.shipmentId }, { actor: asUser(a.owner), orgId: a.orgId });
    await worker.execute('crm.order.shipment_claim', { shipmentId: ghnQuote2.shipmentId, expectedStatus: 'queued' }, { actor: SYSTEM, orgId: a.orgId });
    await worker.execute(
      'crm.order.shipment_settle',
      { shipmentId: ghnQuote2.shipmentId, status: 'created', trackingCode: 'GHN-LIVE-2', carrierOrderId: 'GHN-LIVE-2', actualFeeVnd: '30000.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    const sweep = await sweepShipmentTracking({
      runtime: worker,
      workerDb,
      broker: vault,
      carriers: {
        ghn: stubAdapter('ghn', new Map([['GHN-LIVE-2', { kind: 'rate_limited', code: 'GHN_RATE_LIMITED', retryAfterSeconds: 300 }]])),
        ghtk: stubAdapter(
          'ghtk',
          new Map([['GHTK-LIVE-1', { kind: 'ok', status: 'in_transit', updatedAt: new Date().toISOString(), actualFeeVnd: '24000.00', codCollectedVnd: null }]]),
        ),
        viettel_post: stubAdapter('viettel_post', new Map()),
      },
    });
    expect(sweep.polled).toBe(2);
    expect(sweep.changed).toBe(1);

    const order1Rows = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: order1 }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(order1Rows.find((r) => r.id === ghtkQuoteId)?.status).toBe('in_transit');
    // Cancelled and failed quotes must redact toProvince/toDistrict/toProvinceId alongside recipientAddress.
    expect(order1Rows.find((r) => r.id === ghnQuoteId)).toMatchObject({
      recipientAddress: null,
      toProvince: null,
      toDistrict: null,
      toProvinceId: null,
    });
    expect(order1Rows.find((r) => r.id === vtpQuoteId)).toMatchObject({
      recipientAddress: null,
      toProvince: null,
      toDistrict: null,
      toProvinceId: null,
    });

    // Live cancel on created GHN row queues remote cancel; simulate a lost worker job (stale cancel_requested_at),
    // recover via stale sweep, retry cancel, and settle cleanly.
    const liveCancel = await app.execute<OrderShipmentCancelResult>(
      'crm.order.shipment_cancel',
      { orderId: order2, shipmentId: ghnQuote2.shipmentId },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(liveCancel).toMatchObject({ shipmentId: ghnQuote2.shipmentId, status: 'cancel_requested' });

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.sales_order_shipment SET cancel_requested_at = now() - interval '45 minutes' WHERE org_id = $1 AND id = $2`,
        [a.orgId, ghnQuote2.shipmentId],
      );
    });
    const staleSweep = await sweepStaleOrderShipments({ runtime: worker, workerDb });
    expect(staleSweep.settled).toBeGreaterThanOrEqual(1);
    const afterStaleRows = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: order2 }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(afterStaleRows.find((r) => r.id === ghnQuote2.shipmentId)?.cancelRequestedAt).toBeNull();
    expect(afterStaleRows.find((r) => r.id === ghnQuote2.shipmentId)?.errorCode).toBe('STALE_CANCEL');

    // Retry live cancel after stale recovery and settle to cancelled.
    const retryCancel = await app.execute<OrderShipmentCancelResult>(
      'crm.order.shipment_cancel',
      { orderId: order2, shipmentId: ghnQuote2.shipmentId },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(retryCancel).toMatchObject({ shipmentId: ghnQuote2.shipmentId, status: 'cancel_requested' });
    await worker.execute('crm.order.shipment_cancel_settle', { shipmentId: ghnQuote2.shipmentId, outcome: 'cancelled' }, { actor: SYSTEM, orgId: a.orgId });
    const order2Rows = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: order2 }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(order2Rows.find((r) => r.id === ghnQuote2.shipmentId)?.status).toBe('cancelled');
    expect(order2Rows.find((r) => r.id === ghnQuote2.shipmentId)?.cancelRequestedAt).not.toBeNull();

    // Non-GHN (GHTK) delivery_failed status must raise the Today shipment alert flag.
    await worker.execute(
      'crm.order.shipment_track_record',
      { shipmentId: ghtkQuoteId, outcome: 'ok', status: 'delivery_failed', statusAt: new Date().toISOString() },
      { actor: SYSTEM, orgId: a.orgId },
    );
    const todayFlags = await app.query<Array<{ id: string; count?: number }>>(
      'crm.today',
      {},
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(todayFlags.some((f) => f.id === 'shipments-delivery-failed' && f.count === 1)).toBe(true);

    // Updating a carrier's pickup config (same channel_connection_id) after quoting must invalidate that quote at shipment_create.
    const order3 = await a.makeOrder();
    const ghtkQuote3 = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: order3,
        carrier: 'ghtk',
        recipientName: 'Khach 3',
        recipientPhone: '0907777777',
        recipientAddress: '20 Tran Hung Dao',
        toProvince: 'Hà Tĩnh',
        toDistrict: 'TP Hà Tĩnh',
        weightGrams: 500,
        codAmountVnd: '100000.00',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute('crm.order.shipment_quote_settle', { shipmentId: ghtkQuote3.shipmentId, status: 'quoted', quotedFeeVnd: '26000.00' }, { actor: SYSTEM, orgId: a.orgId });
    await new Promise((r) => setTimeout(r, 5));
    await app.execute(
      'crm.shipping.carrier_config_set',
      { carrier: 'ghtk', channelConnectionId: ghtkConnId, shopId: 'pick-2', enabled: true, fromAddress: '99 Hai Ba Trung', fromProvince: 'Hà Nội' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    const updatedGhtk = (
      await app.query<ShippingCarrierConfigView[]>('crm.shipping.carrier_configs', {}, { actor: asUser(a.owner), orgId: a.orgId })
    ).find((c) => c.carrier === 'ghtk');
    expect(updatedGhtk?.fromProvince).toBe('Hà Nội');
    expect(updatedGhtk?.fromProvinceId).toBeNull();
    await expect(
      app.execute(
        'crm.shipping.carrier_config_set',
        { carrier: 'ghtk', channelConnectionId: ghtkConnId, shopId: 'pick-2', enabled: true, fromProvince: 'Hà Nội', fromProvinceId: 2 },
        { actor: asUser(a.owner, true), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      app.execute('crm.order.shipment_create', { orderId: order3, shipmentId: ghtkQuote3.shipmentId }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'SHIPMENT_QUOTE_MISMATCH', status: 409 });

    // Province-ID-only Viettel Post quote for a different province must not combine with an older quote for another province.
    const order4 = await a.makeOrder();
    const ghtkHn = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: order4,
        carrier: 'ghtk',
        recipientName: 'Khach 4',
        recipientPhone: '0908888888',
        recipientAddress: '10 Le Loi',
        toProvince: 'Hà Nội',
        toDistrict: 'Quận 1',
        weightGrams: 500,
        codAmountVnd: '100000.00',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute('crm.order.shipment_quote_settle', { shipmentId: ghtkHn.shipmentId, status: 'quoted', quotedFeeVnd: '19000.00' }, { actor: SYSTEM, orgId: a.orgId });
    await new Promise((r) => setTimeout(r, 5));
    const vtpHcmIdOnly = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: order4,
        carrier: 'viettel_post',
        recipientName: 'Khach 4',
        recipientPhone: '0908888888',
        recipientAddress: '10 Le Loi',
        toDistrict: 'Quận 1',
        toProvinceId: 2,
        weightGrams: 500,
        codAmountVnd: '100000.00',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute('crm.order.shipment_quote_settle', { shipmentId: vtpHcmIdOnly.shipmentId, status: 'quoted', quotedFeeVnd: '29000.00' }, { actor: SYSTEM, orgId: a.orgId });
    const mcpOrder4 = await app.query<{ recommendation: OrderShipmentRecommendationView }>(
      'crm.mcp.order_shipments',
      { orderId: order4 },
      { actor: dyActor, orgId: a.orgId },
    );
    expect(mcpOrder4.recommendation.comparedCount).toBe(1);
    expect(mcpOrder4.recommendation.recommendedCarrier).toBe('viettel_post');
  });

  it('refuses to dispatch a queued shipment after its carrier config changed, and sends only item lines to the carrier (#12424)', async () => {
    const a = await setupOrg('multi-stale');
    const ghtkConnId = await a.connectCarrier('ghtk', 'pick-1');
    const orderId = await a.makeOrder();
    // 50 text notes ahead of a second item: they must neither count as units nor push the item past the 50-line limit.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, amount, vat_amount)
         SELECT $1::uuid, gen_random_uuid(), $2::uuid, n, 'text', 'Ghi chu ' || n, 0, 0 FROM generate_series(2, 51) AS n`,
        [a.orgId, orderId],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
         VALUES ($1, $2, $3, 52, 'item', 'San pham hai', 3, 1000, '0%', 3000, 0)`,
        [a.orgId, randomUUID(), orderId],
      );
    });

    const queueShipment = async (): Promise<string> => {
      const { shipmentId } = await app.execute<{ shipmentId: string }>(
        'crm.order.shipment_quote_request',
        {
          orderId,
          carrier: 'ghtk',
          recipientName: 'Khach Stale',
          recipientPhone: '0901234567',
          recipientAddress: '10 Le Loi',
          toProvince: 'Hà Nội',
          toDistrict: 'Quận Cầu Giấy',
          weightGrams: 800,
          codAmountVnd: '0.00',
        },
        { actor: asUser(a.owner), orgId: a.orgId },
      );
      await worker.execute('crm.order.shipment_quote_settle', { shipmentId, status: 'quoted', quotedFeeVnd: '26000.00' }, { actor: SYSTEM, orgId: a.orgId });
      await app.execute('crm.order.shipment_create', { orderId, shipmentId }, { actor: asUser(a.owner), orgId: a.orgId });
      return shipmentId;
    };
    const claim = (shipmentId: string) =>
      worker.execute<{ claimed: boolean; configChanged?: true; settled?: true }>(
        'crm.order.shipment_claim',
        { shipmentId, expectedStatus: 'queued' },
        { actor: SYSTEM, orgId: a.orgId },
      );

    const staleId = await queueShipment();
    const payload = await worker.query<{ items: Array<{ name: string; quantity: number; weight: number }> } | null>(
      'crm.order.shipment_send_read',
      { shipmentId: staleId, expectedStatus: 'queued' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(payload?.items).toEqual([
      { name: 'San pham Multi', quantity: 1, weight: 200 },
      { name: 'San pham hai', quantity: 3, weight: 200 },
    ]);

    // Same channel connection, new pickup address, saved after the person approved the fee.
    await new Promise((r) => setTimeout(r, 5));
    await app.execute(
      'crm.shipping.carrier_config_set',
      { carrier: 'ghtk', channelConnectionId: ghtkConnId, shopId: 'pick-1', enabled: true, fromAddress: '99 Hai Ba Trung', fromProvince: 'Hà Nội' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    // Refuses and settles atomically in one transaction without a separate shipment_settle call (#12622).
    expect(await claim(staleId)).toEqual({ claimed: false, configChanged: true, settled: true });

    const rows = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(rows.find((r) => r.id === staleId)).toMatchObject({ status: 'failed', errorCode: 'CARRIER_CONFIG_CHANGED', piiRedactedAt: expect.any(String) });
    expect(await claim(staleId)).toEqual({ claimed: false });

    await new Promise((r) => setTimeout(r, 5));
    const freshId = await queueShipment();
    expect(await claim(freshId)).toEqual({ claimed: true });
    expect(await claim(freshId)).toEqual({ claimed: false });
  });

  it('worker refuses dispatch when carrier token rotated without carrier_config_set and settles atomically (#12622)', async () => {
    const a = await setupOrg('multi-rotate');
    await a.connectCarrier('ghtk', 'pick-1');
    const orderId = await a.makeOrder();
    const orderId2 = await a.makeOrder();

    const quote = async (targetOrderId: string) =>
      app.execute<{ shipmentId: string }>(
        'crm.order.shipment_quote_request',
        {
          orderId: targetOrderId,
          carrier: 'ghtk',
          recipientName: 'Khach Rotate',
          recipientPhone: '0901234567',
          recipientAddress: '10 Le Loi',
          toProvince: 'Hà Nội',
          toDistrict: 'Quận Cầu Giấy',
          weightGrams: 800,
          codAmountVnd: '0.00',
        },
        { actor: asUser(a.owner), orgId: a.orgId },
      );

    const queued = await quote(orderId);
    await worker.execute('crm.order.shipment_quote_settle', { shipmentId: queued.shipmentId, status: 'quoted', quotedFeeVnd: '26000.00' }, { actor: SYSTEM, orgId: a.orgId });
    await app.execute('crm.order.shipment_create', { orderId, shipmentId: queued.shipmentId }, { actor: asUser(a.owner), orgId: a.orgId });

    // Use a separate order so the live 'queued' shipment on orderId does not trigger SHIPMENT_ALREADY_LIVE.
    const quotedAfter = await quote(orderId2);
    await worker.execute('crm.order.shipment_quote_settle', { shipmentId: quotedAfter.shipmentId, status: 'quoted', quotedFeeVnd: '26000.00' }, { actor: SYSTEM, orgId: a.orgId });

    // Simulate connectCarrier committing kernel.channel.connect while the following carrier_config_set fails:
    // channel_connection.updated_at moves forward while shipping_carrier_config.updated_at stays unchanged.
    await new Promise((r) => setTimeout(r, 5));
    const provider = shippingCarrierProvider('ghtk');
    const rotatedSeal = vault.seal('ghtk-new-account-token', { orgId: a.orgId, provider, externalAccountId: 'pick-1' });
    await app.execute(
      'kernel.channel.connect',
      {
        provider,
        externalAccountId: 'pick-1',
        displayName: 'GHTK pick-1',
        scopes: ['shipping'],
        expiresAt: null,
        credential: { keyId: rotatedSeal.keyId, envelope: rotatedSeal.envelope.toString('base64') },
      },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );

    // Direct shipment_create on the pre-rotation quote must fail with SHIPMENT_QUOTE_MISMATCH.
    await expect(
      app.execute('crm.order.shipment_create', { orderId: orderId2, shipmentId: quotedAfter.shipmentId }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'SHIPMENT_QUOTE_MISMATCH' });

    // Real worker handler must never call adapter.createShipment and must settle the queued row as CARRIER_CONFIG_CHANGED.
    let createCalls = 0;
    const adapter = {
      createShipment: async () => {
        createCalls += 1;
        return { kind: 'created' as const, trackingCode: 'SHOULD-NOT-RUN', carrierOrderId: null, actualFeeVnd: '26000.00', expectedDeliveryAt: null };
      },
    } as unknown as ShippingCarrierAdapter;
    await processOrderShipmentCreateJob(
      { runtime: worker, broker: vault, shippingCarriers: { ghtk: adapter } },
      { orgId: a.orgId, shipmentId: queued.shipmentId },
    );
    expect(createCalls).toBe(0);

    const rows = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(rows.find((r) => r.id === queued.shipmentId)).toMatchObject({
      status: 'failed',
      errorCode: 'CARRIER_CONFIG_CHANGED',
      piiRedactedAt: expect.any(String),
    });
  });
});
