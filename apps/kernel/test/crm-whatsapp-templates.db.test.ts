// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for WhatsApp Business outbound templates under monthly VND cap (#9795):
// - Tenancy & RLS isolation between Org A and Org B.
// - Fresh-MFA owner/admin config & fixed 4-template registry (member refused; cap < unit refused when enabled).
// - Explicit PDPL opt-in consent, opt-out revocation suppression, and erased_at IS NULL refusal (including worker re-check).
// - Atomic monthly VND cap reservation (NUMERIC + decimal.js), refund on permanent 'failed', retained spend on 'unknown' & stale sweep.
// - Idempotent delivery (deduplicated send key, single-claim guard) and per-phone monthly ceiling.
// - Dy proposal staging via MCP (`ludy_whatsapp_template_status` + `ludy_whatsapp_template_send` -> human approval) + AI-off zero-secret stub mode.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX,
  type McpWhatsAppTemplateStatus,
  type WhatsAppTemplateConfigView,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type WhatsAppTemplateWorkerPayload } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.crm.whatsapp.templates' };
const PHONE_A = '0909876543';
const PHONE_A_NORM = '84909876543';

suite('WhatsApp Business outbound templates under monthly VND cap (#9795)', () => {
  const dbName = `ludy_test_crm_wa_tpl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${label}-${randomUUID().slice(0, 8)}@wa-tpl.test`, name: null });
    const adminUser = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `admin-${label}-${randomUUID().slice(0, 8)}@wa-tpl.test`, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `member-${label}-${randomUUID().slice(0, 8)}@wa-tpl.test`, name: null });
    const { orgId } = await createOrg(app, asUser(owner), `Shop ${label}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [orgId, adminUser, member]));

    const waConnId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'whatsapp', $3, $4, 'active', $5)`,
        [orgId, waConnId, `849${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, `WhatsApp ${label}`, owner],
      ),
    );

    const partyId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone)
         VALUES ($1, $2, 'person', $3, $4)`,
        [orgId, partyId, `Khach ${label}`, PHONE_A],
      ),
    );

    const eventTypeId = randomUUID();
    const calEventId = randomUUID();
    const bookingId = randomUUID();
    const startsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const endsAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
         VALUES ($1, $2, $3, 'Tu van 1-1', 60, $4, $4)`,
        [orgId, eventTypeId, `consult-${randomUUID().slice(0, 8)}`, owner],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, created_by)
         VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'booking', $3)`,
        [orgId, calEventId, owner, startsAt, endsAt],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, party_id, starts_at, ends_at, status, visitor_name, email, time_zone)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmed', $8, 'khach@example.test', 'Asia/Ho_Chi_Minh')`,
        [orgId, bookingId, eventTypeId, calEventId, partyId, startsAt, endsAt, `Khach ${label}`],
      ),
    );

    const stageId = randomUUID();
    const dealId = randomUUID();
    const quoteId = randomUUID();
    const orderId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position)
         VALUES ($1, $2, 'Moi', 'open', 1)`,
        [orgId, stageId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by)
         VALUES ($1, $2, $3, 'Don thu nghiem', $4, 'A', $5)`,
        [orgId, dealId, partyId, stageId, owner],
      ),
    );
    const entityRow = await admin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at LIMIT 1', [orgId]),
    );
    const entityId = entityRow.rows[0]?.id;
    if (!entityId) throw new Error('expected default legal_entity for test org');

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, issuer_entity_id, number, status, subtotal, vat_amount, total, valid_until, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'accepted', '500000.00', '0.00', '500000.00', '2027-12-31', $7, $7)`,
        [orgId, quoteId, dealId, partyId, entityId, `BG-${randomUUID().slice(0, 6)}`, owner],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, status, subtotal, vat_amount, total, order_date, buyer_name, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmed', '500000.00', '0.00', '500000.00', '2026-12-18', $8, $9, $9)`,
        [orgId, orderId, quoteId, dealId, partyId, entityId, `SO-${randomUUID().slice(0, 6)}`, `Khach ${label}`, owner],
      ),
    );

    return { orgId, owner, adminUser, member, waConnId, partyId, bookingId, orderId };
  }

  async function insertGrant(orgId: string, userId: string, scopes: string[], kind: 'company' | 'member' = 'company'): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.test', $5::text[], $6, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, id, userId, `client-${id}`, scopes, `oauth-${id}`, kind, kind === 'member' ? userId : null],
      ),
    );
    return id;
  }

  it('enforces MFA config, PDPL consent/revocation/erasure, atomic VND cap + refund, idempotency, and AI-off stub mode', async () => {
    const a = await setupOrg('alpha');
    const b = await setupOrg('beta');

    // Member cannot configure cap; admin without fresh MFA is refused.
    await expect(
      app.execute('crm.whatsapp.config_set', { enabled: true, channelConnectionId: null, monthlyCapVnd: '1000.00', defaultUnitCostVnd: '400.00' }, { actor: asUser(a.member, true), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      app.execute('crm.whatsapp.config_set', { enabled: true, channelConnectionId: null, monthlyCapVnd: '1000.00', defaultUnitCostVnd: '400.00' }, { actor: asUser(a.adminUser, false), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    // Cap below unit cost refused when enabled.
    await expect(
      app.execute('crm.whatsapp.config_set', { enabled: true, channelConnectionId: null, monthlyCapVnd: '300.00', defaultUnitCostVnd: '400.00' }, { actor: asUser(a.adminUser, true), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'WHATSAPP_CAP_BELOW_UNIT', status: 422 });

    // Admin with fresh MFA configures stub mode (no Meta creds needed locally) with 900.00 VND cap (room for 2 sends of 400.00 VND).
    await app.execute(
      'crm.whatsapp.config_set',
      { enabled: true, channelConnectionId: null, monthlyCapVnd: '900.00', defaultUnitCostVnd: '400.00' },
      { actor: asUser(a.adminUser, true), orgId: a.orgId },
    );
    await app.execute(
      'crm.whatsapp.template_set',
      {
        noticeType: 'order_confirmation',
        enabled: true,
        templateName: 'ludy_order_confirm_v1',
        languageCode: 'vi',
        displayName: 'Xac nhan don hang',
        templatePreview: 'Xin chao {{1}}, don {{2}} tong {{3}} ngay {{4}}',
        paramMap: { '1': 'customer_name', '2': 'order_number', '3': 'order_total', '4': 'order_date' },
        unitCostVnd: '400.00',
      },
      { actor: asUser(a.adminUser, true), orgId: a.orgId },
    );

    // Plain member cannot invoke crm.whatsapp.template_send directly (GRANTORS only, matching Zalo ZNS).
    await expect(
      app.execute('crm.whatsapp.template_send', { noticeType: 'order_confirmation', orderId: a.orderId }, { actor: asUser(a.member), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Unproven PDPL consent is refused for owner/admin.
    await expect(
      app.execute('crm.whatsapp.template_send', { noticeType: 'order_confirmation', orderId: a.orderId }, { actor: asUser(a.adminUser), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'WHATSAPP_CONSENT_REQUIRED', status: 409 });

    // Confirm PDPL consent -> send succeeds in stub mode, reserves 400.00 VND atomically.
    await app.execute('crm.party.confirm_whatsapp_consent', { partyId: a.partyId }, { actor: asUser(a.member), orgId: a.orgId });

    const first = await app.execute<{ sendId: string; status: string; costVnd: string; transportMode: string; deduplicated: boolean }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: a.orderId, idempotencyKey: 'order-confirm-1' },
      { actor: asUser(a.adminUser), orgId: a.orgId },
    );
    expect(first).toMatchObject({ status: 'queued', costVnd: '400.00', transportMode: 'stub', deduplicated: false });

    // Idempotent retry returns same sendId without double-charging!
    const dup = await app.execute<{ sendId: string; deduplicated: boolean }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: a.orderId, idempotencyKey: 'order-confirm-1' },
      { actor: asUser(a.adminUser), orgId: a.orgId },
    );
    expect(dup.sendId).toBe(first.sendId);
    expect(dup.deduplicated).toBe(true);

    // Worker reads payload (verifying normalized phone + ordered server-owned params), claims once, settles sent.
    const workerPayload = await worker.query<WhatsAppTemplateWorkerPayload | null>('crm.whatsapp.template_send_read', { sendId: first.sendId }, { actor: SYSTEM, orgId: a.orgId });
    expect(workerPayload).not.toBeNull();
    expect(workerPayload?.phone).toBe(PHONE_A_NORM);
    expect(workerPayload?.bodyParams).toHaveLength(4);
    expect(workerPayload?.bodyParams[2]).toBe('500000.00 VND');

    expect(await worker.execute('crm.whatsapp.template_send_claim', { sendId: first.sendId }, { actor: SYSTEM, orgId: a.orgId })).toEqual({ claimed: true });
    expect(await worker.execute('crm.whatsapp.template_send_claim', { sendId: first.sendId }, { actor: SYSTEM, orgId: a.orgId })).toEqual({ claimed: false });
    await worker.execute('crm.whatsapp.template_send_settle', { sendId: first.sendId, status: 'sent', providerMsgId: `wamid.live.${first.sendId}` }, { actor: SYSTEM, orgId: a.orgId });

    // Second send reserves another 400.00 VND (800.00 / 900.00 used). Third send hits monthly cap!
    const second = await app.execute<{ sendId: string }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: a.orderId, idempotencyKey: 'order-confirm-2' },
      { actor: asUser(a.adminUser), orgId: a.orgId },
    );
    await expect(
      app.execute('crm.whatsapp.template_send', { noticeType: 'order_confirmation', orderId: a.orderId, idempotencyKey: 'order-confirm-3' }, { actor: asUser(a.adminUser), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'WHATSAPP_MONTHLY_CAP_REACHED', status: 409 });

    // Permanent failure refunds cap -> third send now succeeds!
    await worker.execute('crm.whatsapp.template_send_settle', { sendId: second.sendId, status: 'failed', errorCode: 'WA_132001', onlyUnclaimed: true }, { actor: SYSTEM, orgId: a.orgId });
    const third = await app.execute<{ sendId: string }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: a.orderId, idempotencyKey: 'order-confirm-3' },
      { actor: asUser(a.adminUser), orgId: a.orgId },
    );
    // Settling as unknown keeps counting toward cap (800.00 / 900.00 used).
    await worker.execute('crm.whatsapp.template_send_claim', { sendId: third.sendId }, { actor: SYSTEM, orgId: a.orgId });
    await worker.execute('crm.whatsapp.template_send_settle', { sendId: third.sendId, status: 'unknown', errorCode: 'WA_UNKNOWN' }, { actor: SYSTEM, orgId: a.orgId });
    const cfgView = await app.query<WhatsAppTemplateConfigView>('crm.whatsapp.config', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(cfgView.spentVnd).toBe('800.00');
    expect(cfgView.remainingVnd).toBe('100.00');
    expect(cfgView.sentCount).toBe(1);
    expect(cfgView.failedCount).toBe(1);
    expect(cfgView.unknownCount).toBe(1);

    // Unpaid sales order cannot send payment_receipt (fails closed with WHATSAPP_PAYMENT_NOT_RECORDED).
    await app.execute(
      'crm.whatsapp.template_set',
      {
        noticeType: 'payment_receipt',
        enabled: true,
        templateName: 'ludy_payment_receipt_v1',
        languageCode: 'vi',
        displayName: 'Bien nhan thanh toan',
        templatePreview: 'Xin chao {{1}}, da nhan {{2}} cho {{3}}',
        paramMap: { '1': 'customer_name', '2': 'payment_amount', '3': 'receipt_reference' },
        unitCostVnd: '400.00',
      },
      { actor: asUser(a.adminUser, true), orgId: a.orgId },
    );
    await app.execute('crm.whatsapp.config_set', { enabled: true, channelConnectionId: null, monthlyCapVnd: '5000.00', defaultUnitCostVnd: '400.00' }, { actor: asUser(a.adminUser, true), orgId: a.orgId });
    await expect(
      app.execute('crm.whatsapp.template_send', { noticeType: 'payment_receipt', orderId: a.orderId, idempotencyKey: 'unpaid-receipt' }, { actor: asUser(a.adminUser), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'WHATSAPP_PAYMENT_NOT_RECORDED', status: 409 });

    // Revoking consent suppresses sends immediately.
    await app.execute('crm.party.revoke_whatsapp_consent', { partyId: a.partyId }, { actor: asUser(a.member), orgId: a.orgId });
    await expect(
      app.execute('crm.whatsapp.template_send', { noticeType: 'order_confirmation', orderId: a.orderId, idempotencyKey: 'order-confirm-revoked' }, { actor: asUser(a.adminUser), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'WHATSAPP_CONSENT_REVOKED', status: 409 });

    // Re-confirming revoked consent requires owner/admin with fresh MFA (plain member is refused with 403).
    await expect(
      app.execute('crm.party.confirm_whatsapp_consent', { partyId: a.partyId }, { actor: asUser(a.member), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'WHATSAPP_CONSENT_REVOKED_REQUIRES_ADMIN_MFA', status: 403 });
    await app.execute('crm.party.confirm_whatsapp_consent', { partyId: a.partyId }, { actor: asUser(a.adminUser, true), orgId: a.orgId });

    // Simulated stub settlement records status='simulated' with provider_msg_id=null and does not charge spentVnd or sentCount.
    const simSend = await app.execute<{ sendId: string }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: a.orderId, idempotencyKey: 'order-confirm-sim' },
      { actor: asUser(a.adminUser), orgId: a.orgId },
    );
    expect(await worker.execute('crm.whatsapp.template_send_claim', { sendId: simSend.sendId }, { actor: SYSTEM, orgId: a.orgId })).toEqual({ claimed: true });
    await worker.execute(
      'crm.whatsapp.template_send_settle',
      { sendId: simSend.sendId, status: 'simulated', providerMsgId: null, errorCode: 'STUB_SIMULATED' },
      { actor: SYSTEM, orgId: a.orgId },
    );
    const cfgAfterSim = await app.query<WhatsAppTemplateConfigView>('crm.whatsapp.config', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(cfgAfterSim.spentVnd).toBe('800.00');
    expect(cfgAfterSim.sentCount).toBe(1);

    // Erasing party refuses sends with PARTY_ERASED.
    await admin((c) => c.query('UPDATE ludy_kernel.party SET erased_at = now(), phone = NULL WHERE org_id = $1 AND id = $2', [a.orgId, a.partyId]));
    await expect(
      app.execute('crm.whatsapp.template_send', { noticeType: 'order_confirmation', orderId: a.orderId, idempotencyKey: 'order-confirm-erased' }, { actor: asUser(a.adminUser), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'PARTY_ERASED', status: 409 });

    // Cross-org isolation: Org B sees unconfigured empty state, zero rows from Org A, and cannot send to Org A's order.
    const cfgB = await app.query<WhatsAppTemplateConfigView>('crm.whatsapp.config', {}, { actor: asUser(b.owner), orgId: b.orgId });
    expect(cfgB.configured).toBe(false);
    expect(cfgB.recentSends).toEqual([]);
    expect(cfgB.spentVnd).toBe('0.00');

    await app.execute(
      'crm.whatsapp.config_set',
      { enabled: true, channelConnectionId: null, monthlyCapVnd: '5000.00', defaultUnitCostVnd: '400.00' },
      { actor: asUser(b.owner, true), orgId: b.orgId },
    );
    await app.execute(
      'crm.whatsapp.template_set',
      {
        noticeType: 'order_confirmation',
        enabled: true,
        templateName: 'ludy_order_confirm_v1',
        languageCode: 'vi',
        displayName: 'Xac nhan don hang B',
        templatePreview: 'Xin chao {{1}}, don {{2}}',
        paramMap: { '1': 'customer_name', '2': 'order_number' },
        unitCostVnd: '400.00',
      },
      { actor: asUser(b.owner, true), orgId: b.orgId },
    );
    await expect(
      app.execute('crm.whatsapp.template_send', { noticeType: 'order_confirmation', orderId: a.orderId }, { actor: asUser(b.owner), orgId: b.orgId }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Worker re-check returns null if consent is revoked after queueing, AND claim refuses atomically even if read already ran.
    await app.execute('crm.party.confirm_whatsapp_consent', { partyId: b.partyId }, { actor: asUser(b.owner), orgId: b.orgId });
    const postRevoke = await app.execute<{ sendId: string }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: b.orderId, idempotencyKey: 'post-revoke-1' },
      { actor: asUser(b.owner), orgId: b.orgId },
    );
    await app.execute('crm.party.revoke_whatsapp_consent', { partyId: b.partyId }, { actor: asUser(b.owner), orgId: b.orgId });
    expect(
      await worker.query('crm.whatsapp.template_send_read', { sendId: postRevoke.sendId }, { actor: SYSTEM, orgId: b.orgId }),
    ).toBeNull();
    // Even if claim is invoked directly after revocation, claim atomically refuses and settles failed!
    expect(
      await worker.execute('crm.whatsapp.template_send_claim', { sendId: postRevoke.sendId }, { actor: SYSTEM, orgId: b.orgId }),
    ).toEqual({ claimed: false });
    const postRevokeRow = await admin((c) =>
      c.query<{ status: string; error_code: string | null }>('SELECT status, error_code FROM ludy_crm.whatsapp_template_send WHERE org_id = $1 AND id = $2', [b.orgId, postRevoke.sendId]),
    );
    expect(postRevokeRow.rows[0]).toMatchObject({ status: 'failed', error_code: 'CONSENT_OR_ERASURE_CHANGED' });

    await app.execute('crm.party.confirm_whatsapp_consent', { partyId: b.partyId }, { actor: asUser(b.owner, true), orgId: b.orgId });
    const staleSend = await app.execute<{ sendId: string }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: b.orderId, idempotencyKey: 'stale-send-1' },
      { actor: asUser(b.owner), orgId: b.orgId },
    );
    const unclaimedSend = await app.execute<{ sendId: string }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: b.orderId, idempotencyKey: 'unclaimed-send-1' },
      { actor: asUser(b.owner), orgId: b.orgId },
    );
    const abandonedSend = await app.execute<{ sendId: string }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: b.orderId, idempotencyKey: 'abandoned-send-1' },
      { actor: asUser(b.owner), orgId: b.orgId },
    );
    await worker.execute('crm.whatsapp.template_send_claim', { sendId: staleSend.sendId }, { actor: SYSTEM, orgId: b.orgId });
    await admin((c) =>
      c.query(`UPDATE ludy_crm.whatsapp_template_send SET claimed_at = now() - interval '45 minutes' WHERE org_id = $1 AND id = $2`, [b.orgId, staleSend.sendId]),
    );
    await admin((c) =>
      c.query(`UPDATE ludy_crm.whatsapp_template_send SET created_at = now() - interval '7 hours' WHERE org_id = $1 AND id = $2`, [b.orgId, abandonedSend.sendId]),
    );
    // Definer is ludy_worker-only (ludy_app gets 42501).
    await expect(
      appPool.query(`SELECT org_id FROM ludy_crm.whatsapp_template_stale_queued_orgs(now() - interval '30 minutes', NULL, 50)`),
    ).rejects.toMatchObject({ code: '42501' });
    const staleOrgs = await workerPool.query<{ org_id: string }>(
      `SELECT org_id FROM ludy_crm.whatsapp_template_stale_queued_orgs(now() - interval '30 minutes', NULL, 50)`,
    );
    expect(staleOrgs.rows.map((r) => r.org_id)).toContain(b.orgId);
    const settledStale = await worker.execute<{ settled: number }>('crm.whatsapp.template_stale_settle', {}, { actor: SYSTEM, orgId: b.orgId });
    expect(settledStale.settled).toBe(2);
    const staleRows = await admin((c) =>
      c.query<{ id: string; status: string; error_code: string | null }>(
        'SELECT id, status, error_code FROM ludy_crm.whatsapp_template_send WHERE org_id = $1 AND id = ANY($2::uuid[])',
        [b.orgId, [staleSend.sendId, unclaimedSend.sendId, abandonedSend.sendId]],
      ),
    );
    expect(staleRows.rows.find((r) => r.id === staleSend.sendId)).toMatchObject({ status: 'unknown', error_code: 'STALE_QUEUED' });
    expect(staleRows.rows.find((r) => r.id === unclaimedSend.sendId)).toMatchObject({ status: 'queued', error_code: null });
    expect(staleRows.rows.find((r) => r.id === abandonedSend.sendId)).toMatchObject({ status: 'failed', error_code: 'STALE_UNCLAIMED' });
  });

  it('enforces Dy MCP proposal approval workflow, MCP read scoping, and per-phone monthly ceiling', async () => {
    const a = await setupOrg('gamma');
    await app.execute(
      'crm.whatsapp.config_set',
      { enabled: true, channelConnectionId: a.waConnId, monthlyCapVnd: '10000.00', defaultUnitCostVnd: '350.00' },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    await app.execute(
      'crm.whatsapp.template_set',
      {
        noticeType: 'booking_reminder',
        enabled: true,
        templateName: 'ludy_booking_remind_v1',
        languageCode: 'vi',
        displayName: 'Nhac lich hen',
        templatePreview: 'Xin chao {{1}}, lich {{2}} luc {{3}} tai {{4}}',
        paramMap: { '1': 'customer_name', '2': 'booking_title', '3': 'booking_time', '4': 'business_name' },
        unitCostVnd: '350.00',
      },
      { actor: asUser(a.owner, true), orgId: a.orgId },
    );
    await app.execute('crm.party.confirm_whatsapp_consent', { partyId: a.partyId }, { actor: asUser(a.owner), orgId: a.orgId });

    const companyGrant = await insertGrant(a.orgId, a.owner, ['ludy.read', 'ludy.engage.write'], 'company');
    const memberGrant = await insertGrant(a.orgId, a.owner, ['ludy.read'], 'member');
    const mcpActor = (grantId: string, scopes: string[], kind: 'company' | 'member'): UserActor => ({
      type: 'user',
      userId: a.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    // MCP read: company grant succeeds, member-bound grant & browser session refused (403).
    const status = await app.query<McpWhatsAppTemplateStatus>(
      'crm.mcp.whatsapp_template_status',
      {},
      { actor: mcpActor(companyGrant, ['ludy.read'], 'company'), orgId: a.orgId },
    );
    expect(status.enabled).toBe(true);
    expect(status.transportMode).toBe('live');
    expect(status.channelActive).toBe(true);
    expect(status.enabledNoticeTypes).toEqual(['booking_reminder']);
    expect(status.noticeCostsVnd.booking_reminder).toBe('350.00');
    expect(JSON.stringify(status)).not.toContain(PHONE_A);
    expect(JSON.stringify(status)).not.toContain(PHONE_A_NORM);

    await expect(
      app.query('crm.mcp.whatsapp_template_status', {}, { actor: mcpActor(memberGrant, ['ludy.read'], 'member'), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      app.query('crm.mcp.whatsapp_template_status', {}, { actor: asUser(a.owner, true), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Dy calls MCP proposal tool `ludy_whatsapp_template_send` -> creates pending tainted proposal, sends nothing yet!
    const dyActor = mcpActor(companyGrant, ['ludy.read', 'ludy.engage.write'], 'company');
    const tools = toolsFor(app, dyActor, a.orgId, new DraftBudget(), new McpWriteBudget());
    const proposeTool = tools.find((t) => t.name === 'ludy_whatsapp_template_send');
    expect(proposeTool).toBeDefined();
    const proposed = (await proposeTool!.read({ noticeType: 'booking_reminder', bookingId: a.bookingId, idempotencyKey: 'dy-prop-1' })) as {
      proposalId: string;
      status: string;
    };
    expect(proposed.status).toBe('pending');

    // Zero sends queued before human approval.
    const beforeApprove = await app.query<WhatsAppTemplateConfigView>('crm.whatsapp.config', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(beforeApprove.queuedCount).toBe(0);

    // Human admin approves proposal -> queues send with live transport!
    const approved = await app.execute<{ sendId: string; status: string; costVnd: string; transportMode: string }>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: asUser(a.adminUser, true), orgId: a.orgId },
    );
    expect(approved).toMatchObject({ status: 'queued', costVnd: '350.00', transportMode: 'live' });

    // Verify per-phone monthly ceiling is strictly enforced.
    for (let i = 2; i <= WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX; i++) {
      await app.execute(
        'crm.whatsapp.template_send',
        { noticeType: 'booking_reminder', bookingId: a.bookingId, idempotencyKey: `ceiling-${i}` },
        { actor: asUser(a.owner), orgId: a.orgId },
      );
    }
    await expect(
      app.execute(
        'crm.whatsapp.template_send',
        { noticeType: 'booking_reminder', bookingId: a.bookingId, idempotencyKey: 'ceiling-over' },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'WHATSAPP_PHONE_MONTHLY_LIMIT', status: 409 });

    // Past booking cannot receive booking_reminder (fails closed with WHATSAPP_BOOKING_PAST).
    await admin((c) => c.query(`UPDATE ludy_crm.booking SET starts_at = now() - interval '1 hour', ends_at = now() WHERE org_id = $1 AND id = $2`, [a.orgId, a.bookingId]));
    await expect(
      app.execute(
        'crm.whatsapp.template_send',
        { noticeType: 'booking_reminder', bookingId: a.bookingId, idempotencyKey: 'past-booking' },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'WHATSAPP_BOOKING_PAST', status: 409 });

    // Audit rows never leak raw phone number.
    const auditRows = await admin((c) =>
      c.query<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'crm.whatsapp.%'`, [a.orgId]),
    );
    const auditBlob = JSON.stringify(auditRows.rows);
    expect(auditBlob).not.toContain(PHONE_A);
    expect(auditBlob).not.toContain(PHONE_A_NORM);
  });
});
