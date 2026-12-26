// SPDX-License-Identifier: AGPL-3.0-only
// GHN shipment tracking end-to-end DB tests (#8176):
// - Bounded tracking poll progression (created -> picking -> delivering -> delivery_failed -> delivered) with timestamped status_history,
//   NUMERIC actual_fee_vnd & cod_collected_vnd returned as decimal strings, and stopping once a final status is reached.
// - HTTP 429 Retry-After backoff sets next_poll_after and skips polling until due.
// - Home "Hom nay" shows crm.shipmentsDeliveryFailed and crm.shipmentsDeliveredUnmarked scoped by role, clearing once delivered lines are marked.
// - Engage wake events (engage.shipment_update once per shipment per status, engage.order_unshipped once per order > 24h) fire idempotently.
// - MCP proposal twins crm.sales_order.deliver_approved and crm.sales_order.cancel_approved stay pending until human MFA approval,
//   and deliver_approved records delivery ONLY (zero stock moves, zero COD postings per ADR-0050 point 4).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GhnOrderDetailResult, ShippingCarrierAdapter } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type McpOrderShipment, type OrderShipmentView, type TodayItem } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { sweepShipmentTracking } from '../src/crm-worker.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { runWakeSweep } from '../src/mcp-wake-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.crm.shipping.track' };

suite('GHN shipment tracking and Dy notice (#8176)', () => {
  const dbName = `ludy_test_crm_ghn_track_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 60_000);

  async function setupOrg(label: string) {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: `owner-${label}-${randomUUID()}`, email: `owner-${label}@track.test`, name: `Owner ${label}` });
    const member = await upsertIdentity(db, { issuer: 'test', subject: `member-${label}-${randomUUID()}`, email: `member-${label}@track.test`, name: `Member ${label}` });
    const viewer = await upsertIdentity(db, { issuer: 'test', subject: `viewer-${label}-${randomUUID()}`, email: `viewer-${label}@track.test`, name: `Viewer ${label}` });
    const { orgId } = await createOrg(app, asUser(owner), `Org ${label}`);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`, [orgId, member, viewer]);
    });

    const sealed = vault.seal(`ghn-token-${label}`, { orgId, provider: 'shipping_ghn', externalAccountId: '654321' });
    const { connectionId } = await app.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'shipping_ghn',
        externalAccountId: '654321',
        displayName: 'GHN Shop 654321',
        scopes: ['shipping'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner, true), orgId },
    );
    await app.execute(
      'crm.shipping.ghn_config_set',
      { channelConnectionId: connectionId, shopId: '654321', enabled: true, fromDistrictId: 1442, fromWardCode: '20101' },
      { actor: asUser(owner, true), orgId },
    );

    const stageId = randomUUID();
    const partyId = randomUUID();
    const entityId = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Khach Track')`, [orgId, partyId]);
      await c.query(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgId, stageId]);
      await c.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Cong ty Track', 'branch', $3)`, [orgId, entityId, owner]);
    });

    let seq = 0;
    const makeOrder = async (opts: { dealOwner?: string; confirmedAgoHours?: number } = {}) => {
      seq += 1;
      const dealId = randomUUID();
      const quoteId = randomUUID();
      const orderId = randomUUID();
      const dealOwner = opts.dealOwner ?? owner;
      const confirmedAgoHours = opts.confirmedAgoHours ?? 1;
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, owner_user_id, created_by)
           VALUES ($1, $2, $3, $4, $5, 'A', $6, $7)`,
          [orgId, dealId, partyId, `Deal ${seq}`, stageId, dealOwner, owner],
        );
        await c.query(
          `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', $6, now(), 'link', $7, 500000, 0, 500000)`,
          [orgId, quoteId, dealId, partyId, owner, `BG-2026-000${seq}`, entityId],
        );
        const orderDay = vietnamToday(new Date(Date.now() - 2 * 86_400_000));
        await c.query(
          `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Khach Track', 500000, 0, 500000, $9, now() - ($10 || ' hours')::interval)`,
          [orgId, orderId, quoteId, dealId, partyId, entityId, `DH-2026-000${seq}`, orderDay, owner, String(confirmedAgoHours)],
        );
        await c.query(
          `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
           VALUES ($1, $2, $3, 1, 'item', 'San pham Track', 1, 500000, '0%', 500000, 0)`,
          [orgId, randomUUID(), orderId],
        );
      });
      return { dealId, orderId };
    };

    const makeCreatedShipment = async (orderId: string, trackingCode: string) => {
      const quoted = await app.execute<{ shipmentId: string }>(
        'crm.order.shipment_quote_request',
        {
          orderId,
          codAmountVnd: '500000.00',
          weightGrams: 500,
          recipientName: 'Khach Track',
          recipientPhone: '0901234567',
          recipientAddress: '123 Le Loi',
          toDistrictId: 1450,
          toWardCode: '20804',
        },
        { actor: asUser(owner), orgId },
      );
      await worker.execute(
        'crm.order.shipment_quote_settle',
        { shipmentId: quoted.shipmentId, status: 'quoted', quotedFeeVnd: '30000.00' },
        { actor: SYSTEM, orgId },
      );
      const created = await app.execute<{ shipmentId: string }>(
        'crm.order.shipment_create',
        { orderId, shipmentId: quoted.shipmentId },
        { actor: asUser(owner), orgId },
      );
      await worker.execute(
        'crm.order.shipment_settle',
        { shipmentId: created.shipmentId, status: 'created', trackingCode, carrierOrderId: trackingCode, actualFeeVnd: '30000.00' },
        { actor: SYSTEM, orgId },
      );
      return created.shipmentId;
    };

    const makeGrant = async () => {
      const grantId = randomUUID();
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
           VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.org', ARRAY['ludy.read', 'ludy.engage.write'], $5, now(), now() + interval '30 days', $3, 'company')`,
          [orgId, grantId, owner, `client-${grantId}`, `oauth-${grantId}`],
        );
      });
      const wake = makeWakeSecret(vault, orgId, grantId);
      await app.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.org/dy', credential: wake.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      const actor: UserActor = { type: 'user', userId: owner, aal: 'aal1', mcp: { grantId, clientId: 'dy', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' } };
      return { grantId, actor };
    };

    return { orgId, owner, member, viewer, makeOrder, makeCreatedShipment, makeGrant };
  }

  function mockGhn(responses: Map<string, GhnOrderDetailResult[]>): { adapter: ShippingCarrierAdapter; calls: string[] } {
    const calls: string[] = [];
    const adapter: ShippingCarrierAdapter = {
      carrier: 'ghn',
      quoteFee: async () => ({ kind: 'quoted', quotedFeeVnd: '30000.00', expectedDeliveryAt: null }),
      createShipment: async () => ({ kind: 'created', trackingCode: 'X', carrierOrderId: 'X', actualFeeVnd: '30000.00', expectedDeliveryAt: null }),
      cancelShipment: async () => ({ kind: 'cancelled' }),
      testConnection: async () => ({ status: 'ok' }),
      getOrderDetail: async ({ orderCode }) => {
        calls.push(orderCode);
        const queue = responses.get(orderCode);
        if (!queue || queue.length === 0) return { kind: 'failed', code: 'NO_MOCK' };
        return queue.length > 1 ? (queue.shift() as GhnOrderDetailResult) : (queue[0] as GhnOrderDetailResult);
      },
    };
    return { adapter, calls };
  }

  it('polls GHN status progression, handles 429 backoff, stops on final state, updates Home & wakes, and runs deliver/cancel proposals without stock/COD writes', async () => {
    const o = await setupOrg('e2e');
    const ord1 = await o.makeOrder({ dealOwner: o.owner });
    const ord2 = await o.makeOrder({ dealOwner: o.member });
    const ordUnshipped = await o.makeOrder({ dealOwner: o.owner, confirmedAgoHours: 30 });
    const ship1 = await o.makeCreatedShipment(ord1.orderId, 'GHN-PROG-1');
    const ship2 = await o.makeCreatedShipment(ord2.orderId, 'GHN-429-2');

    const { grantId, actor: dyActor } = await o.makeGrant();
    const today = vietnamToday(new Date());
    const tPicking = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const tFailed = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const tDelivered = new Date(Date.now() - 3_600_000).toISOString();
    const responses = new Map<string, GhnOrderDetailResult[]>([
      [
        'GHN-PROG-1',
        [
          { kind: 'ok', status: 'picking', updatedAt: tPicking, actualFeeVnd: '31000.00', codCollectedVnd: null },
          { kind: 'ok', status: 'delivery_failed', updatedAt: tFailed, actualFeeVnd: '32500.50', codCollectedVnd: '0.00' },
          { kind: 'ok', status: 'delivered', updatedAt: tDelivered, actualFeeVnd: '32500.50', codCollectedVnd: '500000.00' },
        ],
      ],
      [
        'GHN-429-2',
        [
          { kind: 'rate_limited', code: 'GHN_RATE_LIMITED', retryAfterSeconds: 3600 },
        ],
      ],
    ]);
    const ghn = mockGhn(responses);

    // Pass 1: ship1 -> picking, ship2 -> 429 rate limited (backoff 3600s).
    const pass1 = await sweepShipmentTracking({ runtime: worker, workerDb, broker: vault, ghn: ghn.adapter });
    expect(pass1.changed).toBe(1);
    expect(ghn.calls).toEqual(['GHN-PROG-1', 'GHN-429-2']);
    const ship2Row = await admin((c) => c.query<{ poll_backoff_count: number; next_poll_after: Date | null }>(`SELECT poll_backoff_count, next_poll_after FROM ludy_crm.sales_order_shipment WHERE org_id = $1 AND id = $2`, [o.orgId, ship2]));
    expect(ship2Row.rows[0]?.poll_backoff_count).toBe(1);
    expect(ship2Row.rows[0]?.next_poll_after).not.toBeNull();

    // Pass 2: ship2 is skipped due to 429 next_poll_after; ship1 -> delivery_failed.
    ghn.calls.length = 0;
    const pass2 = await sweepShipmentTracking({ runtime: worker, workerDb, broker: vault, ghn: ghn.adapter });
    expect(pass2.changed).toBe(1);
    expect(ghn.calls).toEqual(['GHN-PROG-1']);

    // Home shows 1 failed delivery for owner (and 0 for viewer).
    const homeOwnerFailed = await app.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(homeOwnerFailed.find((i) => i.id === 'shipments-delivery-failed')).toMatchObject({ count: 1, severity: 'warn', title: { key: 'crm.shipmentsDeliveryFailed', params: { count: 1 } } });
    const homeViewer = await app.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.viewer), orgId: o.orgId });
    expect(homeViewer.find((i) => i.id === 'shipments-delivery-failed')).toBeUndefined();

    // Wake sweep fires engage.shipment_update (delivery_failed) and engage.order_unshipped (ordUnshipped), once each.
    const sentJobs: unknown[] = [];
    await admin((c) => c.query(`UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '10 minutes' WHERE org_id = $1 AND grant_id = $2`, [o.orgId, grantId]));
    await runWakeSweep({ runtime: worker, workerDb, send: async (job) => { sentJobs.push(job); }, evaluate: async () => ({ items: [], complete: [] }), feeds: [engageWakeFeed(worker)] });
    const wakes1 = await admin((c) => c.query<{ type: string; body: { data: Record<string, string> } }>(`SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 ORDER BY created_at`, [o.orgId, grantId]));
    expect(wakes1.rows.filter((r) => r.type === 'engage.shipment_update' && r.body.data.status === 'delivery_failed')).toHaveLength(1);
    expect(wakes1.rows.filter((r) => r.type === 'engage.order_unshipped' && r.body.data.order_id === ordUnshipped.orderId)).toHaveLength(1);

    // Repeating sweep with no status change sends zero duplicate wakes.
    await admin((c) => c.query(`UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '10 minutes' WHERE org_id = $1 AND grant_id = $2`, [o.orgId, grantId]));
    await runWakeSweep({ runtime: worker, workerDb, send: async (job) => { sentJobs.push(job); }, evaluate: async () => ({ items: [], complete: [] }), feeds: [engageWakeFeed(worker)] });
    const wakesRepeat = await admin((c) => c.query<{ type: string }>(`SELECT type FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type IN ('engage.shipment_update', 'engage.order_unshipped')`, [o.orgId, grantId]));
    expect(wakesRepeat.rows).toHaveLength(2);

    // Pass 3: ship1 -> delivered (final state).
    ghn.calls.length = 0;
    const pass3 = await sweepShipmentTracking({ runtime: worker, workerDb, broker: vault, ghn: ghn.adapter });
    expect(pass3.changed).toBe(1);
    expect(ghn.calls).toEqual(['GHN-PROG-1']);

    // Pass 4: ship1 is in final status 'delivered' and ship2 is still backed off -> zero GHN calls!
    ghn.calls.length = 0;
    await sweepShipmentTracking({ runtime: worker, workerDb, broker: vault, ghn: ghn.adapter });
    expect(ghn.calls).toEqual([]);

    // Same-day transition to 'delivered' fires a SECOND engage.shipment_update with distinct status key!
    await admin((c) => c.query(`UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '10 minutes' WHERE org_id = $1 AND grant_id = $2`, [o.orgId, grantId]));
    await runWakeSweep({ runtime: worker, workerDb, send: async (job) => { sentJobs.push(job); }, evaluate: async () => ({ items: [], complete: [] }), feeds: [engageWakeFeed(worker)] });
    const wakesDelivered = await admin((c) => c.query<{ type: string; body: { data: Record<string, string> } }>(`SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type = 'engage.shipment_update'`, [o.orgId, grantId]));
    expect(wakesDelivered.rows.map((r) => r.body.data.status).sort()).toEqual(['delivered', 'delivery_failed']);

    // Check order shipments view & MCP read: status_history timestamps and exact decimal-string fees & COD collected.
    const views = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: ord1.orderId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(views[0]).toMatchObject({
      id: ship1,
      status: 'delivered',
      actualFeeVnd: '32500.50',
      codCollectedVnd: '500000.00',
    });
    expect(views[0]?.statusHistory.map((h) => h.status)).toEqual(['picking', 'delivery_failed', 'delivered']);

    const mcpShipments = await app.query<{ shipments: McpOrderShipment[] }>('crm.mcp.order_shipments', { orderId: ord1.orderId }, { actor: dyActor, orgId: o.orgId });
    expect(mcpShipments.shipments[0]).toMatchObject({
      status: 'delivered',
      actualFeeVnd: '32500.50',
      codCollectedVnd: '500000.00',
      trackingCode: 'GHN-PROG-1',
    });
    expect(JSON.stringify(mcpShipments)).not.toContain('0901234567');

    // Home shows 1 delivered-but-unmarked order before approval.
    const homeBeforeDeliver = await app.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(homeBeforeDeliver.find((i) => i.id === 'shipments-delivered-unmarked')).toMatchObject({ count: 1, severity: 'info' });

    // Dy proposes marking ord1 line 1 delivered via crm.sales_order.deliver_approved: stays pending until owner approves with MFA!
    const deliverProp = await app.execute<{ proposalId: string; status: string }>(
      'crm.sales_order.deliver_approved',
      { payload: { orderId: ord1.orderId, lineNo: 1, deliveredOn: today } },
      { actor: dyActor, orgId: o.orgId },
    );
    expect(deliverProp.status).toBe('pending');
    const deliveriesBefore = await admin((c) => c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_crm.sales_order_delivery WHERE org_id = $1 AND order_id = $2`, [o.orgId, ord1.orderId]));
    expect(deliveriesBefore.rows[0]?.n).toBe('0');

    await app.execute('kernel.proposal.approve', { id: deliverProp.proposalId, revision: 1 }, { actor: asUser(o.owner, true), orgId: o.orgId });
    const deliveriesAfter = await admin((c) => c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_crm.sales_order_delivery WHERE org_id = $1 AND order_id = $2`, [o.orgId, ord1.orderId]));
    expect(deliveriesAfter.rows[0]?.n).toBe('1');

    // ADR-0050 point 4 invariant: zero stock moves and zero journal entries created!
    const financeWrites = await admin((c) => c.query<{ moves: string; entries: string }>(
      `SELECT (SELECT count(*)::text FROM ludy_finance.stock_move WHERE org_id = $1) AS moves,
              (SELECT count(*)::text FROM ludy_finance.journal_entry WHERE org_id = $1) AS entries`,
      [o.orgId],
    ));
    expect(financeWrites.rows[0]).toEqual({ moves: '0', entries: '0' });

    // Home clears shipments-delivered-unmarked once delivered line is marked.
    const homeAfterDeliver = await app.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(homeAfterDeliver.find((i) => i.id === 'shipments-delivered-unmarked')).toBeUndefined();

    // Dy proposes cancelling ordUnshipped via crm.sales_order.cancel_approved: stays pending until owner approves with MFA!
    const cancelProp = await app.execute<{ proposalId: string; status: string }>(
      'crm.sales_order.cancel_approved',
      { payload: { orderId: ordUnshipped.orderId, version: 1, reason: 'Khach huy don' } },
      { actor: dyActor, orgId: o.orgId },
    );
    expect(cancelProp.status).toBe('pending');
    await app.execute('kernel.proposal.approve', { id: cancelProp.proposalId, revision: 1 }, { actor: asUser(o.owner, true), orgId: o.orgId });
    const cancelledRow = await admin((c) => c.query<{ status: string }>(`SELECT status FROM ludy_crm.sales_order WHERE org_id = $1 AND id = $2`, [o.orgId, ordUnshipped.orderId]));
    expect(cancelledRow.rows[0]?.status).toBe('cancelled');
  });
});
