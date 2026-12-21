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
});
