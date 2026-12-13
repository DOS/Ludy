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
import { sql } from 'kysely';
import { sweepCrmShipmentPii, sweepStaleOrderShipments } from '../src/crm-worker.ts';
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
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Khach A')`, [orgId, partyId]);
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
    return { orgId, owner, connectionId, orderId, partyId, dealId, entityId };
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

    // Reject caller-invented quotedFeeVnd (strict schema refuses it) and refuse field mismatch against GHN's quote (#8195 S3).
    await expect(
      app.execute(
        'crm.order.shipment_create',
        {
          orderId: a.orderId,
          shipmentId: quotedReq.shipmentId,
          quotedFeeVnd: '15000.00',
          weightGrams: 750,
        },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    await expect(
      app.execute(
        'crm.order.shipment_create',
        {
          orderId: a.orderId,
          shipmentId: quotedReq.shipmentId,
          weightGrams: 30_000,
        },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SHIPMENT_QUOTE_MISMATCH', status: 409 });

    await expect(
      app.execute(
        'crm.order.shipment_create',
        {
          orderId: a.orderId,
          shipmentId: quotedReq.shipmentId,
          recipientAddress: '999 Forged Address',
        },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SHIPMENT_QUOTE_MISMATCH', status: 409 });

    const created = await app.execute<{ shipmentId: string; status: 'queued'; quotedFeeVnd: string }>(
      'crm.order.shipment_create',
      {
        orderId: a.orderId,
        shipmentId: quotedReq.shipmentId,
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

    // S4: A second live shipment for the same order is refused by BOTH the command (SHIPMENT_ALREADY_LIVE) AND direct SQL (sales_order_shipment_one_live_uq).
    const extraQuotedId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, quoted_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'quoted', 32500.00, 750, 'Nguyen Van A', '0901234567', '123 Le Loi, Q1', 1450, '20804', now(), $5)`,
        [a.orgId, extraQuotedId, a.orderId, a.connectionId, a.owner],
      ),
    );
    await expect(
      app.execute(
        'crm.order.shipment_create',
        { orderId: a.orderId, shipmentId: extraQuotedId },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SHIPMENT_ALREADY_LIVE', status: 409 });

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'queued', 32500.00, 750, 'Nguyen Van A', '0901234567', '123 Le Loi, Q1', 1450, '20804', $5)`,
          [a.orgId, randomUUID(), a.orderId, a.connectionId, a.owner],
        ),
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'sales_order_shipment_one_live_uq' });

    await worker.execute(
      'crm.order.shipment_settle',
      { shipmentId: created.shipmentId, status: 'created', trackingCode: 'GHN-TRACK-101', carrierOrderId: 'GHN-TRACK-101', actualFeeVnd: '32500.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    const listA = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: a.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(listA.find((s) => s.id === created.shipmentId)).toMatchObject({ status: 'created', trackingCode: 'GHN-TRACK-101', quotedFeeVnd: '32500.00', actualFeeVnd: '32500.00', recipientName: 'Nguyen Van A' });

    // Cross-org RLS: org B cannot see org A's shipments
    const listB = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: a.orderId }, { actor: asUser(b.owner), orgId: b.orgId });
    expect(listB).toEqual([]);

    // MCP read returns trackingCode + decimal fees + quotedAt and NEVER exposes recipient PII or tokens
    const mcpRead = await app.query<{ shipments: McpOrderShipment[] }>('crm.mcp.order_shipments', { orderId: a.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(mcpRead.shipments.find((s) => s.id === created.shipmentId)).toMatchObject({ trackingCode: 'GHN-TRACK-101', quotedFeeVnd: '32500.00', actualFeeVnd: '32500.00' });
    expect(mcpRead.shipments.find((s) => s.id === created.shipmentId)?.quotedAt).toBeTruthy();
    expect(JSON.stringify(mcpRead)).not.toContain('0901234567');
    expect(JSON.stringify(mcpRead)).not.toContain('123 Le Loi');

    // Kill switch on a fresh order: disabling GHN prevents worker from sending any queued shipment
    const a2 = await setupOrgAndOrder('kill');
    await app.execute(
      'crm.shipping.ghn_config_set',
      { channelConnectionId: a2.connectionId, shopId: '123456', enabled: true, fromDistrictId: 1442, fromWardCode: '20101' },
      { actor: asUser(a2.owner, true), orgId: a2.orgId },
    );
    const q2 = await app.execute<{ shipmentId: string; status: 'quoting' }>(
      'crm.order.shipment_quote_request',
      {
        orderId: a2.orderId,
        weightGrams: 500,
        recipientName: 'Nguyen Van B',
        recipientPhone: '0909876543',
        recipientAddress: '456 Hai Ba Trung',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: asUser(a2.owner), orgId: a2.orgId },
    );
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: q2.shipmentId, status: 'quoted', quotedFeeVnd: '30000.00' },
      { actor: SYSTEM, orgId: a2.orgId },
    );
    const queued2 = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_create',
      { orderId: a2.orderId, shipmentId: q2.shipmentId },
      { actor: asUser(a2.owner), orgId: a2.orgId },
    );
    await app.execute('crm.shipping.ghn_config_disable', {}, { actor: asUser(a2.owner), orgId: a2.orgId });
    const blocked = await worker.query<OrderShipmentWorkerPayload | null>(
      'crm.order.shipment_send_read',
      { shipmentId: queued2.shipmentId, expectedStatus: 'queued' },
      { actor: SYSTEM, orgId: a2.orgId },
    );
    expect(blocked).toBeNull();
  });

  it('runs Dy quote -> proposal -> DB-sourced approval card -> human MFA approval, rejects stale quotes, and rejects rotated channel_connection_id (#8195)', async () => {
    const a = await setupOrgAndOrder('prop');
    const db = createDb(appPool);
    const workerDb = createDb(workerPool);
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

    // Dy (MCP company grant with ludy.engage.write) requests a server-side GHN fee quote via crm.mcp.order_shipment_quote (R1 internal, no proposal).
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

    const dyQuote = await app.execute<{ shipmentId: string; status: 'quoting' }>(
      'crm.mcp.order_shipment_quote',
      {
        orderId: a.orderId,
        codAmountVnd: '100000.00',
        weightGrams: 600,
        recipientName: 'Khach B',
        recipientPhone: '0901234567',
        recipientAddress: '10 Nguyen Hue, Q1',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: dyActor, orgId: a.orgId },
    );
    expect(dyQuote.status).toBe('quoting');

    // Worker relay definer picks up the pending 'quoting' row.
    const { rows: pendingQuotes } = await sql<{ org_id: string; shipment_id: string }>`
      SELECT org_id, shipment_id FROM ludy_crm.shipment_quote_pending_list(50)`.execute(workerDb);
    expect(pendingQuotes).toContainEqual({ org_id: a.orgId, shipment_id: dyQuote.shipmentId });

    // Worker rejects malformed 'quoted' settle with missing quotedFeeVnd (#8195).
    await expect(
      worker.execute('crm.order.shipment_quote_settle', { shipmentId: dyQuote.shipmentId, status: 'quoted' }, { actor: SYSTEM, orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // Worker settles GHN's authoritative fee quote.
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: dyQuote.shipmentId, status: 'quoted', quotedFeeVnd: '41200.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    // Stale quote (> 30 min) is refused on create.
    const staleId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, quoted_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'quoted', 32500.00, 600, 'Khach B', '0901234567', '10 Nguyen Hue, Q1', 1450, '20804', now() - interval '35 minutes', $5)`,
        [a.orgId, staleId, a.orderId, a.connectionId, a.owner],
      ),
    );
    await expect(
      app.execute('crm.order.shipment_create', { orderId: a.orderId, shipmentId: staleId }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'SHIPMENT_QUOTE_EXPIRED', status: 409 });

    // Dy proposes crm.order.shipment_create_approved referencing the fresh quoted shipmentId (no quotedFeeVnd allowed).
    const proposed = await app.execute<{ proposalId: string; status: string }>(
      'crm.order.shipment_create_approved',
      {
        payload: {
          orderId: a.orderId,
          shipmentId: dyQuote.shipmentId,
        },
      },
      { actor: dyActor, orgId: a.orgId },
    );
    expect(proposed.status).toBe('pending');

    // Approval card reads GHN's fee + quote timestamp AND authoritative recipient, phone, address, COD, and weight directly from ludy_crm.sales_order_shipment, even for a minimal { orderId, shipmentId } proposal.
    const inboxDetail = await app.query<{ engage: { about: Array<{ label: string; value: string }> } | null }>(
      'kernel.inbox.get',
      { id: proposed.proposalId },
      { actor: asUser(adminUser), orgId: a.orgId },
    );
    const aboutByLabel = new Map((inboxDetail.engage?.about ?? []).map((item) => [item.label, item.value]));
    expect(aboutByLabel.get('quotedFee')).toMatch(/^41200\.00 VND \(\d{4}-\d{2}-\d{2}T/);
    expect(aboutByLabel.get('shipmentRecipient')).toBe('Khach B');
    expect(aboutByLabel.get('shipmentPhone')).toBe('0901234567');
    expect(aboutByLabel.get('shipmentAddress')).toBe('10 Nguyen Hue, Q1');
    expect(aboutByLabel.get('shipmentCod')).toBe('100000.00 VND');
    expect(aboutByLabel.get('shipmentWeight')).toBe('600 g');

    // Admin approves with fresh MFA -> executes crm.order.shipment_create and queues shipment with GHN's 41200.00 fee.
    const approved = await app.execute<{ shipmentId: string; status: string; quotedFeeVnd: string }>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: asUser(adminUser, true), orgId: a.orgId },
    );
    expect(approved).toEqual({ shipmentId: dyQuote.shipmentId, status: 'queued', quotedFeeVnd: '41200.00' });

    // Worker read returns full payload copied from the quoted DB row.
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
      weightGrams: 600,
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

  it('redacts recipient PII on failed, cancelled, and abandoned quoted shipments while preserving created fulfillment records (S6, #8195)', async () => {
    const a = await setupOrgAndOrder('s6');
    const workerDb = createDb(workerPool);
    await app.execute(
      'crm.shipping.ghn_config_set',
      { channelConnectionId: a.connectionId, shopId: '123456', enabled: true, fromDistrictId: 1442, fromWardCode: '20101' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );

    // 1. Quote settled as failed -> recipient PII is redacted immediately on settle.
    const failedQuote = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: a.orderId,
        weightGrams: 400,
        recipientName: 'Failed Quote User',
        recipientPhone: '0901111111',
        recipientAddress: '1 Failed St',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: failedQuote.shipmentId, status: 'failed', errorCode: 'GHN_BAD_WARD' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    // 2. Shipment settled as failed -> recipient PII is redacted immediately on settle, and order is free for a retry shipment.
    const failShipQuote = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: a.orderId,
        weightGrams: 400,
        recipientName: 'Failed Ship User',
        recipientPhone: '0902222222',
        recipientAddress: '2 Failed St',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: failShipQuote.shipmentId, status: 'quoted', quotedFeeVnd: '28000.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    await app.execute(
      'crm.order.shipment_create',
      { orderId: a.orderId, shipmentId: failShipQuote.shipmentId },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute(
      'crm.order.shipment_settle',
      { shipmentId: failShipQuote.shipmentId, status: 'failed', errorCode: 'GHN_REJECTED' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    // 3. Created fulfillment shipment (kept intact) + cancelled shipment (redacted by sweep) + abandoned quoted row > 24h (redacted by sweep) + fresh quoted row (kept).
    const liveQuote = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: a.orderId,
        weightGrams: 500,
        recipientName: 'Created Fulfillment User',
        recipientPhone: '0903333333',
        recipientAddress: '3 Fulfillment St',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: liveQuote.shipmentId, status: 'quoted', quotedFeeVnd: '31000.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    await app.execute(
      'crm.order.shipment_create',
      { orderId: a.orderId, shipmentId: liveQuote.shipmentId },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await worker.execute(
      'crm.order.shipment_settle',
      { shipmentId: liveQuote.shipmentId, status: 'created', trackingCode: 'GHN-KEEP-1', carrierOrderId: 'GHN-KEEP-1', actualFeeVnd: '31000.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );

    const cancelledId = randomUUID();
    const abandonedQuoteId = randomUUID();
    const stuckQuotingId = randomUUID();
    const freshQuoteId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'cancelled', 29000.00, 500, 'Cancelled User', '0904444444', '4 Cancel St', 1450, '20804', $5)`,
        [a.orgId, cancelledId, a.orderId, a.connectionId, a.owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, quoted_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'quoted', 29000.00, 500, 'Abandoned Quote User', '0905555555', '5 Old Quote St', 1450, '20804', now() - interval '30 hours', $5)`,
        [a.orgId, abandonedQuoteId, a.orderId, a.connectionId, a.owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'quoting', 0.00, 500, 'Stuck Quoting User', '0907777777', '7 Stuck St', 1450, '20804', now() - interval '30 hours', $5)`,
        [a.orgId, stuckQuotingId, a.orderId, a.connectionId, a.owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, quoted_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'quoted', 29000.00, 500, 'Fresh Quote User', '0906666666', '6 Fresh Quote St', 1450, '20804', now() - interval '5 minutes', $5)`,
        [a.orgId, freshQuoteId, a.orderId, a.connectionId, a.owner],
      );
    });

    const redactedCount = await sweepCrmShipmentPii({ runtime: worker, workerDb });
    expect(redactedCount).toBe(3);

    const rows = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: a.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    const byId = new Map(rows.map((r) => [r.id, r]));

    for (const id of [failedQuote.shipmentId, failShipQuote.shipmentId, cancelledId, abandonedQuoteId, stuckQuotingId]) {
      const r = byId.get(id);
      expect(r?.recipientName, id).toBeNull();
      expect(r?.recipientPhone, id).toBeNull();
      expect(r?.recipientAddress, id).toBeNull();
      expect(r?.piiRedactedAt, id).toBeTruthy();
    }
    expect(byId.get(stuckQuotingId)?.status).toBe('failed');
    expect(byId.get(stuckQuotingId)?.errorCode).toBe('QUOTE_EXPIRED');
    expect(byId.get(liveQuote.shipmentId)).toMatchObject({
      status: 'created',
      recipientName: 'Created Fulfillment User',
      recipientPhone: '0903333333',
      recipientAddress: '3 Fulfillment St',
      piiRedactedAt: null,
    });
    expect(byId.get(freshQuoteId)).toMatchObject({
      status: 'quoted',
      recipientName: 'Fresh Quote User',
      piiRedactedAt: null,
    });

    // DB CHECK constraint refuses redacting recipient PII on a 'created' fulfillment shipment.
    await expect(
      admin((c) =>
        c.query(
          `UPDATE ludy_crm.sales_order_shipment SET recipient_name = NULL, recipient_phone = NULL, recipient_address = NULL, pii_redacted_at = now() WHERE org_id = $1 AND id = $2`,
          [a.orgId, liveQuote.shipmentId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'sales_order_shipment_recipient_redaction_ck' });
  });

  it('claims shipments before GHN calls, protects claimed rows with onlyUnclaimed, and settles stale quoting/claimed-queued shipments across active CRM orgs (#8428)', async () => {
    const a = await setupOrgAndOrder('StaleA');
    const offOrg = await setupOrgAndOrder('StaleOff');
    const workerDb = createDb(workerPool);

    await app.execute(
      'crm.shipping.ghn_config_set',
      { channelConnectionId: a.connectionId, shopId: '123456', enabled: true, fromDistrictId: 1442, fromWardCode: '20101' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );

    // 1. Quote request + quote settle + create sets queued_at; claim stamps claimed_at once and blocks a second claim or onlyUnclaimed settle.
    const claimedQueued = await app.execute<{ shipmentId: string }>(
      'crm.order.shipment_quote_request',
      {
        orderId: a.orderId,
        weightGrams: 500,
        recipientName: 'Stale Queued User',
        recipientPhone: '0901111111',
        recipientAddress: '1 Stale St',
        toDistrictId: 1450,
        toWardCode: '20804',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(
      await worker.execute<{ claimed: boolean }>('crm.order.shipment_claim', { shipmentId: claimedQueued.shipmentId, expectedStatus: 'quoting' }, { actor: SYSTEM, orgId: a.orgId }),
    ).toEqual({ claimed: true });
    expect(
      await worker.execute<{ claimed: boolean }>('crm.order.shipment_claim', { shipmentId: claimedQueued.shipmentId, expectedStatus: 'quoting' }, { actor: SYSTEM, orgId: a.orgId }),
    ).toEqual({ claimed: false });
    // Pre-claim onlyUnclaimed settle must NOT clobber an already-claimed quoting shipment.
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: claimedQueued.shipmentId, status: 'failed', errorCode: 'SKIPPED_BEFORE_QUOTE', onlyUnclaimed: true },
      { actor: SYSTEM, orgId: a.orgId },
    );
    // Normal post-claim quote settle succeeds and resets claimed_at to NULL for the later create claim.
    await worker.execute(
      'crm.order.shipment_quote_settle',
      { shipmentId: claimedQueued.shipmentId, status: 'quoted', quotedFeeVnd: '26000.00' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    await app.execute('crm.order.shipment_create', { orderId: a.orderId, shipmentId: claimedQueued.shipmentId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(
      await worker.execute<{ claimed: boolean }>('crm.order.shipment_claim', { shipmentId: claimedQueued.shipmentId, expectedStatus: 'queued' }, { actor: SYSTEM, orgId: a.orgId }),
    ).toEqual({ claimed: true });
    // Already claimed: shipment_send_read returns null and onlyUnclaimed settle leaves status='queued' untouched.
    expect(
      await worker.query<OrderShipmentWorkerPayload | null>('crm.order.shipment_send_read', { shipmentId: claimedQueued.shipmentId, expectedStatus: 'queued' }, { actor: SYSTEM, orgId: a.orgId }),
    ).toBeNull();
    await worker.execute(
      'crm.order.shipment_settle',
      { shipmentId: claimedQueued.shipmentId, status: 'failed', errorCode: 'SKIPPED_BEFORE_CREATE', onlyUnclaimed: true },
      { actor: SYSTEM, orgId: a.orgId },
    );

    // 2. Seed a second order for an unclaimed old queued shipment (must NOT settle as unknown during a worker outage, and keeps one live shipment per order), a stale quoting shipment (must settle as failed + PII redacted), and a stale row in a CRM-off org.
    const secondQuoteId = randomUUID();
    const secondOrderId = randomUUID();
    const unclaimedQueuedId = randomUUID();
    const staleQuotingId = randomUUID();
    const offOrgQueuedId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', 'BG-2026-0002', now(), 'link', $6, 500000, 0, 500000)`,
        [a.orgId, secondQuoteId, a.dealId, a.partyId, a.owner, a.entityId],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'DH-2026-0002', '2026-12-07', 'Khach A', 500000, 0, 500000, $7)`,
        [a.orgId, secondOrderId, secondQuoteId, a.dealId, a.partyId, a.entityId, a.owner],
      );
      await c.query(
        `UPDATE ludy_crm.sales_order_shipment SET queued_at = now() - interval '2 hours', claimed_at = now() - interval '2 hours' WHERE org_id = $1 AND id = $2`,
        [a.orgId, claimedQueued.shipmentId],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, queued_at, claimed_at, created_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'queued', 25000.00, 500, 'Unclaimed Queued User', '0902222222', '2 Outage St', 1450, '20804', now() - interval '2 hours', NULL, now() - interval '2 hours', $5)`,
        [a.orgId, unclaimedQueuedId, secondOrderId, a.connectionId, a.owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'quoting', 0.00, 500, 'Stale Quoting User', '0903333333', '3 Quoting St', 1450, '20804', now() - interval '2 hours', $5)`,
        [a.orgId, staleQuotingId, a.orderId, a.connectionId, a.owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, queued_at, claimed_at, created_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', 'queued', 25000.00, 500, 'Off Org User', '0904444444', '4 Off St', 1450, '20804', now() - interval '2 hours', now() - interval '2 hours', now() - interval '2 hours', $5)`,
        [offOrg.orgId, offOrgQueuedId, offOrg.orderId, offOrg.connectionId, offOrg.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.org_app (org_id, app, enabled, updated_by) VALUES ($1, 'crm', false, $2)
         ON CONFLICT (org_id, app) DO UPDATE SET enabled = false, updated_at = now()`,
        [offOrg.orgId, offOrg.owner],
      );
    });

    // 3. Definer ludy_crm.shipment_stale_orgs is worker-only (ludy_app gets 42501) and filters out CRM-off orgs.
    await expect(
      sql`SELECT org_id FROM ludy_crm.shipment_stale_orgs(now(), NULL, 200)`.execute(createDb(appPool)),
    ).rejects.toMatchObject({ code: '42501' });

    const listed = await sql<{ org_id: string }>`SELECT org_id FROM ludy_crm.shipment_stale_orgs(now(), NULL, 200)`.execute(workerDb);
    expect(listed.rows.map((r) => r.org_id)).toContain(a.orgId);
    expect(listed.rows.map((r) => r.org_id)).not.toContain(offOrg.orgId);

    // 4. Sweep settles claimed stale queued -> unknown (STALE_QUEUED) and stale quoting -> failed (STALE_QUOTING, PII redacted), leaving unclaimed queued untouched.
    const swept = await sweepStaleOrderShipments({ runtime: worker, workerDb });
    expect(swept).toEqual({ orgs: 1, settled: 2 });

    const after = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: a.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    const byId = new Map(after.map((r) => [r.id, r]));
    expect(byId.get(claimedQueued.shipmentId)).toMatchObject({ status: 'unknown', errorCode: 'STALE_QUEUED' });
    expect(byId.get(staleQuotingId)).toMatchObject({
      status: 'failed',
      errorCode: 'STALE_QUOTING',
      recipientName: null,
      recipientPhone: null,
      recipientAddress: null,
    });
    expect(byId.get(staleQuotingId)?.piiRedactedAt).toBeTruthy();

    const afterSecond = await app.query<OrderShipmentView[]>('crm.order.shipments', { orderId: secondOrderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(afterSecond.find((r) => r.id === unclaimedQueuedId)).toMatchObject({ status: 'queued', errorCode: null });
  });
});
