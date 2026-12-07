// SPDX-License-Identifier: AGPL-3.0-only
// GHN shipping from a confirmed sales order (#6823) on PostgreSQL 17:
// - Owner (with fresh MFA) configures GHN ShopId bound to a sealed shipping_ghn channel connection.
// - AI off: owner/admin requests a GHN fee quote, settles it, and creates a shipment on a confirmed sales order.
// - AI on: Dy proposes crm.order.shipment_create_approved; a person approves before GHN is called.
// - Worker pre-send kill switch (cfg.enabled = false) returns null from crm.order.shipment_send_read.
// - MCP read crm.mcp.order_shipments returns trackingCode and decimal-string fees with zero tokens or recipient PII.
// - Cross-org RLS isolates shipping_carrier_config and sales_order_shipment cleanly.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { GhnConfigView, McpOrderShipment, OrderShipmentView } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type OrderShipmentWorkerPayload } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.crm.shipping.ghn' };

suite('GHN shipping from a confirmed sales order (#6823)', () => {
  const dbName = `ludy_test_crm_ghn_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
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

  const register = (db: Db) =>
    new Runtime(db, { manifests: TEST_MANIFESTS }).register({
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
    app = register(createDb(appPool));
    worker = register(createDb(workerPool));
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

  async function setupOrgAndOrder(label: string) {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: `owner-${label}-${randomUUID()}`, email: `owner-${label}@test.local`, name: `Owner ${label}` });
    const { orgId } = await createOrg(app, asUser(owner), `Org ${label}`);
    const sealed = vault.seal(`ghn-token-${label}`, { orgId, provider: 'shipping_ghn', externalAccountId: '123456' });
    const { connectionId } = await app.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'shipping_ghn',
        externalAccountId: '123456',
        displayName: 'GHN Shop 123456',
        scopes: ['shipping'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner, true), orgId },
    );

    const stageId = randomUUID();
    const partyId = randomUUID();
    const dealId = randomUUID();
    const entityId = randomUUID();
    const quoteId = randomUUID();
    const orderId = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, created_by) VALUES ($1, $2, 'person', 'Khach A', $3)`, [orgId, partyId, owner]);
      await c.query(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgId, stageId]);
      await c.query(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, $3, 'Don GHN', $4, 'A', $5)`, [orgId, dealId, partyId, stageId, owner]);
      await c.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Cong ty A', 'branch', $3)`, [orgId, entityId, owner]);
      await c.query(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', 'BG-2026-0001', now(), 'link', $6, 500000, 0, 500000)`,
        [orgId, quoteId, dealId, partyId, owner, entityId],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'DH-2026-0001', '2026-12-07', 'Khach A', 500000, 0, 500000, $7)`,
        [orgId, orderId, quoteId, dealId, partyId, entityId, owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
         VALUES ($1, $2, $3, 1, 'item', 'San pham A', 1, 500000, '0%', 500000, 0)`,
        [orgId, randomUUID(), orderId],
      );
    });
    return { orgId, owner, connectionId, orderId };
  }

  it('requires fresh MFA for GHN config, runs AI-off quote and shipment flow, enforces kill switch, and isolates cross-org RLS', async () => {
    const a = await setupOrgAndOrder('a');
    const b = await setupOrgAndOrder('b');

    await expect(
      app.execute('crm.shipping.ghn_config_set', { channelConnectionId: a.connectionId, shopId: '123456', enabled: true }, { actor: asUser(a.owner, false), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const saved = await app.execute<{ id: string; enabled: boolean }>(
      'crm.shipping.ghn_config_set',
      { channelConnectionId: a.connectionId, shopId: '123456', enabled: true, fromDistrictId: 1442, fromWardCode: '20101' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    expect(saved.enabled).toBe(true);

    const cfgA = await app.query<GhnConfigView>('crm.shipping.ghn_config', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(cfgA).toMatchObject({ configured: true, enabled: true, carrier: 'ghn', shopId: '123456' });

    const cfgB = await app.query<GhnConfigView>('crm.shipping.ghn_config', {}, { actor: asUser(b.owner), orgId: b.orgId });
    expect(cfgB.configured).toBe(false);

    // AI-off quote request -> worker settle -> shipment create -> worker settle
    const quotedReq = await app.execute<{ shipmentId: string; status: 'quoting' }>(
      'crm.order.shipment_quote_request',
      {
        orderId: a.orderId,
        weightGrams: 750,
        codAmountVnd: '250000.00',
        recipientName: 'Nguyen Van A',
        recipientPhone: '0901234567',
        recipientAddress: '123 Le Loi, Q1',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(quotedReq.status).toBe('quoting');

    const workerQuotePayload = await worker.query<OrderShipmentWorkerPayload | null>(
      'crm.order.shipment_send_read',
      { shipmentId: quotedReq.shipmentId, expectedStatus: 'quoting' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(workerQuotePayload).toMatchObject({ orderNumber: 'DH-2026-0001', shopId: '123456', weightGrams: 750 });

    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: quotedReq.shipmentId, status: 'quoted', quotedFeeVnd: '32500.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    const created = await app.execute<{ shipmentId: string; status: 'queued'; quotedFeeVnd: string }>(
      'crm.order.shipment_create',
      {
        orderId: a.orderId,
        shipmentId: quotedReq.shipmentId,
        quotedFeeVnd: '32500.00',
        codAmountVnd: '250000.00',
        weightGrams: 750,
        recipientName: 'Nguyen Van A',
        recipientPhone: '0901234567',
        recipientAddress: '123 Le Loi, Q1',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(created).toEqual({ shipmentId: quotedReq.shipmentId, status: 'queued', quotedFeeVnd: '32500.00' });

    await worker.execute(
      'crm.order.shipment_settle',
      { shipmentId: created.shipmentId, status: 'created', trackingCode: 'GHN-TRACK-101', carrierOrderId: 'GHN-TRACK-101', actualFeeVnd: '32500.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    const listA = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: a.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(listA[0]).toMatchObject({ status: 'created', trackingCode: 'GHN-TRACK-101', quotedFeeVnd: '32500.00', actualFeeVnd: '32500.00' });

    // Cross-org RLS: org B cannot see org A's shipments
    const listB = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: a.orderId }, { actor: asUser(b.owner), orgId: b.orgId });
    expect(listB).toEqual([]);

    // MCP read returns trackingCode + decimal fees and NEVER exposes recipient PII or tokens
    const mcpRead = await app.query<{ shipments: McpOrderShipment[] }>('crm.mcp.order_shipments', { orderId: a.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(mcpRead.shipments).toHaveLength(1);
    expect(mcpRead.shipments[0]).toMatchObject({ trackingCode: 'GHN-TRACK-101', quotedFeeVnd: '32500.00', actualFeeVnd: '32500.00' });
    expect(JSON.stringify(mcpRead)).not.toContain('0901234567');
    expect(JSON.stringify(mcpRead)).not.toContain('123 Le Loi');

    // Kill switch: disabling GHN prevents worker from sending any queued shipment
    const queued2 = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_create',
      {
        orderId: a.orderId,
        quotedFeeVnd: '30000.00',
        weightGrams: 500,
        recipientName: 'Nguyen Van B',
        recipientPhone: '0909876543',
        recipientAddress: '456 Hai Ba Trung',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await app.execute('crm.shipping.ghn_config_disable', {}, { actor: asUser(a.owner), orgId: a.orgId });
    const blocked = await worker.query<OrderShipmentWorkerPayload | null>(
      'crm.order.shipment_send_read',
      { shipmentId: queued2.shipmentId, expectedStatus: 'queued' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(blocked).toBeNull();
  });

  it('runs Dy proposal twin crm.order.shipment_create_approved through human MFA approval and rejects rotated channel_connection_id in worker read', async () => {
    const a = await setupOrgAndOrder('prop');
    const db = createDb(appPool);
    const adminUser = await upsertIdentity(db, { issuer: 'test', subject: `admin-prop-${randomUUID()}`, email: `admin-prop@example.test`, name: 'Admin Prop' });
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [a.orgId, adminUser]));

    await app.execute(
      'crm.shipping.ghn_config_set',
      { channelConnectionId: a.connectionId, shopId: '123456', enabled: true, fromDistrictId: 1442, fromWardCode: '20101' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );

    // Admin is refused by crm.shipping.ghn_config_set (owner-only).
    await expect(
      app.execute(
        'crm.shipping.ghn_config_set',
        { channelConnectionId: a.connectionId, shopId: '999999', enabled: true },
        { actor: asUser(adminUser, true), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Dy (MCP company grant with ludy.engage.write) proposes crm.order.shipment_create_approved.
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, 'dy-client', 'Dy', 'dy.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4, now(), now() + interval '30 days', $3, 'company')`,
        [a.orgId, grantId, a.owner, `oauth-${grantId}`],
      ),
    );
    const dyActor: UserActor = {
      type: 'user',
      userId: a.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'dy-client', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };

    const proposed = await app.execute<{ proposalId: string; status: string }>(
      'crm.order.shipment_create_approved',
      {
        payload: {
          orderId: a.orderId,
          quotedFeeVnd: '32500.00',
          codAmountVnd: '100000.00',
          weightGrams: 600,
          recipientName: 'Khach B',
          recipientPhone: '0901234567',
          recipientAddress: '10 Nguyen Hue, Q1',
          toDistrictId: 1450,
          toWardCode: '20804',
        },
      },
      { actor: dyActor, orgId: a.orgId },
    );
    expect(proposed.status).toBe('pending');

    // Admin approves with fresh MFA -> executes crm.order.shipment_create and queues shipment.
    const approved = await app.execute<{ shipmentId: string; status: string; quotedFeeVnd: string }>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: asUser(adminUser, true), orgId: a.orgId },
    );
    expect(approved).toMatchObject({ status: 'queued', quotedFeeVnd: '32500.00' });

    // Worker read returns full payload while cfg.channel_connection_id matches the shipment's connection.
    const workerPayload = await worker.query<OrderShipmentWorkerPayload | null>(
      'crm.order.shipment_send_read',
      { shipmentId: approved.shipmentId, expectedStatus: 'queued' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(workerPayload).toMatchObject({
      shipmentId: approved.shipmentId,
      orderNumber: 'DH-2026-0001',
      shopId: '123456',
      codAmountVnd: '100000.00',
    });

    // Rotating to a new GHN shop/channel_connection_id prevents old queued shipment from pairing old token with new shop_id.
    const sealed2 = vault.seal('ghn-token-rotated', { orgId: a.orgId, provider: 'shipping_ghn', externalAccountId: '654321' });
    const { connectionId: conn2 } = await app.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'shipping_ghn',
        externalAccountId: '654321',
        displayName: 'GHN Shop 654321',
        scopes: ['shipping'],
        expiresAt: null,
        credential: { keyId: sealed2.keyId, envelope: sealed2.envelope.toString('base64') },
      },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    await app.execute(
      'crm.shipping.ghn_config_set',
      { channelConnectionId: conn2, shopId: '654321', enabled: true },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    const mismatchBlocked = await worker.query<OrderShipmentWorkerPayload | null>(
      'crm.order.shipment_send_read',
      { shipmentId: approved.shipmentId, expectedStatus: 'queued' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(mismatchBlocked).toBeNull();
  });
});
