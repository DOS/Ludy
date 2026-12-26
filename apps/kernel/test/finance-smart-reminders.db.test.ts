// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Wave 63b (#7985): 3-stage smart payment reminders (pre_due_3d, due, overdue),
// collection_setting stage defaults, cross-channel payment_reminder_log, 3-day repeat guard,
// STALE_REMINDER protection, RLS tenant isolation, and Zalo OA delivery via mock fetchImpl.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { PaymentReminderDraft, PaymentReminderList, PaymentReminderSent } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, generateVaultKey, parseVaultKey } from '@ludy/kernel-runtime';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { deliverZaloPaymentReminder, formatZaloReminderText } from '../src/payment-reminder-zalo.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
// Invoice date whose 30-day due date is `daysOverdue` days in the past (negative = days remaining).
const dated = (daysOverdue: number) => addDays(TODAY, -(30 + daysOverdue));

suite('Wave 63b smart payment reminders (#7985)', () => {
  const dbName = `ludy_test_smart_reminders_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@company.test`, name: null });

  type Org = { orgId: string; entity: string; owner: string; member: string };

  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Nhắc Nợ ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]!.id);
    return { orgId, entity, owner, member };
  }

  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  async function customer(o: Org, name: string, email: string | null): Promise<string> {
    const { partyId } = await execute<{ partyId: string }>(o, 'kernel.party.create', { kind: 'organization', name, ...(email ? { email } : {}) });
    return partyId;
  }

  async function sale(o: Org, partyId: string, number: string, date: string, total: string): Promise<void> {
    await admin(async (c) => {
      const doc = randomUUID();
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, '1C26TAA', $4, $5, 'VND', $6, 0, $6, 'sale', $7)`,
        [o.orgId, doc, partyId, number, date, total, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, $4, 'finance.purchase_document', $5, $6)`,
        [o.orgId, entry, date, `HĐ bán ${number}`, doc, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', $3, 0, $4, $5), ($1, $2, 2, '511', 0, $3, NULL, $5)`,
        [o.orgId, entry, total, partyId, o.entity],
      );
      await c.query('COMMIT');
    });
  }

  async function receipt(o: Org, partyId: string, date: string, amount: string): Promise<void> {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Thu tiền khách hàng', 'finance.journal_voucher', $4, $5)`,
        [o.orgId, entry, date, randomUUID(), o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '112', $3, 0, NULL, $5), ($1, $2, 2, '131', 0, $3, $4, $5)`,
        [o.orgId, entry, amount, partyId, o.entity],
      );
      await c.query('COMMIT');
    });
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await workerPool?.end();
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('surfaces pre_due_3d, due, and overdue customers, supports stage filtering, and persists collection_setting defaults', async () => {
    const o = await org();
    const cPre = await customer(o, 'Công ty Sắp Hạn', 'pre@example.test');
    const cDue = await customer(o, 'Công ty Hôm Nay', 'due@example.test');
    const cOver = await customer(o, 'Công ty Quá Hạn', 'over@example.test');
    const cFar = await customer(o, 'Công ty Còn Xa', 'far@example.test');

    await sale(o, cPre, '101', dated(-2), '1200000'); // due in 2 days -> pre_due_3d
    await sale(o, cDue, '102', dated(0), '2500000'); // due today -> due
    await sale(o, cOver, '103', dated(5), '3100000'); // 5 days overdue -> overdue
    await sale(o, cFar, '104', dated(-10), '500000'); // due in 10 days -> excluded

    const listed = await query<PaymentReminderList>(o, 'finance.payment_reminders.list', {});
    expect(listed.preDueDays).toBe(3);
    expect(listed.enablePreDue).toBe(true);
    expect(listed.enableDueDay).toBe(true);
    expect(listed.defaultChannel).toBe('email');
    expect(listed.stageCounts).toEqual({ pre_due_3d: 1, due: 1, overdue: 1 });
    expect(listed.customers.map((c) => [c.name, c.stage, c.noticeLevel, c.zaloAvailable])).toEqual([
      ['Công ty Quá Hạn', 'overdue', 1, false],
      ['Công ty Hôm Nay', 'due', null, false],
      ['Công ty Sắp Hạn', 'pre_due_3d', null, false],
    ]);

    const onlyPre = await query<PaymentReminderList>(o, 'finance.payment_reminders.list', { stage: 'pre_due_3d' });
    expect(onlyPre.customers.map((c) => c.partyId)).toEqual([cPre]);

    // Disable pre_due_3d and switch defaultChannel to zalo_oa.
    await execute(o, 'finance.collection_setting.set', {
      termsDays: 30,
      weeklyItem: false,
      preDueDays: 5,
      enablePreDue: false,
      enableDueDay: true,
      defaultChannel: 'zalo_oa',
    });
    const afterToggle = await query<PaymentReminderList>(o, 'finance.payment_reminders.list', {});
    expect(afterToggle.preDueDays).toBe(5);
    expect(afterToggle.enablePreDue).toBe(false);
    expect(afterToggle.defaultChannel).toBe('zalo_oa');
    expect(afterToggle.customers.map((c) => c.partyId)).toEqual([cOver, cDue]);
  });

  it('sends pre_due_3d email, records payment_reminder_log, enforces 3-day repeat guard and STALE_REMINDER', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Minh Anh', 'ketoan@minhanh.test');
    await sale(o, p, '201', dated(-2), '1800000');

    const d = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: p });
    expect(d.stage).toBe('pre_due_3d');
    expect(d.noticeLevel).toBeNull();
    expect(d.zaloAvailable).toBe(false);

    const sent = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', {
      partyId: p,
      stage: 'pre_due_3d',
      channel: 'email',
      level: d.level,
      total: d.total,
      invoiceKey: d.invoiceKey,
      subject: d.words.subject,
      greeting: d.words.greeting,
      lead: d.words.lead,
      closing: d.words.closing,
      payToId: null,
    });
    expect(sent.status).toBe('queued');
    expect(sent.stage).toBe('pre_due_3d');
    expect(sent.channel).toBe('email');
    expect(sent.logId).toBeTruthy();

    // Verify log row persisted in ludy_finance.payment_reminder_log.
    const logRows = await admin(async (c) =>
      (await c.query<{ stage: string; channel: string; status: string; notice_level: number | null }>(
        'SELECT stage, channel, status, notice_level FROM ludy_finance.payment_reminder_log WHERE org_id = $1 AND party_id = $2',
        [o.orgId, p],
      )).rows,
    );
    expect(logRows).toEqual([{ stage: 'pre_due_3d', channel: 'email', status: 'queued', notice_level: null }]);

    // Repeat within 3 days without confirm -> ALREADY_REMINDED.
    await expect(
      execute(o, 'finance.payment_reminder.send', {
        partyId: p,
        stage: 'pre_due_3d',
        channel: 'email',
        level: d.level,
        total: d.total,
        invoiceKey: d.invoiceKey,
        subject: d.words.subject,
        greeting: d.words.greeting,
        lead: d.words.lead,
        closing: d.words.closing,
        payToId: null,
      }),
    ).rejects.toMatchObject({ code: 'ALREADY_REMINDED', status: 409 });

    // Partial payment makes the original draft stale -> STALE_REMINDER.
    await receipt(o, p, TODAY, '500000');
    await expect(
      execute(o, 'finance.payment_reminder.send', {
        partyId: p,
        stage: 'pre_due_3d',
        channel: 'email',
        level: d.level,
        total: d.total,
        invoiceKey: d.invoiceKey,
        subject: d.words.subject,
        greeting: d.words.greeting,
        lead: d.words.lead,
        closing: d.words.closing,
        payToId: null,
        confirm: true,
      }),
    ).rejects.toMatchObject({ code: 'STALE_REMINDER', status: 409 });
  });

  it('handles Zalo OA unconnected fallback and delivers via mock Zalo OA fetch + settles payment_reminder_log', async () => {
    const o = await org();
    const other = await org();
    const p = await customer(o, 'Công ty Zalo Test', 'zalo@example.test');
    await sale(o, p, '301', dated(0), '2000000');

    const d0 = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: p });
    expect(d0.stage).toBe('due');
    expect(d0.zaloAvailable).toBe(false);
    await expect(
      execute(o, 'finance.payment_reminder.send', {
        partyId: p,
        stage: 'due',
        channel: 'zalo_oa',
        level: d0.level,
        total: d0.total,
        invoiceKey: d0.invoiceKey,
        subject: d0.words.subject,
        greeting: d0.words.greeting,
        lead: d0.words.lead,
        closing: d0.words.closing,
        payToId: null,
      }),
    ).rejects.toMatchObject({ code: 'ZALO_OA_NOT_CONNECTED', status: 409 });

    // Seed a connected Zalo OA + sealed credential + linked customer conversation_identity.
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const connId = randomUUID();
    const sealed = broker.seal(
      JSON.stringify({ accessToken: 'zalo-oa-test-token-12345', refreshToken: 'zalo-oa-refresh-12345' }),
      { orgId: o.orgId, provider: 'zalo_oa', externalAccountId: 'oa_123456' },
    );
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'zalo_oa', 'oa_123456', 'Ludy Test OA', 'active', $3)`,
        [o.orgId, connId, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.credential (org_id, connection_id, key_id, envelope)
         VALUES ($1, $2, $3, $4)`,
        [o.orgId, connId, sealed.keyId, sealed.envelope],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, display_name, party_id)
         VALUES ($1, 'zalo_oa', 'zalo_user_98765', 'Anh Minh', $2)`,
        [o.orgId, p],
      );
    });

    const d = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: p });
    expect(d.zaloAvailable).toBe(true);
    expect(d.zaloUnavailableReason).toBeNull();

    const sent = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', {
      partyId: p,
      stage: 'due',
      channel: 'zalo_oa',
      level: d.level,
      total: d.total,
      invoiceKey: d.invoiceKey,
      subject: d.words.subject,
      greeting: d.words.greeting,
      lead: d.words.lead,
      closing: d.words.closing,
      payToId: null,
    });
    expect(sent.status).toBe('queued');
    expect(sent.channel).toBe('zalo_oa');
    expect(sent.logId).toBeTruthy();

    const text = formatZaloReminderText({
      greeting: `${d.words.greeting}\u200B\u0007`,
      lead: `${d.words.lead}\u202E`,
      closing: `${d.words.closing}\u0000`,
      draft: {
        ...d,
        payTo: [{ id: randomUUID(), bank: 'Vietcombank', number: '0011223344', holder: 'Công ty Nhắc Nợ', qr: null }],
      },
      payToId: null,
    });
    expect(text).toContain('2000000 VND');
    // payToId: null must omit bank account details even when draft.payTo is non-empty, and control/format chars are stripped.
    expect(text).not.toContain('0011223344');
    expect(text).not.toMatch(/\p{Cf}/u);
    expect(text).not.toContain('\u0000');
    expect(text).not.toContain('\u0007');

    // Tenant users (owner and member) are forbidden from calling system-only Zalo helpers directly.
    for (const user of [o.owner, o.member]) {
      await expect(query(o, 'finance.payment_reminder.zalo_target', { partyId: p }, user)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      await expect(
        execute(o, 'finance.payment_reminder.zalo_settle', { logId: sent.logId, status: 'sent', externalMessageId: 'spoof' }, user),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    const calls: Array<{ url: string; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ error: 0, message: 'Success', data: { message_id: 'zalo_msg_001' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const delivered = await deliverZaloPaymentReminder(
      { runtime: workerRt, broker, fetchImpl: mockFetch },
      { orgId: o.orgId, logId: sent.logId!, connectionId: connId, recipientId: 'zalo_user_98765', text },
    );
    expect(delivered).toEqual({ status: 'sent', externalMessageId: 'zalo_msg_001' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://openapi.zalo.me/v3.0/oa/message/cs');

    const settledRow = await admin(async (c) =>
      (await c.query<{ status: string; external_message_id: string | null }>(
        'SELECT status, external_message_id FROM ludy_finance.payment_reminder_log WHERE org_id = $1 AND id = $2',
        [o.orgId, sent.logId],
      )).rows[0],
    );
    expect(settledRow).toEqual({ status: 'sent', external_message_id: 'zalo_msg_001' });

    // Once settled, a second zalo_settle call cannot overwrite status or external_message_id.
    await expect(
      workerRt.execute(
        'finance.payment_reminder.zalo_settle',
        { logId: sent.logId!, status: 'failed', externalMessageId: null },
        { actor: { type: 'system', component: 'finance.payment_reminder.zalo' }, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'REMINDER_LOG_NOT_FOUND', status: 404 });

    // Failed Zalo HTTP response settles a queued log row to 'failed' (never stranded in 'queued').
    const sent2 = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', {
      partyId: p,
      stage: 'due',
      channel: 'zalo_oa',
      level: d.level,
      total: d.total,
      invoiceKey: d.invoiceKey,
      subject: d.words.subject,
      greeting: d.words.greeting,
      lead: d.words.lead,
      closing: d.words.closing,
      payToId: null,
      confirm: true,
    });
    const failFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: -213, message: 'User not following OA' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    const failedDelivery = await deliverZaloPaymentReminder(
      { runtime: workerRt, broker, fetchImpl: failFetch },
      { orgId: o.orgId, logId: sent2.logId!, connectionId: connId, recipientId: 'zalo_user_98765', text },
    );
    expect(failedDelivery).toEqual({ status: 'failed', externalMessageId: null });
    const failedRow = await admin(async (c) =>
      (await c.query<{ status: string; external_message_id: string | null }>(
        'SELECT status, external_message_id FROM ludy_finance.payment_reminder_log WHERE org_id = $1 AND id = $2',
        [o.orgId, sent2.logId],
      )).rows[0],
    );
    expect(failedRow).toEqual({ status: 'failed', external_message_id: null });

    // Cross-org isolation: other org cannot see o's customer or log.
    const otherList = await query<PaymentReminderList>(other, 'finance.payment_reminders.list', {});
    expect(otherList.customers).toEqual([]);
  });

  it('buckets 3d/7d/30d cadence stages, links active recurring invoice templates, attaches only ready Tingee snippets, and isolates tenants and legal entities (#13047)', async () => {
    const o = await org();
    const other = await org();

    const cUpcoming = await customer(o, 'Công ty Định Kỳ Sắp Hạn', 'upcoming@example.test');
    const cOver7 = await customer(o, 'Công ty Quá Hạn 7 Ngày', 'over7@example.test');
    const cOver30 = await customer(o, 'Công ty Quá Hạn 30 Ngày', 'over30@example.test');

    await sale(o, cUpcoming, '201', dated(-2), '1000000'); // upcoming_3d
    await sale(o, cOver7, '202', dated(10), '2500000'); // overdue_7d
    await sale(o, cOver30, '203', dated(35), '4000000'); // overdue_30d

    // Create a second legal entity in `o` to verify legal_entity_id scoping.
    const branchId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
         VALUES ($1, $2, 'Chi nhánh 2', false, $3)`,
        [o.orgId, branchId, o.owner],
      ),
    );

    const readyTemplateId = randomUUID();
    const sampleLinesJson = JSON.stringify([
      { description: 'Phí dịch vụ định kỳ', quantity: '1', unitPrice: '1000000', vatRate: '0' },
    ]);
    await admin(async (c) => {
      // Active recurring sales invoice schedule on o.entity for cUpcoming.
      await c.query(
        `INSERT INTO ludy_finance.recurring_sales_invoice
         (org_id, id, legal_entity_id, name, status, cadence, day_of_month, start_date, currency, buyer_kind, buyer_party_id, lines, attach_payment_link, created_by)
         VALUES ($1, $2, $3, 'Phí bảo trì hàng tháng', 'active', 'monthly', 5, '2026-01-01', 'VND', 'business', $4, $5::jsonb, true, $6)`,
        [o.orgId, readyTemplateId, o.entity, cUpcoming, sampleLinesJson, o.owner],
      );
      // Paused schedule on o.entity for cOver7 (must be excluded).
      await c.query(
        `INSERT INTO ludy_finance.recurring_sales_invoice
         (org_id, id, legal_entity_id, name, status, cadence, day_of_month, start_date, currency, buyer_kind, buyer_party_id, lines, attach_payment_link, created_by)
         VALUES ($1, $2, $3, 'Mẫu tạm dừng', 'paused', 'monthly', 10, '2026-01-01', 'VND', 'business', $4, $5::jsonb, false, $6)`,
        [o.orgId, randomUUID(), o.entity, cOver7, sampleLinesJson, o.owner],
      );
      // Active schedule on branchId for cOver30 (different legal_entity_id -> must NOT leak into o.entity).
      await c.query(
        `INSERT INTO ludy_finance.recurring_sales_invoice
         (org_id, id, legal_entity_id, name, status, cadence, day_of_month, start_date, currency, buyer_kind, buyer_party_id, lines, attach_payment_link, created_by)
         VALUES ($1, $2, $3, 'Mẫu chi nhánh 2', 'active', 'monthly', 15, '2026-01-01', 'VND', 'business', $4, $5::jsonb, true, $6)`,
        [o.orgId, randomUUID(), branchId, cOver30, sampleLinesJson, o.owner],
      );

      // Ready Tingee VA + ready Tingee payment link for cUpcoming.
      await c.query(
        `INSERT INTO ludy_finance.virtual_account_assignment
         (org_id, id, legal_entity_id, provider, scope_kind, reference_id, party_id, account_number, account_name, bank_code, status, dispatch_status, created_by)
         VALUES ($1, $2, $3, 'tingee', 'partner', $4::text, $4::uuid, '888877776666', 'CONG TY DINH KY', 'MB', 'active', 'ready', $5)`,
        [o.orgId, randomUUID(), o.entity, cUpcoming, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
         (org_id, id, legal_entity_id, provider, reference_kind, reference_id, party_id, amount, currency, status, dispatch_status, payment_url, bank_code, description, created_by)
         VALUES ($1, $2, $3, 'tingee', 'manual', $4::text, $4::uuid, 1000000, 'VND', 'pending', 'ready', 'https://pay.tingee.vn/i/upcoming201', 'MB', 'Thu tien HD 201', $5)`,
        [o.orgId, randomUUID(), o.entity, cUpcoming, o.owner],
      );

      // Unready VAs & intents for cOver7: queued, failed, PENDING-*, sandbox, expired, and unrelated invoice/quote scope (ALL must be strictly excluded).
      const unrelatedRefId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.virtual_account_assignment
         (org_id, id, legal_entity_id, provider, scope_kind, reference_id, party_id, account_number, account_name, bank_code, status, dispatch_status, created_by)
         VALUES
           ($1, $2, $3, 'tingee', 'partner', $4::text, $4::uuid, 'PENDING-001', 'CONG TY QUA HAN', 'MB', 'active', 'queued', $5),
           ($1, $6, $3, 'tingee', 'partner', $4::text, $4::uuid, '888811112222', 'CONG TY QUA HAN', 'MB', 'active', 'failed', $5),
           ($1, $7, $3, 'tingee', 'partner', $4::text, $4::uuid, 'PENDING-READY', 'CONG TY QUA HAN', 'MB', 'active', 'ready', $5),
           ($1, $8, $3, 'sandbox', 'partner', $4::text, $4::uuid, '888899990000', 'CONG TY QUA HAN', 'MB', 'active', 'ready', $5),
           ($1, $9, $3, 'tingee', 'invoice', $10::text, $4::uuid, '888855556666', 'UNRELATED INVOICE VA', 'MB', 'active', 'ready', $5)`,
        [o.orgId, randomUUID(), o.entity, cOver7, o.owner, randomUUID(), randomUUID(), randomUUID(), randomUUID(), unrelatedRefId],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
         (org_id, id, legal_entity_id, provider, reference_kind, reference_id, party_id, amount, currency, status, dispatch_status, payment_url, bank_code, expires_at, description, created_by)
         VALUES
           ($1, $2, $3, 'tingee', 'manual', $4::text, $4::uuid, 2500000, 'VND', 'pending', 'queued', 'https://pay.tingee.vn/i/queued202', 'MB', NULL, 'Queued', $5),
           ($1, $6, $3, 'sandbox', 'manual', $4::text, $4::uuid, 2500000, 'VND', 'pending', 'ready', 'https://sandbox.tingee.ludy.local/pay/sbx', 'MB', NULL, 'Sandbox', $5),
           ($1, $7, $3, 'tingee', 'manual', $4::text, $4::uuid, 2500000, 'VND', 'pending', 'ready', 'https://pay.tingee.vn/i/expired202', 'MB', now() - interval '1 hour', 'Expired', $5),
           ($1, $8, $3, 'tingee', 'quote', $9::text, $4::uuid, 2500000, 'VND', 'pending', 'ready', 'https://pay.tingee.vn/i/quote202', 'MB', NULL, 'Unrelated quote', $5),
           ($1, $10, $3, 'tingee', 'manual', $4::text, $4::uuid, 999000, 'VND', 'pending', 'ready', 'https://pay.tingee.vn/i/wrongamount202', 'MB', NULL, 'Mismatched amount', $5)`,
        [o.orgId, randomUUID(), o.entity, cOver7, o.owner, randomUUID(), randomUUID(), randomUUID(), unrelatedRefId, randomUUID()],
      );

      // Ready Tingee VA on branchId for cOver30 (different legal_entity_id -> must NOT leak into o.entity).
      await c.query(
        `INSERT INTO ludy_finance.virtual_account_assignment
         (org_id, id, legal_entity_id, provider, scope_kind, reference_id, party_id, account_number, account_name, bank_code, status, dispatch_status, created_by)
         VALUES ($1, $2, $3, 'tingee', 'partner', $4::text, $4::uuid, '888833334444', 'BRANCH VA', 'VCB', 'active', 'ready', $5)`,
        [o.orgId, randomUUID(), branchId, cOver30, o.owner],
      );
    });

    const listed = await query<PaymentReminderList>(o, 'finance.payment_reminders.list', { legalEntityId: o.entity });
    expect(listed.cadenceSummary).toEqual({
      upcoming_3d: {
        stage: 'upcoming_3d',
        count: 1,
        total: '1000000',
        partyIds: [cUpcoming],
        recurringCount: 1,
        readySnippetCount: 1,
      },
      overdue_7d: {
        stage: 'overdue_7d',
        count: 1,
        total: '2500000',
        partyIds: [cOver7],
        recurringCount: 0,
        readySnippetCount: 0,
      },
      overdue_30d: {
        stage: 'overdue_30d',
        count: 1,
        total: '4000000',
        partyIds: [cOver30],
        recurringCount: 0,
        readySnippetCount: 0,
      },
      totalCount: 3,
      totalAmount: '7500000',
    });

    const byId = new Map(listed.customers.map((c) => [c.partyId, c]));
    expect(byId.get(cUpcoming)?.cadenceStage).toBe('upcoming_3d');
    expect(byId.get(cUpcoming)?.recurringTemplate).toEqual({
      id: readyTemplateId,
      label: 'Phí bảo trì hàng tháng',
      frequency: 'monthly',
      dayOfMonth: 5,
    });
    expect(byId.get(cUpcoming)?.collectionSnippet).toMatchObject({
      paymentUrl: 'https://pay.tingee.vn/i/upcoming201',
      vaBankCode: 'MB',
      vaAccountNumber: '888877776666',
      vaAccountName: 'CONG TY DINH KY',
    });

    expect(byId.get(cOver7)?.cadenceStage).toBe('overdue_7d');
    expect(byId.get(cOver7)?.recurringTemplate).toBeNull();
    expect(byId.get(cOver7)?.collectionSnippet).toBeNull();

    expect(byId.get(cOver30)?.cadenceStage).toBe('overdue_30d');
    expect(byId.get(cOver30)?.recurringTemplate).toBeNull();
    expect(byId.get(cOver30)?.collectionSnippet).toBeNull();

    // Draft also carries cadenceStage, recurringTemplate, and ready Tingee collectionSnippet.
    const draftUpcoming = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', {
      partyId: cUpcoming,
      legalEntityId: o.entity,
    });
    expect(draftUpcoming.cadenceStage).toBe('upcoming_3d');
    expect(draftUpcoming.recurringTemplate?.id).toBe(readyTemplateId);
    expect(draftUpcoming.collectionSnippet?.vaAccountNumber).toBe('888877776666');

    // Multi-invoice combined reminder must NOT attach a single-invoice Tingee payment intent (amount mismatch).
    await sale(o, cOver30, '204', dated(40), '1500000');
    const cOver30DocId = await admin(async (c) =>
      (await c.query<{ id: string }>(
        "SELECT id FROM ludy_finance.purchase_document WHERE org_id = $1 AND legal_entity_id = $2 AND party_id = $3 AND invoice_number = '204'",
        [o.orgId, o.entity, cOver30],
      )).rows[0]!.id,
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
         (org_id, id, legal_entity_id, provider, reference_kind, reference_id, party_id, amount, currency, status, dispatch_status, payment_url, bank_code, description, created_by)
         VALUES ($1, $2, $3, 'tingee', 'invoice', $4, $5, 1500000, 'VND', 'pending', 'ready', 'https://pay.tingee.vn/i/single204', 'MB', 'Single invoice 204', $6)`,
        [o.orgId, randomUUID(), o.entity, cOver30DocId, cOver30, o.owner],
      ),
    );
    const listedMulti = await query<PaymentReminderList>(o, 'finance.payment_reminders.list', { legalEntityId: o.entity });
    const multiOver30 = listedMulti.customers.find((c) => c.partyId === cOver30);
    expect(multiOver30?.invoiceCount).toBe(2);
    expect(multiOver30?.total).toBe('5500000');
    expect(multiOver30?.collectionSnippet).toBeNull();

    // Cross-org isolation: other org sees empty cadenceSummary and zero customers.
    const otherListed = await query<PaymentReminderList>(other, 'finance.payment_reminders.list', {});
    expect(otherListed.customers).toEqual([]);
    expect(otherListed.cadenceSummary?.totalCount).toBe(0);
    expect(otherListed.cadenceSummary?.totalAmount).toBe('0');
  });
});
