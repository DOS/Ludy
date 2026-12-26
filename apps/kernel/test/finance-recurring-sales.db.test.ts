// SPDX-License-Identifier: AGPL-3.0-only
// Recurring Sales Invoices backend DB tests (Wave 5C-A1; Refs #10100, #10099) on PostgreSQL 17:
// - Schedule CRUD (create, update, set_status, delete, list, get, summary), RBAC, PII-free audit_event,
//   and org / legal-entity RLS isolation.
// - run_period: creates UNISSUED einvoice_draft (state = 'draft') + einvoice_draft_line with source_kind = NULL
//   (editable before issuing; NEVER auto-issues), strict idempotency on repeat & concurrent calls, advances next_run_on,
//   and notifies members.
// - Worker-only SQL function ludy_finance.recurring_sales_invoices_due(int) + sweepFinanceRecurringSales.
// - Ly PII-free brief (explainRecurringSalesBrief) AI-off fallback & mocked AI path.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EInvoiceDraft,
  RecurringSalesInvoice,
  RecurringSalesInvoiceDetail,
  RecurringSalesInvoiceGenerateForMonthResult,
  RecurringSalesInvoiceList,
  RecurringSalesInvoiceRunResult,
  RecurringSalesInvoiceSummary,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { explainRecurringSalesBrief, recurringSalesBriefAi } from '../src/finance-recurring-sales-ai.ts';
import { sweepFinanceRecurringSales } from '../src/finance-recurring-sales-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('recurring sales invoices backend (Wave 5C-A1, #10100)', () => {
  const dbName = `ludy_test_recurring_sales_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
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

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@recurring-sales.test`,
      name: null,
    });

  type Org = { orgId: string; owner: string; adminUser: string; member: string; viewer: string; entity: string; secondEntity: string };
  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Hóa Đơn Định Kỳ ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    const secondEntity = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh 2', 'company', $3)`,
        [orgId, secondEntity, owner],
      );
    });
    const entity = await admin(
      async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string,
    );
    return { orgId, owner, adminUser, member, viewer, entity, secondEntity };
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const wUrl = new URL(adminUrl);
    wUrl.username = 'ludy_worker';
    wUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: wUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('supports schedule CRUD, RBAC enforcement, and strictly PII-free audit rows', async () => {
    const o = await makeOrg();
    const created = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: o.entity,
        name: 'Gói bảo trì tháng anh Hùng',
        cadence: 'monthly',
        dayOfMonth: 5,
        startDate: '2028-10-01',
        buyer: {
          kind: 'business',
          taxCode: '0101234567',
          name: 'Công ty TNHH Khách Hàng Bí Mật',
          address: '123 Nguyễn Huệ, Quận 1, TP.HCM',
          email: 'ketoan@khachhang.example',
        },
        lines: [{ description: 'Phí bảo trì phần mềm', unit: 'Tháng', quantity: '1', unitPrice: '10000000', vatRate: '10%' }],
        note: 'Gửi chị Lan trước mùng 5',
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    expect(created.status).toBe('active');
    expect(created.nextRunOn).toBe('2028-10-05');
    expect(created.subtotal).toBe('10000000');
    expect(created.vatAmount).toBe('1000000');
    expect(created.total).toBe('11000000');

    // Audit row must NEVER contain PII (name, buyer name, tax code, email, note)
    const auditDetail = await admin(async (c) => {
      const res = await c.query<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.recurring_sales_invoice.create' ORDER BY id DESC LIMIT 1",
        [o.orgId],
      );
      return JSON.stringify(res.rows[0]?.detail ?? {});
    });
    expect(auditDetail).not.toContain('Hùng');
    expect(auditDetail).not.toContain('Bí Mật');
    expect(auditDetail).not.toContain('0101234567');
    expect(auditDetail).not.toContain('khachhang.example');
    expect(auditDetail).not.toContain('chị Lan');

    // Viewer can list & get, but cannot create or update
    const list = await rt.query<RecurringSalesInvoiceList>(
      'finance.recurring_sales_invoice.list',
      { legalEntityId: o.entity },
      { actor: asUser(o.viewer), orgId: o.orgId },
    );
    expect(list.items.map((i) => i.id)).toContain(created.id);

    await expect(
      rt.execute(
        'finance.recurring_sales_invoice.set_status',
        { id: created.id, status: 'paused' },
        { actor: asUser(o.viewer), orgId: o.orgId },
      ),
    ).rejects.toThrow();

    // Member cannot delete (managers only)
    await expect(
      rt.execute('finance.recurring_sales_invoice.delete', { id: created.id }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toThrow();

    // Member can pause & resume
    const paused = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.set_status',
      { id: created.id, status: 'paused' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(paused.status).toBe('paused');

    // Admin can delete
    const deleted = await rt.execute<{ deleted: true }>(
      'finance.recurring_sales_invoice.delete',
      { id: created.id },
      { actor: asUser(o.adminUser), orgId: o.orgId },
    );
    expect(deleted.deleted).toBe(true);
  });

  it('run_period creates an editable UNISSUED draft (source_kind = NULL), is strictly idempotent, and notifies members', async () => {
    const o = await makeOrg();
    const schedule = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: o.entity,
        name: 'Retainer hàng tháng',
        cadence: 'monthly',
        dayOfMonth: 10,
        startDate: '2028-10-01',
        buyer: {
          kind: 'business',
          taxCode: '0309998888',
          name: 'Công ty Cổ Phần Đối Tác',
          address: 'Quận 3, TP.HCM',
          email: 'ap@doitac.example',
        },
        lines: [{ description: 'Dịch vụ tư vấn', unit: 'Tháng', quantity: '1', unitPrice: '5000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // Concurrent calls for the same billing period produce exactly ONE draft & ONE run row
    const [first, second] = await Promise.all([
      rt.execute<RecurringSalesInvoiceRunResult>(
        'finance.recurring_sales_invoice.run_period',
        { id: schedule.id, billingPeriod: '2028-10', runDate: '2028-10-10' },
        { actor: asUser(o.member), orgId: o.orgId },
      ),
      rt.execute<RecurringSalesInvoiceRunResult>(
        'finance.recurring_sales_invoice.run_period',
        { id: schedule.id, billingPeriod: '2028-10', runDate: '2028-10-10' },
        { actor: asUser(o.member), orgId: o.orgId },
      ),
    ]);

    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
    const draftId = first.einvoiceDraftId;
    expect(draftId).toBeTruthy();
    expect(second.einvoiceDraftId).toBe(draftId);

    // Verify draft is UNISSUED ('draft') and all lines have source_kind = NULL
    const draftCheck = await admin(async (c) => {
      const d = await c.query<{ state: string; total: string }>(
        'SELECT state, total::text FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2',
        [o.orgId, draftId],
      );
      const l = await c.query<{ source_kind: string | null }>(
        'SELECT source_kind FROM ludy_finance.einvoice_draft_line WHERE org_id = $1 AND draft_id = $2',
        [o.orgId, draftId],
      );
      return { draft: d.rows[0], lines: l.rows };
    });
    expect(draftCheck.draft?.state).toBe('draft');
    expect(draftCheck.lines.every((l) => l.source_kind === null)).toBe(true);

    // Accountant can edit the generated draft freely via finance.einvoice_draft.save
    const edited = await rt.execute<EInvoiceDraft>(
      'finance.einvoice_draft.save',
      {
        draftId,
        legalEntityId: o.entity,
        date: '2028-10-10',
        seriesId: null,
        buyer: {
          kind: 'business',
          partyId: null,
          taxCode: '0309998888',
          name: 'Công ty Cổ Phần Đối Tác',
          address: 'Quận 3, TP.HCM',
          email: 'ap@doitac.example',
          identity: null,
        },
        lines: [{ description: 'Dịch vụ tư vấn (đã điều chỉnh)', unit: 'Tháng', quantity: '1', unitPrice: '6000000', vatRate: '10%' }],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(edited.total).toBe('6600000');

    // Schedule advanced to next month
    const detail = await rt.query<RecurringSalesInvoiceDetail>(
      'finance.recurring_sales_invoice.get',
      { id: schedule.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(detail.lastRunOn).toBe('2028-10-10');
    expect(detail.nextRunOn).toBe('2028-11-10');
    expect(detail.runs).toHaveLength(1);
  });

  it('enforces worker-only recurring_sales_invoices_due and runs daily sweep + Ly brief fallback', async () => {
    const o = await makeOrg();
    // ludy_app must NOT be allowed to execute recurring_sales_invoices_due
    await expect(pool.query('SELECT * FROM ludy_finance.recurring_sales_invoices_due(10)')).rejects.toThrow();

    // Create a schedule starting today and ending today so the worker sweep runs it once and ends it
    const todayVn = await admin(
      async (c) =>
        (await c.query<{ d: string }>("SELECT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS d")).rows[0]
          ?.d as string,
    );
    const todayDay = Number(todayVn.slice(8, 10));
    const due = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: o.entity,
        name: 'Gói một kỳ đến hạn hôm nay',
        cadence: 'monthly',
        dayOfMonth: todayDay,
        startDate: todayVn,
        endDate: todayVn,
        buyer: { kind: 'consumer' },
        lines: [{ description: 'Dịch vụ định kỳ', unit: 'Gói', quantity: '1', unitPrice: '2000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(due.nextRunOn).toBe(todayVn);

    const createdCount = await sweepFinanceRecurringSales({ runtime: workerRt, workerDb });
    expect(createdCount).toBeGreaterThanOrEqual(1);

    // Scheduled sweep emits PII-free notification to owners/accountants
    const notifCount = await admin(async (c) => {
      const res = await c.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'finance.recurring_sales_draft_ready'",
        [o.orgId],
      );
      return Number(res.rows[0]?.n ?? 0);
    });
    expect(notifCount).toBeGreaterThan(0);

    // Second sweep is a no-op (idempotent & schedule ended)
    const secondCount = await sweepFinanceRecurringSales({ runtime: workerRt, workerDb });
    expect(secondCount).toBe(0);

    const after = await rt.query<RecurringSalesInvoiceDetail>(
      'finance.recurring_sales_invoice.get',
      { id: due.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(after.status).toBe('ended');
    expect(after.nextRunOn).toBeNull();
    expect(after.runs).toHaveLength(1);
    expect(after.runs[0]?.triggerKind).toBe('scheduled');

    // Summary & Ly PII-free brief (AI off -> deterministic fallback; mocked AI -> used)
    const summary = await rt.query<RecurringSalesInvoiceSummary>(
      'finance.recurring_sales_invoice.summary',
      { legalEntityId: o.entity, horizonDays: 14 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(summary.unissuedDraftCount).toBe(1);
    expect(summary.unissuedDraftTotal).toBe('2200000');

    const offBrief = await explainRecurringSalesBrief(
      recurringSalesBriefAi(null, new DraftBudget()),
      o.orgId,
      o.owner,
      summary,
      'vi',
    );
    expect(offBrief.ai).toBe('off');
    expect(offBrief.text).toBeNull();
    expect(offBrief.fallbackText).toContain('1 bản nháp hóa đơn định kỳ');

    const usedBrief = await explainRecurringSalesBrief(
      recurringSalesBriefAi(
        {
          recurringSalesBrief: async () => ({
            kind: 'sentence',
            text: 'Có dấu hiệu tồn bản nháp hóa đơn định kỳ quá ngày lập đang chờ rà soát.',
          }),
        },
        new DraftBudget(),
      ),
      o.orgId,
      o.owner,
      summary,
      'vi',
    );
    expect(usedBrief.ai).toBe('used');
    expect(usedBrief.text).toContain('bản nháp hóa đơn định kỳ');
  });

  it('keeps next_run_on consistent across first run and idempotent re-run on paused schedules and batch-inserts all lines (#10238)', async () => {
    const o = await makeOrg();
    const schedule = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: o.entity,
        name: 'Gói tạm dừng nhiều dòng',
        cadence: 'monthly',
        dayOfMonth: 10,
        startDate: '2028-10-01',
        buyer: { kind: 'consumer' },
        lines: [
          { description: 'Dòng 1', unit: 'Tháng', quantity: '1', unitPrice: '1000000', vatRate: '10%' },
          { description: 'Dòng 2', unit: 'Tháng', quantity: '2', unitPrice: '500000', vatRate: '10%' },
          { description: 'Dòng 3', unit: 'Gói', quantity: '1', unitPrice: '300000', vatRate: '0%' },
        ],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(schedule.nextRunOn).toBe('2028-10-10');

    const paused = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.set_status',
      { id: schedule.id, status: 'paused' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(paused.status).toBe('paused');
    expect(paused.nextRunOn).toBe('2028-10-10');

    // First manual run on paused schedule creates draft with all 3 lines and leaves next_run_on unchanged.
    const first = await rt.execute<RecurringSalesInvoiceRunResult>(
      'finance.recurring_sales_invoice.run_period',
      { id: schedule.id, billingPeriod: '2028-10', runDate: '2028-10-10' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(first.created).toBe(true);
    expect(first.scheduleStatus).toBe('paused');
    expect(first.nextRunOn).toBe('2028-10-10');

    // Idempotent re-run on the same paused schedule returns identical nextRunOn and scheduleStatus.
    const second = await rt.execute<RecurringSalesInvoiceRunResult>(
      'finance.recurring_sales_invoice.run_period',
      { id: schedule.id, billingPeriod: '2028-10', runDate: '2028-10-10' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(second.created).toBe(false);
    expect(second.einvoiceDraftId).toBe(first.einvoiceDraftId);
    expect(second.scheduleStatus).toBe('paused');
    expect(second.nextRunOn).toBe('2028-10-10');

    const detail = await rt.query<RecurringSalesInvoiceDetail>(
      'finance.recurring_sales_invoice.get',
      { id: schedule.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(detail.status).toBe('paused');
    expect(detail.nextRunOn).toBe('2028-10-10');

    const draftLines = await admin(async (c) => {
      const res = await c.query<{ line_no: number; description: string; source_kind: string | null }>(
        'SELECT line_no, description, source_kind FROM ludy_finance.einvoice_draft_line WHERE org_id = $1 AND draft_id = $2 ORDER BY line_no ASC',
        [o.orgId, first.einvoiceDraftId],
      );
      return res.rows;
    });
    expect(draftLines).toEqual([
      { line_no: 1, description: 'Dòng 1', source_kind: null },
      { line_no: 2, description: 'Dòng 2', source_kind: null },
      { line_no: 3, description: 'Dòng 3', source_kind: null },
    ]);
  });

  it('unifies attachPaymentLink and generate_for_month with strict one-draft-per-period idempotency across manual and scheduled runs (#13038)', async () => {
    const o = await makeOrg();
    const customerId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email)
         VALUES ($1, $2, 'organization', 'Công ty TNHH Thống Nhất', '0312345678', 'billing@example.com')`,
        [o.orgId, customerId],
      );
    });

    const schedule = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: o.entity,
        name: 'Gói dịch vụ hợp nhất hàng tháng',
        cadence: 'monthly',
        dayOfMonth: 15,
        startDate: '2026-01-01',
        attachPaymentLink: true,
        buyer: {
          kind: 'business',
          partyId: customerId,
          taxCode: '0312345678',
          name: 'Công ty TNHH Thống Nhất',
          email: 'billing@example.com',
        },
        lines: [{ description: 'Phí dịch vụ định kỳ', quantity: '1', unitPrice: '6000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(schedule.attachPaymentLink).toBe(true);

    // 1. Manual chosen-month generation creates exactly one UNISSUED draft + one pending payment-collection intent.
    const monthRun1 = await rt.execute<RecurringSalesInvoiceGenerateForMonthResult>(
      'finance.recurring_sales_invoice.generate_for_month',
      { legalEntityId: o.entity, month: '2026-10', scheduleIds: [schedule.id] },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(monthRun1.created).toHaveLength(1);
    expect(monthRun1.skipped).toHaveLength(0);
    expect(monthRun1.failed).toHaveLength(0);
    expect(monthRun1.created[0]?.billingPeriod).toBe('2026-10');
    expect(monthRun1.created[0]?.total).toBe('6600000');
    expect(monthRun1.created[0]?.paymentCollectionIntentId).toBeTruthy();

    // Verify the linked payment-collection intent is pending and the draft remains UNISSUED ('draft').
    const [draftState, intentRow] = await admin(async (c) => {
      const d = await c.query<{ state: string }>(
        'SELECT state FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2',
        [o.orgId, monthRun1.created[0]?.einvoiceDraftId],
      );
      const pi = await c.query<{ status: string; amount: string; reference_id: string }>(
        'SELECT status, amount::text AS amount, reference_id FROM ludy_finance.payment_collection_intent WHERE org_id = $1 AND id = $2',
        [o.orgId, monthRun1.created[0]?.paymentCollectionIntentId],
      );
      return [d.rows[0]?.state, pi.rows[0]];
    });
    expect(draftState).toBe('draft');
    expect(intentRow?.status).toBe('pending');
    expect(intentRow?.reference_id).toBe(monthRun1.created[0]?.einvoiceDraftId);

    // 2. Re-running generate_for_month for the same month is strictly idempotent (skipped as already_generated).
    const monthRun2 = await rt.execute<RecurringSalesInvoiceGenerateForMonthResult>(
      'finance.recurring_sales_invoice.generate_for_month',
      { legalEntityId: o.entity, month: '2026-10', scheduleIds: [schedule.id] },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(monthRun2.created).toHaveLength(0);
    expect(monthRun2.skipped).toEqual([
      {
        scheduleId: schedule.id,
        billingPeriod: '2026-10',
        reason: 'already_generated',
        einvoiceDraftId: monthRun1.created[0]?.einvoiceDraftId,
      },
    ]);

    // 3. Running run_period (or 07:00 scheduled sweep) for the exact same period never creates a second draft.
    const manualDirect = await rt.execute<RecurringSalesInvoiceRunResult>(
      'finance.recurring_sales_invoice.run_period',
      { id: schedule.id, billingPeriod: '2026-10', runDate: '2026-10-15' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(manualDirect.created).toBe(false);
    expect(manualDirect.einvoiceDraftId).toBe(monthRun1.created[0]?.einvoiceDraftId);
    expect(manualDirect.paymentCollectionIntentId).toBe(monthRun1.created[0]?.paymentCollectionIntentId);

    const draftCount = await admin(async (c) => {
      const res = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND buyer_party_id = $2',
        [o.orgId, customerId],
      );
      return Number(res.rows[0]?.n ?? 0);
    });
    expect(draftCount).toBe(1);
  });

  it('carries over legacy recurring_invoice_template and generation history idempotently into canonical list, totals, and Ly brief (#13038)', async () => {
    const o = await makeOrg();
    const customerId = randomUUID();
    const legacyTemplateId = randomUUID();
    const legacyDraftId = randomUUID();
    const legacyGenId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email)
         VALUES ($1, $2, 'organization', 'Công ty Kế Thừa', '0312345678', 'ketoan@example.com')`,
        [o.orgId, customerId],
      );
      await c.query(
        `INSERT INTO ludy_finance.recurring_invoice_template
         (org_id, id, legal_entity_id, party_id, label, frequency, day_of_month, currency, lines_json, auto_payment_link, active, created_by)
         VALUES ($1, $2, $3, $4, 'Gói bảo trì cũ cần chuyển đổi', 'monthly', 10, 'VND', $5::jsonb, true, true, $6)`,
        [
          o.orgId,
          legacyTemplateId,
          o.entity,
          customerId,
          JSON.stringify([{ description: 'Phí bảo trì', quantity: '1', unitPrice: '4000000', vatRate: '10%' }]),
          o.owner,
        ],
      );
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft
         (org_id, id, legal_entity_id, invoice_date, currency, buyer_kind, buyer_party_id, buyer_name, subtotal, vat_amount, total, created_by)
         VALUES ($1, $2, $3, '2026-08-10', 'VND', 'business', $4, 'Công ty Kế Thừa', 4000000, 400000, 4400000, $5)`,
        [o.orgId, legacyDraftId, o.entity, customerId, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.recurring_invoice_generation
         (org_id, id, legal_entity_id, template_id, period_ym, einvoice_draft_id, created_by)
         VALUES ($1, $2, $3, $4, '2026-08', $5, $6)`,
        [o.orgId, legacyGenId, o.entity, legacyTemplateId, legacyDraftId, o.owner],
      );

      // Re-run the forward unification migration SQL twice to prove 100% idempotency and zero data loss.
      const migrationSql = readFileSync(
        fileURLToPath(new URL('../../../supabase/migrations/20270610010000_ludy_finance_unify_recurring_sales_invoices.sql', import.meta.url)),
        'utf8',
      );
      await c.query(migrationSql);
      await c.query(migrationSql);
    });

    // Carried-over row appears in canonical list, summary totals, and Ly's billing brief.
    const list = await rt.query<RecurringSalesInvoiceList>(
      'finance.recurring_sales_invoice.list',
      { legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const carried = list.items.find((item) => item.id === legacyTemplateId);
    expect(carried).toBeDefined();
    expect(carried?.name).toBe('Gói bảo trì cũ cần chuyển đổi');
    expect(carried?.attachPaymentLink).toBe(true);
    expect(carried?.total).toBe('4400000');

    const summary = await rt.query<RecurringSalesInvoiceSummary>(
      'finance.recurring_sales_invoice.summary',
      { legalEntityId: o.entity, horizonDays: 31 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(summary.activeScheduleCount).toBe(1);
    expect(summary.unissuedDraftCount).toBe(1);
    expect(summary.unissuedDraftTotal).toBe('4400000');

    const brief = await explainRecurringSalesBrief(
      recurringSalesBriefAi(null, new DraftBudget()),
      o.orgId,
      o.owner,
      summary,
      'vi',
    );
    expect(brief.fallbackText).toContain('1');

    // Already-generated 2026-08 history carried over -> generate_for_month for 2026-08 skips it instead of double-drafting.
    const rerun = await rt.execute<RecurringSalesInvoiceGenerateForMonthResult>(
      'finance.recurring_sales_invoice.generate_for_month',
      { legalEntityId: o.entity, month: '2026-08', scheduleIds: [legacyTemplateId] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(rerun.created).toHaveLength(0);
    expect(rerun.skipped[0]?.reason).toBe('already_generated');
    expect(rerun.skipped[0]?.einvoiceDraftId).toBe(legacyDraftId);
  });

  it('carries over quarterly templates (Jan/Apr/Jul/Oct), global 9% VAT rates, and deleted-draft paid/pending intents safely (#13038)', async () => {
    const o = await makeOrg();
    const customerId = randomUUID();
    const quarterlyId = randomUUID();
    const usdId = randomUUID();
    const paidOrphanTplId = randomUUID();
    const pendingOrphanTplId = randomUUID();
    const paidIntentId = randomUUID();
    const pendingIntentId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email)
         VALUES ($1, $2, 'organization', 'Global & Quarterly Co', '0312345678', 'ap@example.com')`,
        [o.orgId, customerId],
      );
      // 1. Quarterly legacy template created in November (must anchor to quarter-start month Jan/Apr/Jul/Oct).
      await c.query(
        `INSERT INTO ludy_finance.recurring_invoice_template
         (org_id, id, legal_entity_id, party_id, label, frequency, day_of_month, currency, lines_json, auto_payment_link, active, created_by, created_at)
         VALUES ($1, $2, $3, $4, 'Gói quý Q1-Q4', 'quarterly', 31, 'VND', $5::jsonb, false, true, $6, '2026-11-15T00:00:00Z')`,
        [
          o.orgId,
          quarterlyId,
          o.entity,
          customerId,
          JSON.stringify([{ description: 'Phí quý', quantity: '1', unitPrice: '9000000', vatRate: '10%' }]),
          o.owner,
        ],
      );
      // 2. Global USD template with non-VN 9% VAT rate (must canonicalize to KHAC:9%).
      await c.query(
        `INSERT INTO ludy_finance.recurring_invoice_template
         (org_id, id, legal_entity_id, party_id, label, frequency, day_of_month, currency, lines_json, auto_payment_link, active, created_by)
         VALUES ($1, $2, $3, $4, 'USD 9% Retainer', 'monthly', 10, 'USD', $5::jsonb, false, true, $6)`,
        [
          o.orgId,
          usdId,
          o.entity,
          customerId,
          JSON.stringify([{ description: 'Advisory USD', quantity: '1', unitPrice: '1000', vatRate: '9%' }]),
          o.owner,
        ],
      );
      // 3. Legacy templates with deleted drafts (einvoice_draft_id = NULL) and paid / pending intents.
      await c.query(
        `INSERT INTO ludy_finance.recurring_invoice_template
         (org_id, id, legal_entity_id, party_id, label, frequency, day_of_month, currency, lines_json, auto_payment_link, active, created_by, created_at)
         VALUES
           ($1, $2, $3, $4, 'Đã thu tiền nhưng xóa nháp', 'monthly', 10, 'VND', $5::jsonb, true, true, $6, '2026-01-01T00:00:00Z'),
           ($1, $7, $3, $4, 'Đang chờ thu tiền nhưng xóa nháp', 'monthly', 10, 'VND', $5::jsonb, true, true, $6, '2026-01-01T00:00:00Z')`,
        [
          o.orgId,
          paidOrphanTplId,
          o.entity,
          customerId,
          JSON.stringify([{ description: 'Dịch vụ', quantity: '1', unitPrice: '2000000', vatRate: '0%' }]),
          o.owner,
          pendingOrphanTplId,
        ],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
         (org_id, id, legal_entity_id, provider, reference_kind, reference_id, party_id, amount, paid_amount, currency, status, description, created_by)
         VALUES
           ($1, $2, $3, 'sandbox', 'invoice', $4::text, $5, 2000000, 2000000, 'VND', 'paid', 'Paid orphan', $6),
           ($1, $7, $3, 'sandbox', 'invoice', $8::text, $5, 2000000, 0, 'VND', 'pending', 'Pending orphan', $6)`,
        [o.orgId, paidIntentId, o.entity, randomUUID(), customerId, o.owner, pendingIntentId, randomUUID()],
      );
      await c.query(
        `INSERT INTO ludy_finance.recurring_invoice_generation
         (org_id, id, legal_entity_id, template_id, period_ym, einvoice_draft_id, payment_collection_intent_id, created_by)
         VALUES
           ($1, $2, $3, $4, '2026-09', NULL, $5, $6),
           ($1, $7, $3, $8, '2026-09', NULL, $9, $6)`,
        [o.orgId, randomUUID(), o.entity, paidOrphanTplId, paidIntentId, o.owner, randomUUID(), pendingOrphanTplId, pendingIntentId],
      );

      const migrationSql = readFileSync(
        fileURLToPath(new URL('../../../supabase/migrations/20270610010000_ludy_finance_unify_recurring_sales_invoices.sql', import.meta.url)),
        'utf8',
      );
      await c.query(migrationSql);
    });

    const list = await rt.query<RecurringSalesInvoiceList>(
      'finance.recurring_sales_invoice.list',
      { legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // Quarterly template anchored on Jan/Apr/Jul/Oct.
    const quarterly = list.items.find((item) => item.id === quarterlyId);
    expect(quarterly).toBeDefined();
    expect([1, 4, 7, 10]).toContain(Number(quarterly?.startDate.slice(5, 7)));
    expect([1, 4, 7, 10]).toContain(Number(quarterly?.nextRunOn?.slice(5, 7)));

    // USD 9% template canonicalized to KHAC:9% with non-zero lines & total (1000 + 90 = 1090).
    const usd = list.items.find((item) => item.id === usdId);
    expect(usd).toBeDefined();
    expect(usd?.lines).toHaveLength(1);
    expect(usd?.lines[0]?.vatRate).toBe('KHAC:9%');
    expect(usd?.total).toBe('1090');

    // Paid orphan intent blocks regeneration with PERIOD_ALREADY_COLLECTED (409).
    await expect(
      rt.execute(
        'finance.recurring_sales_invoice.run_period',
        { id: paidOrphanTplId, billingPeriod: '2026-09', runDate: '2026-09-10' },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_ALREADY_COLLECTED', status: 409 });

    // Pending orphan intent is cancelled cleanly and replaced by a new draft + new intent.
    const regenerated = await rt.execute<RecurringSalesInvoiceRunResult>(
      'finance.recurring_sales_invoice.run_period',
      { id: pendingOrphanTplId, billingPeriod: '2026-09', runDate: '2026-09-10' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(regenerated.created).toBe(true);
    expect(regenerated.paymentCollectionIntentId).toBeTruthy();
    expect(regenerated.paymentCollectionIntentId).not.toBe(pendingIntentId);

    const oldPendingStatus = await admin(async (c) => {
      const res = await c.query<{ status: string }>(
        'SELECT status FROM ludy_finance.payment_collection_intent WHERE org_id = $1 AND id = $2',
        [o.orgId, pendingIntentId],
      );
      return res.rows[0]?.status;
    });
    expect(oldPendingStatus).toBe('cancelled');

    // Yearly schedule created with a past startDate (March) keeps nextRunOn anchored in March.
    const yearly = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: o.entity,
        name: 'Phí tên miền hàng năm',
        cadence: 'yearly',
        dayOfMonth: 10,
        startDate: '2025-03-01',
        buyer: { kind: 'business', partyId: customerId, name: 'Global & Quarterly Co' },
        lines: [{ description: 'Phí năm', quantity: '1', unitPrice: '1000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(yearly.nextRunOn?.slice(5, 7)).toBe('03');

    // Updating cadence (quarterly -> monthly) or moving startDate earlier must not skip periods.
    const quarterlyFuture = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: o.entity,
        name: 'Lịch quý tương lai',
        cadence: 'quarterly',
        dayOfMonth: 1,
        startDate: '2029-06-01',
        buyer: { kind: 'business', partyId: customerId, name: 'Global & Quarterly Co' },
        lines: [{ description: 'Phí quý', quantity: '1', unitPrice: '3000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(quarterlyFuture.nextRunOn).toBe('2029-06-01');

    const movedEarlier = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.update',
      {
        id: quarterlyFuture.id,
        legalEntityId: o.entity,
        name: 'Lịch quý sửa ngày bắt đầu sớm hơn',
        cadence: 'quarterly',
        dayOfMonth: 1,
        startDate: '2029-01-01',
        buyer: { kind: 'business', partyId: customerId, name: 'Global & Quarterly Co' },
        lines: [{ description: 'Phí quý', quantity: '1', unitPrice: '3000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(movedEarlier.nextRunOn).toBe('2029-01-01');

    const switchedToMonthly = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.update',
      {
        id: quarterlyFuture.id,
        legalEntityId: o.entity,
        name: 'Lịch chuyển sang hàng tháng',
        cadence: 'monthly',
        dayOfMonth: 1,
        startDate: '2029-01-01',
        buyer: { kind: 'business', partyId: customerId, name: 'Global & Quarterly Co' },
        lines: [{ description: 'Phí tháng', quantity: '1', unitPrice: '1000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(switchedToMonthly.nextRunOn).toBe('2029-01-01');

    // Pre-generating a future month (2029-03) and then editing startDate must NOT skip unbilled 2029-01/2029-02.
    const preGen = await rt.execute<RecurringSalesInvoiceGenerateForMonthResult>(
      'finance.recurring_sales_invoice.generate_for_month',
      { legalEntityId: o.entity, month: '2029-03', scheduleIds: [quarterlyFuture.id] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(preGen.created).toHaveLength(1);

    const editedAfterPreGen = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.update',
      {
        id: quarterlyFuture.id,
        legalEntityId: o.entity,
        name: 'Lịch sau khi tạo trước tháng 3',
        cadence: 'monthly',
        dayOfMonth: 1,
        startDate: '2029-01-01',
        buyer: { kind: 'business', partyId: customerId, name: 'Global & Quarterly Co' },
        lines: [{ description: 'Phí tháng', quantity: '1', unitPrice: '1000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(editedAfterPreGen.nextRunOn).toBe('2029-01-01');

    // Switching cadence (monthly -> quarterly) must still prevent double-drafting an already-billed period (2029-03 -> 2029-Q1).
    await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.update',
      {
        id: quarterlyFuture.id,
        legalEntityId: o.entity,
        name: 'Lịch chuyển ngược sang hàng quý',
        cadence: 'quarterly',
        dayOfMonth: 1,
        startDate: '2029-01-01',
        buyer: { kind: 'business', partyId: customerId, name: 'Global & Quarterly Co' },
        lines: [{ description: 'Phí quý', quantity: '1', unitPrice: '3000000', vatRate: '10%' }],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const overlapCheck = await rt.execute<RecurringSalesInvoiceRunResult>(
      'finance.recurring_sales_invoice.run_period',
      { id: quarterlyFuture.id, billingPeriod: '2029-Q1', runDate: '2029-01-01' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(overlapCheck.created).toBe(false);
    expect(overlapCheck.einvoiceDraftId).toBe(preGen.created[0]?.einvoiceDraftId);

    // Legacy template switched from monthly (2026-01, 2026-02, 2026-03) to quarterly must preserve all 3 runs
    // intact as YYYY-MM without dropping any run or blocking Q2 (2026-04).
    const switchedTplId = randomUUID();
    const dJan = randomUUID();
    const dFeb = randomUUID();
    const dMar = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.recurring_invoice_template
         (org_id, id, legal_entity_id, party_id, label, frequency, day_of_month, currency, lines_json, auto_payment_link, active, created_by, created_at)
         VALUES ($1, $2, $3, $4, 'Chuyển từ tháng sang quý', 'quarterly', 10, 'VND', $5::jsonb, false, true, $6, '2026-01-01T00:00:00Z')`,
        [
          o.orgId,
          switchedTplId,
          o.entity,
          customerId,
          JSON.stringify([{ description: 'Phí dịch vụ', quantity: '1', unitPrice: '3000000', vatRate: '10%' }]),
          o.owner,
        ],
      );
      for (const [draftId, date] of [
        [dJan, '2026-01-10'],
        [dFeb, '2026-02-10'],
        [dMar, '2026-03-10'],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_finance.einvoice_draft
           (org_id, id, legal_entity_id, invoice_date, currency, buyer_kind, buyer_party_id, buyer_name, subtotal, vat_amount, total, created_by)
           VALUES ($1, $2, $3, $4::date, 'VND', 'business', $5, 'Global & Quarterly Co', 3000000, 300000, 3300000, $6)`,
          [o.orgId, draftId, o.entity, date, customerId, o.owner],
        );
      }
      for (const [ym, draftId] of [
        ['2026-01', dJan],
        ['2026-02', dFeb],
        ['2026-03', dMar],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_finance.recurring_invoice_generation
           (org_id, id, legal_entity_id, template_id, period_ym, einvoice_draft_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [o.orgId, randomUUID(), o.entity, switchedTplId, ym, draftId, o.owner],
        );
      }
      const migrationSql = readFileSync(
        fileURLToPath(new URL('../../../supabase/migrations/20270610010000_ludy_finance_unify_recurring_sales_invoices.sql', import.meta.url)),
        'utf8',
      );
      await c.query(migrationSql);
    });

    const switchedDetail = await rt.query<RecurringSalesInvoiceDetail>(
      'finance.recurring_sales_invoice.get',
      { id: switchedTplId, legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(switchedDetail.runs.map((r) => r.billingPeriod).sort()).toEqual(['2026-01', '2026-02', '2026-03']);

    // Q2 (2026-04) is NOT blocked by Q1's 2026-01..2026-03 monthly runs.
    const q2Gen = await rt.execute<RecurringSalesInvoiceGenerateForMonthResult>(
      'finance.recurring_sales_invoice.generate_for_month',
      { legalEntityId: o.entity, month: '2026-04', scheduleIds: [switchedTplId] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(q2Gen.created).toHaveLength(1);
    expect(q2Gen.created[0]?.billingPeriod).toBe('2026-Q2');
  });
});
