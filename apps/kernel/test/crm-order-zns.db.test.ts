// SPDX-License-Identifier: AGPL-3.0-only
// Zalo ZNS order notices within the shared monthly VND cap (#8178, extends #6829; owner decision 2026-12-12) on PostgreSQL 17:
// - Three fixed notice types (order_confirmed, order_shipped, order_delivered), all default OFF, fixed Zalo-approved templates only.
// - Exact #8197 proven-consent & Decree 13/2023 guard: valid VN mobile + proven consent (verified Zalo OA shared phone OR explicit
//   member confirmation with audit trail), invalidated on revoke or phone change; blocked reason reported on the order panel.
// - Shared monthly VND cap and per-phone ceiling with booking reminders (NUMERIC / decimal.js), checked at proposal creation,
//   at human approval, and right before sending; notifies org owners once per month when the cap is reached.
// - Idempotent automatic send per (org_id, order_id, notice_type), server-owned param_map rendering, DB-backed approval card,
//   znsNoticeConsent (<=3 phone digits) on MCP reads, and zero full phone / customer name / message text in audit or outbox rows.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  BOOKING_ZNS_PER_PHONE_MONTHLY_MAX,
  type McpOrderShipment,
  type McpZnsStatus,
  type OrderZnsPanelView,
  type OrderZnsTemplatesConfigView,
  type ZnsNoticeConsent,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type OrderZnsSendPayload } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.crm.order.zns' };
const FULL_PHONE_A = '0901234567';
const FULL_PHONE_A_NORM = '84901234567';
const BUYER_CANARY = 'Nguyen Van Don Hang Canary 8178';

suite('Zalo ZNS order notices within the shared monthly cap (#8178)', () => {
  const dbName = `ludy_test_crm_order_zns_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let app: Runtime;
  let worker: Runtime;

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
    const passwords = { app: `app_${randomUUID()}`, worker: `wrk_${randomUUID()}` };
    await setRolePasswords(adminUrl, { ludy_app: passwords.app, ludy_worker: passwords.worker });

    const roleUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: roleUrl('ludy_app', passwords.app), max: 4 });
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', passwords.worker), max: 4 });
    app = register(createDb(appPool));
    worker = register(createDb(workerPool));
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    const root = new pg.Client({ connectionString: base.toString() });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  async function setupOrg(label: string) {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${label}-${randomUUID().slice(0, 8)}@order-zns.test`, name: null });
    const adminUser = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `admin-${label}-${randomUUID().slice(0, 8)}@order-zns.test`, name: null });
    const { orgId } = await createOrg(app, asUser(owner), `Shop ${label}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [orgId, adminUser]));

    const connId = randomUUID();
    const ghnConnId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'zalo_oa', $3, 'Shop Zalo OA', 'active', $4),
                ($1, $5, 'shipping_ghn', $6, 'Shop GHN', 'active', $4)`,
        [orgId, connId, `oa-${label}-${randomUUID().slice(0, 6)}`, owner, ghnConnId, `ghn-${label}-${randomUUID().slice(0, 6)}`],
      ),
    );

    const stageId = randomUUID();
    const entityId = randomUUID();
    await admin((c) => c.query(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgId, stageId]));
    await admin((c) => c.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Shop Entity', 'branch', $3)`, [orgId, entityId, owner]));

    const createOrderForParty = async (phone: string | null, orderNo: string, trackingCode?: string) => {
      const partyId = randomUUID();
      const dealId = randomUUID();
      const quoteId = randomUUID();
      const orderId = randomUUID();
      await admin((c) =>
        c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone) VALUES ($1, $2, 'person', $3, $4)`, [orgId, partyId, BUYER_CANARY, phone]),
      );
      await admin((c) =>
        c.query(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, $3, $4, $5, 'A', $6)`, [orgId, dealId, partyId, `Deal ${orderNo}`, stageId, owner]),
      );
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', $6, now(), 'link', $7, 500000, 0, 500000)`,
          [orgId, quoteId, dealId, partyId, owner, `BG-${orderNo}`, entityId],
        ),
      );
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-12', $8, 500000, 0, 500000, $9, now())`,
          [orgId, orderId, quoteId, dealId, partyId, entityId, orderNo, BUYER_CANARY, owner],
        ),
      );
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
           VALUES ($1, $2, $3, 1, 'item', 'Ao thun', 1, 500000, '0%', 500000, 0)`,
          [orgId, randomUUID(), orderId],
        ),
      );
      let shipmentId: string | null = null;
      if (trackingCode) {
        shipmentId = randomUUID();
        await admin((c) =>
          c.query(
            `INSERT INTO ludy_crm.sales_order_shipment (
               org_id, id, order_id, channel_connection_id, carrier, status, status_at,
               quoted_fee_vnd, actual_fee_vnd, cod_amount_vnd, cod_collected_vnd, weight_grams,
               recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code,
               tracking_code, created_by
             ) VALUES ($1, $2, $3, $4, 'ghn', 'in_transit', now(), 30000, 30000, 500000, 0, 500, $5, $6, '1 Le Loi', 1450, '20804', $7, $8)`,
            [orgId, shipmentId, orderId, ghnConnId, BUYER_CANARY, phone ?? FULL_PHONE_A, trackingCode, owner],
          ),
        );
      }
      return { partyId, dealId, quoteId, orderId, shipmentId };
    };

    const insertGrant = async (who: string, scopes: string[]) => {
      const grantId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
          [orgId, grantId, who, `oauth-${grantId}`, `client-${grantId}`, scopes],
        ),
      );
      return {
        type: 'user' as const,
        userId: who,
        aal: 'aal1' as const,
        mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind: 'company' as const },
      };
    };

    return { orgId, owner, adminUser, connId, ghnConnId, stageId, entityId, createOrderForParty, insertGrant };
  }

  it('enforces default OFF, #8197 proven consent (manual & Zalo OA verified, invalid on revoke/phone change), idempotent auto queue, shared monthly cap + single owner notice, and server-owned MCP approval card', async () => {
    const a = await setupOrg('A');
    const b = await setupOrg('B');

    // 1. Owner sets shared monthly VND cap = 1000.00 VND (booking reminders stay OFF).
    await app.execute(
      'crm.zns.cap_set',
      { channelConnectionId: a.connId, unitCostVnd: '350', monthlyCapVnd: '1000' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );

    // Register order_confirmed template with enabled: false (default OFF).
    await app.execute(
      'crm.order.zns_template_set',
      {
        noticeType: 'order_confirmed',
        enabled: false,
        templateId: 'zns_tmpl_confirmed',
        templateName: 'Xac nhan don hang',
        templatePreview: 'Don hang {{order_code}} da duoc xac nhan.',
        paramMap: { order_code: 'order_number', total: 'order_total', shop: 'business_name' },
        unitCostVnd: '400',
      },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );

    const cfg = await app.query<OrderZnsTemplatesConfigView>('crm.order.zns_templates', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(cfg.sharedCap).toMatchObject({ configured: true, monthlyCapVnd: '1000.00', spentVnd: '0.00', remainingVnd: '1000.00' });
    expect(cfg.templates.every((t) => t.enabled === false)).toBe(true);

    // Create orders: (1) missing phone, (2) invalid landline, (3) valid mobile without consent yet.
    const noPhone = await a.createOrderForParty(null, 'DH-2026-0001');
    const badPhone = await a.createOrderForParty('02838221234', 'DH-2026-0002');
    const validOrder = await a.createOrderForParty(FULL_PHONE_A, 'DH-2026-0003', 'GHN-ZNS-003');

    // Default OFF: automatic queue skips and manual send refuses.
    await expect(
      worker.execute('crm.order.zns_auto_queue', { orderId: validOrder.orderId, noticeType: 'order_confirmed' }, { actor: SYSTEM, orgId: a.orgId }),
    ).resolves.toMatchObject({ outcome: 'skipped_disabled' });
    await expect(
      app.execute('crm.order.zns_notify', { orderId: validOrder.orderId, noticeType: 'order_confirmed' }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_ZNS_DISABLED', status: 409 });

    // Enable order_confirmed (400 VND) and order_shipped (350 VND).
    await app.execute(
      'crm.order.zns_template_set',
      {
        noticeType: 'order_confirmed',
        enabled: true,
        templateId: 'zns_tmpl_confirmed',
        templateName: 'Xac nhan don hang',
        templatePreview: 'Don hang {{order_code}} da duoc xac nhan.',
        paramMap: { order_code: 'order_number', total: 'order_total', shop: 'business_name' },
        unitCostVnd: '400',
      },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    await app.execute(
      'crm.order.zns_template_set',
      {
        noticeType: 'order_shipped',
        enabled: true,
        templateId: 'zns_tmpl_shipped',
        templateName: 'Da gui van don',
        templatePreview: 'Don hang {{order_code}} da gui qua {{carrier}} ma {{tracking}}.',
        paramMap: { order_code: 'order_number', tracking: 'tracking_code', carrier: 'carrier_name' },
        unitCostVnd: '350',
      },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );

    // 2. Proven-consent & phone validation checks on panel + auto + manual.
    const panelNoPhone = await app.query<OrderZnsPanelView>('crm.order.zns_panel', { orderId: noPhone.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(panelNoPhone.blockedReason).toBe('no_phone');
    const panelBadPhone = await app.query<OrderZnsPanelView>('crm.order.zns_panel', { orderId: badPhone.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(panelBadPhone.blockedReason).toBe('invalid_phone');
    const panelUnproven = await app.query<OrderZnsPanelView>('crm.order.zns_panel', { orderId: validOrder.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(panelUnproven.blockedReason).toBe('no_consent');
    expect(panelUnproven.consent).toEqual({ proven: false, validPhone: true, phoneLast3: '567' });

    await expect(
      worker.execute('crm.order.zns_auto_queue', { orderId: validOrder.orderId, noticeType: 'order_confirmed' }, { actor: SYSTEM, orgId: a.orgId }),
    ).resolves.toMatchObject({ outcome: 'skipped_unproven_consent' });
    await expect(
      app.execute('crm.order.zns_notify', { orderId: validOrder.orderId, noticeType: 'order_confirmed' }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_ZNS_CONSENT_UNPROVEN', status: 422 });

    // Confirm consent with audit trail -> proven becomes true across panel and all MCP reads.
    await app.execute('crm.party.confirm_zns_consent', { partyId: validOrder.partyId }, { actor: asUser(a.adminUser), orgId: a.orgId });
    const panelProven = await app.query<OrderZnsPanelView>('crm.order.zns_panel', { orderId: validOrder.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(panelProven.blockedReason).toBeNull();
    expect(panelProven.consent).toEqual({ proven: true, validPhone: true, phoneLast3: '567' });

    const dyGrant = await a.insertGrant(a.owner, ['ludy.read', 'ludy.engage.write']);
    const mcpOrder = await app.query<{ znsNoticeConsent: ZnsNoticeConsent }>('crm.mcp.sales_order', { orderId: validOrder.orderId }, { actor: dyGrant, orgId: a.orgId });
    expect(mcpOrder.znsNoticeConsent).toEqual({ proven: true, validPhone: true, phoneLast3: '567' });
    const mcpShip = await app.query<{ shipments: McpOrderShipment[]; znsNoticeConsent: ZnsNoticeConsent }>('crm.mcp.order_shipments', { orderId: validOrder.orderId }, { actor: dyGrant, orgId: a.orgId });
    expect(mcpShip.znsNoticeConsent).toEqual({ proven: true, validPhone: true, phoneLast3: '567' });
    const mcpParties = await app.query<{ parties: Array<{ id: string; znsNoticeConsent: ZnsNoticeConsent }> }>('kernel.mcp.parties', {}, { actor: dyGrant, orgId: a.orgId });
    expect(mcpParties.parties.find((p) => p.id === validOrder.partyId)?.znsNoticeConsent).toEqual({ proven: true, validPhone: true, phoneLast3: '567' });

    // Revoke -> unproven immediately; re-confirm -> proven again.
    await app.execute('crm.party.revoke_zns_consent', { partyId: validOrder.partyId }, { actor: asUser(a.adminUser), orgId: a.orgId });
    const afterRevoke = await app.query<OrderZnsPanelView>('crm.order.zns_panel', { orderId: validOrder.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(afterRevoke.consent.proven).toBe(false);
    expect(afterRevoke.blockedReason).toBe('no_consent');
    await app.execute('crm.party.confirm_zns_consent', { partyId: validOrder.partyId }, { actor: asUser(a.adminUser), orgId: a.orgId });

    // 3. Automatic order_confirmed send (400 VND) + idempotency (second call returns skipped_duplicate).
    const auto1 = await worker.execute<{ outcome: string; sendId?: string }>(
      'crm.order.zns_auto_queue',
      { orderId: validOrder.orderId, noticeType: 'order_confirmed' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(auto1.outcome).toBe('queued');
    expect(auto1.sendId).toBeTruthy();

    const autoDup = await worker.execute<{ outcome: string }>(
      'crm.order.zns_auto_queue',
      { orderId: validOrder.orderId, noticeType: 'order_confirmed' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(autoDup.outcome).toBe('skipped_duplicate');

    // Worker send read builds server-owned param_map fields only (no AI text) and normalizes phone to 84901234567.
    const payload1 = await worker.query<OrderZnsSendPayload | null>('crm.order.zns_send_read', { sendId: auto1.sendId as string }, { actor: SYSTEM, orgId: a.orgId });
    expect(payload1).toMatchObject({
      sendId: auto1.sendId,
      channelConnectionId: a.connId,
      templateId: 'zns_tmpl_confirmed',
      phone: FULL_PHONE_A_NORM,
      templateData: {
        order_code: 'DH-2026-0003',
        total: '500000 VND',
        shop: 'Shop A',
      },
    });
    await worker.execute('crm.booking.zns_send_settle', { sendId: auto1.sendId as string, status: 'sent', providerMsgId: 'zalo-msg-1' }, { actor: SYSTEM, orgId: a.orgId });

    // 4. Dy MCP proposal flow via ludy_order_zns_notify (order_shipped = 350 VND; total becomes 750 / 1000 VND).
    const dyTools = toolsFor(app, dyGrant, a.orgId, new DraftBudget(), new McpWriteBudget());
    const orderZnsTool = dyTools.find((t) => t.name === 'ludy_order_zns_notify');
    expect(orderZnsTool).toBeDefined();
    const proposed = (await orderZnsTool!.read({ orderId: validOrder.orderId, noticeType: 'order_shipped', shipmentId: validOrder.shipmentId! })) as { proposalId: string; status: string };
    expect(proposed.status).toBe('pending');

    // order_delivered refuses when order has not been delivered yet.
    await app.execute(
      'crm.order.zns_template_set',
      {
        noticeType: 'order_delivered',
        enabled: true,
        templateId: 'zns_tmpl_delivered',
        templateName: 'Da giao hang',
        templatePreview: 'Don hang {{order_code}} da giao thanh cong.',
        paramMap: { order_code: 'order_number', shop: 'business_name' },
        unitCostVnd: '350',
      },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    await expect(
      app.execute('crm.order.zns_notify', { orderId: validOrder.orderId, noticeType: 'order_delivered' }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_ZNS_NOT_DELIVERED', status: 422 });

    // Approval card reads server-owned order number, notice type, consent proof state, and VND cost from DB.
    const propView = await app.query<{ revision: number; engage?: { about: Array<{ label: string; value: string }> } }>('kernel.inbox.get', { id: proposed.proposalId }, { actor: asUser(a.adminUser), orgId: a.orgId });
    expect(propView.engage?.about).toEqual(
      expect.arrayContaining([
        { label: 'order', value: 'DH-2026-0003' },
        { label: 'noticeType', value: 'order_shipped' },
        { label: 'znsConsent', value: 'proven:...567' },
        { label: 'znsCost', value: '350.00 VND' },
      ]),
    );

    // Approve by adminUser with fresh MFA (four-eyes from owner who created Dy's grant).
    const approved = await app.execute<{ sendId: string; status: string; costVnd: string }>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: propView.revision },
      { actor: asUser(a.adminUser, true), orgId: a.orgId },
    );
    expect(approved).toMatchObject({ status: 'queued', costVnd: '350.00' });

    const shipPayload = await worker.query<OrderZnsSendPayload | null>('crm.order.zns_send_read', { sendId: approved.sendId }, { actor: SYSTEM, orgId: a.orgId });
    expect(shipPayload?.templateData).toMatchObject({ order_code: 'DH-2026-0003', tracking: 'GHN-ZNS-003', carrier: 'GHN' });

    // 5. Shared monthly cap check (750.00 spent / 1000.00 cap -> remaining 250.00 < 350.00):
    //    - Proposal creation refuses with BOOKING_ZNS_CAP_REACHED!
    await expect(orderZnsTool!.read({ orderId: validOrder.orderId, noticeType: 'order_shipped' })).rejects.toMatchObject({ code: 'BOOKING_ZNS_CAP_REACHED', status: 409 });
    //    - Automatic queue skips with skipped_cap and notifies org owners ONCE per month.
    const order4 = await a.createOrderForParty(FULL_PHONE_A, 'DH-2026-0004', 'GHN-ZNS-004');
    // Prove consent for order4 via verified Zalo OA shared phone contact_point + live zalo_oa conversation_identity (#8197)!
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
         VALUES ($1, $2, 'zalo_oa', 'zalo-oa-user-4', 'Zalo User 4', $3)`,
        [a.orgId, randomUUID(), order4.partyId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, verified_at)
         VALUES ($1, $2, $3, 'phone', $4, 'system', now())`,
        [a.orgId, randomUUID(), order4.partyId, FULL_PHONE_A_NORM],
      ),
    );
    const panelZaloShare = await app.query<OrderZnsPanelView>('crm.order.zns_panel', { orderId: order4.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(panelZaloShare.consent).toEqual({ proven: true, validPhone: true, phoneLast3: '567' });

    await expect(
      worker.execute('crm.order.zns_auto_queue', { orderId: order4.orderId, noticeType: 'order_confirmed' }, { actor: SYSTEM, orgId: a.orgId }),
    ).resolves.toMatchObject({ outcome: 'skipped_cap' });
    // Trigger cap hit a second time in the same month -> still ONLY ONE notification for owner!
    await expect(
      worker.execute('crm.order.zns_auto_queue', { orderId: order4.orderId, noticeType: 'order_shipped' }, { actor: SYSTEM, orgId: a.orgId }),
    ).resolves.toMatchObject({ outcome: 'skipped_cap' });

    // Owner/admin helper crm.zns.cap_reached_report emits the zero-egress cap-check signal, and worker system command crm.zns.cap_reached_notify dedupes cleanly to the same 1 monthly notice.
    const reported = await app.execute<{ reported: boolean; monthKey: string | null }>('crm.zns.cap_reached_report', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(reported.reported).toBe(true);
    expect(reported.monthKey).toMatch(/^\d{4}-\d{2}$/);
    await worker.execute('crm.zns.cap_reached_notify', {}, { actor: SYSTEM, orgId: a.orgId });
    const capNotices = await admin((c) =>
      c.query(`SELECT user_id, kind, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'crm.zns_cap_reached'`, [a.orgId]),
    );
    expect(capNotices.rowCount).toBe(1);
    expect(capNotices.rows[0]?.user_id).toBe(a.owner);

    // Pre-send cap guard: if cap is lowered below already-queued total, worker send_read returns null and refuses to send!
    await app.execute(
      'crm.zns.cap_set',
      { channelConnectionId: a.connId, unitCostVnd: '350', monthlyCapVnd: '500' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    const lateRead = await worker.query<OrderZnsSendPayload | null>('crm.order.zns_send_read', { sendId: approved.sendId }, { actor: SYSTEM, orgId: a.orgId });
    expect(lateRead).toBeNull();

    // 6. Per-phone monthly ceiling (4 sends/month) shared across booking + order notices.
    await app.execute(
      'crm.zns.cap_set',
      { channelConnectionId: a.connId, unitCostVnd: '350', monthlyCapVnd: '50000' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    // Already 2 sends for FULL_PHONE_A this month; queue 2 more -> 4th succeeds, 5th hits BOOKING_ZNS_PHONE_CAP_REACHED.
    for (let i = 2; i < BOOKING_ZNS_PER_PHONE_MONTHLY_MAX; i += 1) {
      await app.execute('crm.order.zns_notify', { orderId: validOrder.orderId, noticeType: 'order_confirmed' }, { actor: asUser(a.owner), orgId: a.orgId });
    }
    await expect(
      app.execute('crm.order.zns_notify', { orderId: validOrder.orderId, noticeType: 'order_confirmed' }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_ZNS_PHONE_CAP_REACHED', status: 409 });

    // 7. Phone change invalidates manual consent (hash mismatch!).
    await admin((c) => c.query(`UPDATE ludy_kernel.party SET phone = '0910000003' WHERE org_id = $1 AND id = $2`, [a.orgId, validOrder.partyId]));
    const afterPhoneChange = await app.query<OrderZnsPanelView>('crm.order.zns_panel', { orderId: validOrder.orderId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(afterPhoneChange.consent).toEqual({ proven: false, validPhone: true, phoneLast3: '003' });
    expect(afterPhoneChange.blockedReason).toBe('no_consent');

    // 8. Zero full phone number, customer name, or template preview in audit_event or outbox_event!
    const audits = await admin((c) =>
      c.query(`SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND (command LIKE 'crm.order.zns%' OR command LIKE 'crm.zns%' OR command LIKE 'crm.party.%zns%')`, [a.orgId]),
    );
    const outbox = await admin((c) =>
      c.query(`SELECT type, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type LIKE '%zns%'`, [a.orgId]),
    );
    const blob = JSON.stringify({ audits: audits.rows, outbox: outbox.rows });
    for (const secret of [FULL_PHONE_A, FULL_PHONE_A_NORM, BUYER_CANARY, 'Don hang {{order_code}}']) {
      expect(blob, secret).not.toContain(secret);
    }

    // 9. Claiming an order send blocks duplicate read/claim, settling as unknown surfaces in crm.mcp.sales_order.znsSends, crm.mcp.zns_status.unknownCount, and crm.order.zns_templates.sharedCap.unknownCount (#8366).
    // Restore valid phone so orderZnsSendRead succeeds before claim and proves claimed_at alone blocks duplicate reads.
    await admin((c) => c.query(`UPDATE ludy_kernel.party SET phone = $3 WHERE org_id = $1 AND id = $2`, [a.orgId, validOrder.partyId, FULL_PHONE_A]));
    expect(await worker.query<OrderZnsSendPayload | null>('crm.order.zns_send_read', { sendId: approved.sendId }, { actor: SYSTEM, orgId: a.orgId })).not.toBeNull();
    expect(await worker.execute('crm.booking.zns_send_claim', { sendId: approved.sendId }, { actor: SYSTEM, orgId: a.orgId })).toEqual({ claimed: true });
    expect(await worker.execute('crm.booking.zns_send_claim', { sendId: approved.sendId }, { actor: SYSTEM, orgId: a.orgId })).toEqual({ claimed: false });
    expect(await worker.query<OrderZnsSendPayload | null>('crm.order.zns_send_read', { sendId: approved.sendId }, { actor: SYSTEM, orgId: a.orgId })).toBeNull();
    expect(await worker.execute('crm.booking.zns_send_settle', { sendId: approved.sendId, status: 'unknown', errorCode: 'ZALO_TIMEOUT' }, { actor: SYSTEM, orgId: a.orgId })).toEqual({ settled: true });
    const mcpOrderAfter = await app.query<{ znsSends: Array<{ noticeType: string; lead: string; status: string; createdAt: string; settledAt: string | null }> }>(
      'crm.mcp.sales_order',
      { orderId: validOrder.orderId },
      { actor: dyGrant, orgId: a.orgId },
    );
    expect(mcpOrderAfter.znsSends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ noticeType: 'order_confirmed', lead: 'auto', status: 'sent' }),
        expect.objectContaining({ noticeType: 'order_shipped', lead: 'one_off', status: 'unknown' }),
      ]),
    );
    const statusA = await app.query<McpZnsStatus>('crm.mcp.zns_status', {}, { actor: dyGrant, orgId: a.orgId });
    expect(statusA.unknownCount).toBe(1);
    const templatesA = await app.query<{ sharedCap: { unknownCount: number } }>('crm.order.zns_templates', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(templatesA.sharedCap.unknownCount).toBe(1);

    // 10. Cross-org isolation: org B sees unconfigured status and zero templates/sends of org A.
    const dyGrantB = await b.insertGrant(b.owner, ['ludy.read']);
    const statusB = await app.query<McpZnsStatus>('crm.mcp.zns_status', {}, { actor: dyGrantB, orgId: b.orgId });
    expect(statusB).toMatchObject({ configured: false, spentVnd: '0.00', unknownCount: 0, enabledOrderNoticeTypes: [] });
  });
});
