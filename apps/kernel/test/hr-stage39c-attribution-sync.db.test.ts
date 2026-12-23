// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C Slice 2 PG17 DB integration tests (#10856, docs/plan/payroll.md section 40):
// 1. Zero-migration CRM + Finance 131 read-only attribution (`crm.sales_order.commission_facts`,
//    `crm.sales_target.progress`, `finance.sales_order.settlement`), quota attainment tiers,
//    idempotent `hr.commission.statement.generate`, and seamless `apps_off` fallback
//    (`confirmed_order` when Finance is off, `manual_batch` when CRM is off).
// 2. Human-approved clawbacks (`hr.commission.clawback.scan`, `hr.commission.clawback.create`),
//    anti-self-approval, VN Labor Code Art. 102 zero-VND net floor + `carryoverClawbackVnd`.
// 3. Single-shot idempotent draft payroll sync (`hr.commission.sync_payroll`) into PIT-taxable /
//    outside-BHXH `kpiCommission`, frozen-run refusal (`409 HR_RUN_NOT_DRAFT`), manual override
//    refusal (`409 HR_COMMISSION_PAYROLL_NOT_SYNCED`), and zero `department-cost` double counting.
// 4. Formula-safe XLSX export (`hr.commission.export_xlsx`): zero formula cells, neutralized
//    `=HYPERLINK`/`+cmd`/`-SUM`/`@SUM`/`\t=1+1`, zero salary columns, zero raw VND/PII in
//    `ludy_kernel.audit_event`, and L1 dept manager / rep / viewer `403`.
// 5. Ly 3 deterministic `llmCost: 0` checks + optional metered brief (`generateHrCommissionBrief`):
//    AI-off VI/EN parity, kill-switch & budget fallback, metered pseudonymized `E1..En`/`O1..On`
//    path outside DB trx, L1 dept manager strict scoping (zero other-dept/salary data), viewer `403`.
// 6. Content-free Vy watches (`hr.action_feed`, `llmCost: 0`): `commission-pending-approval` &
//    `commission-clawback-review` scoped to owner/admin vs L1 dept manager (own dept, zero payroll
//    watches) vs viewer (empty), plus Stage 37 content-free `hr.approval_waiting` notifications.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  askCommissionBrief,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  ORDER_SOURCE_KIND,
  SIGNAL_PARTIAL_VIEW_CODE,
  type HrActionFeedResult,
  type HrCommissionClawbackCreateResult,
  type HrCommissionClawbackScanResult,
  type HrCommissionExportXlsxResult,
  type HrCommissionPlanActionResult,
  type HrCommissionStatementActionResult,
  type HrCommissionStatementGenerateResult,
  type HrCommissionStatementPreviewResult,
  type HrCommissionSyncPayrollResult,
  type HrDepartmentCostResult,
  type HrDepartmentWritten,
  type HrRunSheet,
  type HrRunWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  inspectSalesCommissionWorkbook,
  type HrCommissionBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateHrCommissionBrief,
  hrCommissionAi,
  type HrCommissionBriefPorts,
} from '../src/hr-commission-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 39C S39C-2 CRM/Finance attribution, clawback, payroll sync, XLSX, Ly & Vy (#10856)', () => {
  const dbName = `ludy_test_hr39c2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  const asSystem = { type: 'system' as const, component: 'hr-notifications' };

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39c2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39c2.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 39C2');
    const admin = await person('admin', 'Quan Tri Nhan Su 39C2');
    const deptMgrA = await person('deptmgra', 'Truong Phong Sales Nam');
    const deptMgrB = await person('deptmgrb', 'Truong Phong Sales Bac');
    const repA = await person('repa', 'Nguyen Van Sales Nam Bi Mat');
    const repB = await person('repb', 'Tran Thi Sales Bac Bi Mat');
    const unlinkedRep = await person('unlinked', 'Nhan Su Chua Lien Ket');
    const viewer = await person('viewer', 'Nguoi Xem 39C2');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 39C-2 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'viewer')`,
      [orgId, admin, deptMgrA, deptMgrB, repA, repB, unlinkedRep, viewer],
    );

    const entityId = (
      await adminPool.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
        [orgId],
      )
    ).rows[0]!.id;

    await rt.execute('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const openStageId = (
      await adminPool.query<{ id: string }>(
        "SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 AND kind = 'open' LIMIT 1",
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const deptA = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Kinh doanh Mien Nam',
      code: 'KD-MN',
      payFunction: 'sales',
    });
    const deptB = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Kinh doanh Mien Bac',
      code: 'KD-MB',
      payFunction: 'sales',
    });

    await exec(owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: deptMgrA,
    });
    await exec(owner, 'hr.department.set_manager', {
      departmentId: deptB.departmentId,
      managerUserId: deptMgrB,
    });

    const empA = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Van Sales Nam Bi Mat',
      departmentId: deptA.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const empAId = empA.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: repA });

    const empB = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Thi Sales Bac Bi Mat',
      departmentId: deptB.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '14000000',
        region: 'I',
      },
    });
    const empBId = empB.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: repB });

    let seq = 0;
    const createCustomer = async (name: string) => {
      const id = randomUUID();
      await adminPool.query(
        "INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)",
        [orgId, id, name],
      );
      return id;
    };

    const createSalesOrder = async (opts: {
      buyerPartyId: string;
      buyerName: string;
      ownerUserId: string;
      orderDate: string;
      subtotalVnd: string;
      vatVnd?: string;
      status?: 'confirmed' | 'cancelled';
      number?: string;
    }) => {
      seq += 1;
      const dealId = randomUUID();
      const quoteId = randomUUID();
      const orderId = randomUUID();
      const vat = opts.vatVnd ?? '0';
      const total = money(opts.subtotalVnd).plus(money(vat)).toFixed(0);
      const orderNumber = opts.number ?? `DH-39C2-${String(seq).padStart(4, '0')}`;
      await adminPool.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, owner_user_id, created_by)
         VALUES ($1, $2, $3, $4, $5, 'A', $6, $7)`,
        [orgId, dealId, opts.buyerPartyId, `Deal ${orderNumber}`, openStageId, opts.ownerUserId, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', $6, now() - interval '10 days', 'link', $7, $8, $9, $10)`,
        [
          orgId,
          quoteId,
          dealId,
          opts.buyerPartyId,
          owner,
          `BG-${orderNumber}`,
          entityId,
          opts.subtotalVnd,
          vat,
          total,
        ],
      );
      await adminPool.query(
        `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, status, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, $12, $13, $14, now() - interval '5 days')`,
        [
          orgId,
          orderId,
          quoteId,
          dealId,
          opts.buyerPartyId,
          entityId,
          orderNumber,
          opts.orderDate,
          opts.status ?? 'confirmed',
          opts.buyerName,
          opts.subtotalVnd,
          vat,
          total,
          owner,
        ],
      );
      await adminPool.query(
        `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
         VALUES ($1, $2, $3, 1, 'item', 'San pham B2B', 1, $4, '0%', $4, $5)`,
        [orgId, randomUUID(), orderId, opts.subtotalVnd, vat],
      );
      return { orderId, dealId, orderNumber };
    };

    const recordSaleInvoice131 = async (opts: {
      customerPartyId: string;
      orderId: string;
      invoiceNumber: string;
      date: string;
      totalVnd: string;
    }) => {
      const docId = randomUUID();
      const entryId = randomUUID();
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'C26TAA', $4, $5::date, 'VND', $6, 0, $6, 'sale', $7)`,
          [orgId, docId, opts.customerPartyId, opts.invoiceNumber, opts.date, opts.totalVnd, entityId],
        );
        await client.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, credit_account, source_kind, source_id, source_line_no)
           VALUES ($1, $2, 1, 'San pham B2B', $3, '511', $4, $5, 1)`,
          [orgId, docId, opts.totalVnd, ORDER_SOURCE_KIND, opts.orderId],
        );
        await client.query(
          `WITH e AS (
             INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1::uuid, $2::uuid, $3::date, 'ban hang 131', 'finance.purchase_document', $4::uuid, $5::uuid)
             RETURNING id
           )
           INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           SELECT $1::uuid, e.id, 1, '131', $6::numeric, 0, $7::uuid, $5::uuid FROM e
           UNION ALL
           SELECT $1::uuid, e.id, 2, '511', 0, $6::numeric, NULL::uuid, $5::uuid FROM e`,
          [orgId, entryId, opts.date, docId, entityId, opts.totalVnd, opts.customerPartyId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    };

    const recordReceipt131 = async (opts: {
      customerPartyId: string;
      date: string;
      amountVnd: string;
    }) => {
      const entryId = randomUUID();
      await adminPool.query(
        `WITH e AS (
           INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3::date, 'thu tien 131', 'finance.journal_voucher', $4::uuid, $5::uuid)
           RETURNING id
         )
         INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         SELECT $1::uuid, e.id, 1, '112', $6::numeric, 0, NULL::uuid, $5::uuid FROM e
         UNION ALL
         SELECT $1::uuid, e.id, 2, '131', 0, $6::numeric, $7::uuid, $5::uuid FROM e`,
        [orgId, entryId, opts.date, randomUUID(), entityId, opts.amountVnd, opts.customerPartyId],
      );
    };

    return {
      orgId,
      entityId,
      owner,
      admin,
      deptMgrA,
      deptMgrB,
      repA,
      repB,
      unlinkedRep,
      viewer,
      deptA,
      deptB,
      empAId,
      empBId,
      exec,
      query,
      createCustomer,
      createSalesOrder,
      recordSaleInvoice131,
      recordReceipt131,
    };
  }

  function buildBriefPorts(orgId: string, userId: string): HrCommissionBriefPorts {
    const actor = asUser(userId);
    return {
      read: (input) =>
        rt.query<HrCommissionBriefSourceData>('hr.commission.brief.read', input, {
          actor,
          orgId,
        }),
      isAiStopped: async () =>
        (
          await rt.query<{ aiStopped: boolean }>('hr.commission.brief.ai_status', {}, {
            actor,
            orgId,
          })
        ).aiStopped,
      record: (input) =>
        rt.execute('hr.commission.brief.audit', input, {
          actor,
          orgId,
          idempotencyKey: randomUUID(),
        }),
    };
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...hrCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries,
        ...financeQueries,
        ...hrQueries,
      ],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...hrCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries,
        ...financeQueries,
        ...hrQueries,
      ],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('attributes live CRM orders + sales targets + Finance 131 settlements idempotently and falls back cleanly under apps_off', async () => {
    const o = await setupOrg();

    // Upsert a quota_attainment plan on collected_131 trigger (0..100% -> 4%, >=100% -> 6%).
    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Chinh sach doanh so KPI',
      presetKind: 'quota_attainment',
      recognitionBasis: 'collected_131',
      revenueBasis: 'subtotal_ex_vat',
      tiers: [
        { minAttainmentPct: '0', maxAttainmentPct: '100', ratePct: '4' },
        { minAttainmentPct: '100', maxAttainmentPct: null, ratePct: '6' },
      ],
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    // Monthly CRM sales target for repA: 100,000,000 VND.
    await o.exec(o.owner, 'crm.sales_target.upsert', {
      periodKind: 'month',
      periodStart: '2026-10-01',
      scopeKind: 'member',
      userId: o.repA,
      targetAmount: '100000000',
    });

    const custPaid = await o.createCustomer('Cong ty Da Thu 131');
    const custUnpaid = await o.createCustomer('Cong ty Chua Thu 131');
    const custUnmapped = await o.createCustomer('Cong ty Chua Lien Ket');

    // Order 1: 120M VND, invoiced & fully paid on 131 -> eligible (120% attainment => 6% = 7,200,000).
    const orderPaid = await o.createSalesOrder({
      buyerPartyId: custPaid,
      buyerName: 'Khach Hang Bi Mat A',
      ownerUserId: o.repA,
      orderDate: '2026-10-05',
      subtotalVnd: '120000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custPaid,
      orderId: orderPaid.orderId,
      invoiceNumber: '0000101',
      date: '2026-10-06',
      totalVnd: '120000000',
    });
    await o.recordReceipt131({
      customerPartyId: custPaid,
      date: '2026-10-08',
      amountVnd: '120000000',
    });

    // Order 2: 50M VND, invoiced on 131 but unpaid -> ineligible under collected_131.
    const orderUnpaid = await o.createSalesOrder({
      buyerPartyId: custUnpaid,
      buyerName: 'Khach Hang Bi Mat B',
      ownerUserId: o.repA,
      orderDate: '2026-10-10',
      subtotalVnd: '50000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custUnpaid,
      orderId: orderUnpaid.orderId,
      invoiceNumber: '0000102',
      date: '2026-10-11',
      totalVnd: '50000000',
    });

    // Order 3: 40M VND owned by unlinked member -> skippedUnmapped.
    await o.createSalesOrder({
      buyerPartyId: custUnmapped,
      buyerName: 'Khach Hang Bi Mat C',
      ownerUserId: o.unlinkedRep,
      orderDate: '2026-10-12',
      subtotalVnd: '40000000',
    });

    // Preview live attribution (CRM + Finance 131 + Sales Targets).
    const preview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-10' },
    );
    expect(preview.crmUnavailable).toBe(false);
    expect(preview.financeUnavailable).toBe(false);
    expect(preview.quotaLoaded).toBe(true);
    expect(preview.fallbackMode).toBe('live');
    expect(preview.eligibleCount).toBe(1);
    expect(preview.totalProjectedCommissionVnd).toBe('7200000');
    // Zero buyer PII leaked in preview output.
    expect(JSON.stringify(preview)).not.toContain('Khach Hang Bi Mat');

    const paidCandidate = preview.lines.find((c) => c.sourceOrderId === orderPaid.orderId)!;
    expect(paidCandidate).toMatchObject({
      eligible: true,
      settlementState: 'paid',
      employeeId: o.empAId,
      quotaTargetVnd: '100000000',
      quotaAttainmentPct: '120.00',
      commissionAmountVnd: '7200000',
    });
    expect(money(paidCandidate.effectiveRatePct).eq(money('6'))).toBe(true);

    const unpaidCandidate = preview.lines.find((c) => c.sourceOrderId === orderUnpaid.orderId)!;
    expect(unpaidCandidate.eligible).toBe(false);
    expect(unpaidCandidate.skipReason).toBe('unpaid_131');

    // Generate draft statements: creates 1 line; second run is 100% idempotent.
    const gen1 = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10' },
    );
    expect(gen1.createdCount).toBe(1);
    expect(gen1.skippedDuplicateCount).toBe(0);
    expect(gen1.skippedUnmappedCount).toBe(1);
    expect(gen1.skippedIneligibleCount).toBe(1);
    expect(gen1.totalCreatedCommissionVnd).toBe('7200000');

    const gen2 = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10' },
    );
    expect(gen2.createdCount).toBe(0);
    expect(gen2.skippedDuplicateCount).toBe(1);
    expect(gen2.totalCreatedCommissionVnd).toBe('0');

    // A non-admin CRM member (including an HR L1 department manager) MUST NOT hijack a confirmed
    // order's deal owner via crm.deal.update to steer commission into their department.
    const { rows: dealMetaRows } = await adminPool.query<{
      party_id: string;
      title: string;
      amount: string;
      version: number;
    }>(
      `SELECT party_id, title, amount::text AS amount, version
       FROM ludy_crm.deal WHERE org_id = $1 AND id = $2`,
      [o.orgId, orderPaid.dealId],
    );
    await expect(
      o.exec(o.deptMgrA, 'crm.deal.update', {
        dealId: orderPaid.dealId,
        version: dealMetaRows[0]!.version,
        partyId: dealMetaRows[0]!.party_id,
        title: dealMetaRows[0]!.title,
        amount: dealMetaRows[0]!.amount,
        expectedClose: null,
        ownerUserId: o.repB,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'DEAL_OWNER_LOCKED_BY_ORDER' });

    // Owner deal reassignment succeeds, and MUST NOT double-attribute Order 1 to repB.
    await o.exec(o.owner, 'crm.deal.update', {
      dealId: orderPaid.dealId,
      version: dealMetaRows[0]!.version,
      partyId: dealMetaRows[0]!.party_id,
      title: dealMetaRows[0]!.title,
      amount: dealMetaRows[0]!.amount,
      expectedClose: null,
      ownerUserId: o.repB,
    });
    const genAfterReassign = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10' },
    );
    expect(genAfterReassign.createdCount).toBe(0);
    expect(genAfterReassign.skippedDuplicateCount).toBe(1);

    // Passing confirmed_order override while Finance is active MUST fail 422 (cannot bypass collected_131).
    await expect(
      o.exec(o.owner, 'hr.commission.statement.generate', {
        periodMonth: '2026-10',
        recognitionBasisOverride: 'confirmed_order',
      }),
    ).rejects.toMatchObject({ status: 422 });

    // Partial-legal-entity-scope member (ctx_le_scope = [entityId], NOT ['*']) is refused with
    // SIGNAL_PARTIAL_VIEW_CODE (403) by both Finance settlement queries, and when Finance returns
    // SIGNAL_PARTIAL_VIEW_CODE to HR attribution: preview MUST suggest only manual_batch (never
    // confirmed_order), and generate with recognitionBasisOverride='confirmed_order' MUST fail 403.
    const scopedMember = await upsertIdentity(createDb(appPool), {
      issuer: 'hr39c2',
      subject: `scoped-member-${randomUUID().slice(0, 8)}`,
      email: `scoped-member-${randomUUID().slice(0, 8)}@hr39c2.test`,
      name: 'Ke Toan Chi Nhanh 39C2',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [o.orgId, scopedMember],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [o.orgId, scopedMember, o.entityId, o.owner],
    );
    await expect(
      o.query(scopedMember, 'finance.sales_order.settlement', { orderIds: [orderPaid.orderId] }),
    ).rejects.toMatchObject({ status: 403, code: SIGNAL_PARTIAL_VIEW_CODE });
    await expect(
      o.query(scopedMember, 'finance.sales_order.period_activity', {
        legalEntityId: o.entityId,
        fromDate: '2026-10-01',
        toDate: '2026-10-31',
      }),
    ).rejects.toMatchObject({ status: 403, code: SIGNAL_PARTIAL_VIEW_CODE });

    const deniedFinanceQueries = financeQueries.map((q) => {
      if (
        q.name !== 'finance.sales_order.settlement' &&
        q.name !== 'finance.sales_order.period_activity'
      ) {
        return q;
      }
      return {
        ...q,
        handler: async () => {
          throw new DomainError(
            SIGNAL_PARTIAL_VIEW_CODE,
            403,
            'Bạn chỉ xem được một phần sổ sách nên chưa đọc được tình trạng thu tiền của đơn hàng',
          );
        },
      } as unknown as QueryDef<unknown, unknown>;
    });
    const financeDeniedRt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...hrCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries,
        ...deniedFinanceQueries,
        ...hrQueries,
      ],
    });
    const scopedPreview = await financeDeniedRt.query<HrCommissionStatementPreviewResult>(
      'hr.commission.statement.preview',
      { periodMonth: '2026-10' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(scopedPreview.financeUnavailable).toBe(true);
    expect(scopedPreview.fallbackMode).toBe('manual_batch_only');
    expect(scopedPreview.fallbackSuggestions).toEqual(['manual_batch']);
    await expect(
      financeDeniedRt.execute(
        'hr.commission.statement.generate',
        { periodMonth: '2026-10', recognitionBasisOverride: 'confirmed_order' },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403, code: SIGNAL_PARTIAL_VIEW_CODE });

    // Late-collected AR 131 receivable: Order 2 (dated 2026-10) paid in 2026-11 is attributed cleanly in 2026-11.
    await o.exec(o.owner, 'crm.sales_target.upsert', {
      periodKind: 'month',
      periodStart: '2026-11-01',
      scopeKind: 'member',
      userId: o.repA,
      targetAmount: '100000000',
    });
    const custLate = await o.createCustomer('Cong ty Thu Muon 131');
    const orderLate = await o.createSalesOrder({
      buyerPartyId: custLate,
      buyerName: 'Cong ty Thu Muon 131',
      ownerUserId: o.repA,
      orderDate: '2026-10-20',
      subtotalVnd: '30000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custLate,
      orderId: orderLate.orderId,
      invoiceNumber: '0000103',
      date: '2026-10-21',
      totalVnd: '30000000',
    });
    await o.recordReceipt131({
      customerPartyId: custLate,
      date: '2026-11-05',
      amountVnd: '30000000',
    });
    // Period-end as-of check: generating/previewing 2026-10 AFTER the 2026-11-05 receipt MUST still
    // see orderLate as unpaid as of 2026-10-31 (never misattributing a November receipt into October).
    const octLatePreview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-10' },
    );
    const lateInOct = octLatePreview.lines.find((c) => c.sourceOrderId === orderLate.orderId);
    expect(lateInOct).toBeDefined();
    expect(lateInOct!.eligible).toBe(false);
    expect(lateInOct!.skipReason).toBe('unpaid_131');

    // Partial 10% deposit order in 2026-11: Finance returns state='paid' for the 5M deposit invoice,
    // but issuedTotal (5M) < order.total (50M) so collected_131 MUST mark it unpaid_131 / partly_paid.
    const custDeposit = await o.createCustomer('Cong ty Dat Coc 10%');
    const orderDeposit = await o.createSalesOrder({
      buyerPartyId: custDeposit,
      buyerName: 'Cong ty Dat Coc 10%',
      ownerUserId: o.repA,
      orderDate: '2026-11-10',
      subtotalVnd: '50000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custDeposit,
      orderId: orderDeposit.orderId,
      invoiceNumber: '0000104',
      date: '2026-11-11',
      totalVnd: '5000000',
    });
    await o.recordReceipt131({
      customerPartyId: custDeposit,
      date: '2026-11-12',
      amountVnd: '5000000',
    });
    const novPreview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-11' },
    );
    const depositInNov = novPreview.lines.find((c) => c.sourceOrderId === orderDeposit.orderId);
    expect(depositInNov).toBeDefined();
    expect(depositInNov!.eligible).toBe(false);
    expect(depositInNov!.skipReason).toBe('unpaid_131');
    expect(depositInNov!.settlementState).toBe('partly_paid');

    const genLateNov = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-11' },
    );
    expect(genLateNov.createdCount).toBe(1);
    expect(genLateNov.totalCreatedCommissionVnd).toBe('1200000'); // 30% attainment -> 4% of 30M

    // Combined multi-order invoice test (2026-12): ONE paid 55M invoice covers Order Full (50M)
    // plus a 10% deposit (5M) on Order Partial (50M). Per-order billed total must allow Order Full
    // and reject Order Partial as unpaid_131 / partly_paid.
    await o.exec(o.owner, 'crm.sales_target.upsert', {
      periodKind: 'month',
      periodStart: '2026-12-01',
      scopeKind: 'member',
      userId: o.repA,
      targetAmount: '100000000',
    });
    const custCombo = await o.createCustomer('Cong ty Hoa Don Gop');
    const orderComboFull = await o.createSalesOrder({
      buyerPartyId: custCombo,
      buyerName: 'Cong ty Hoa Don Gop',
      ownerUserId: o.repA,
      orderDate: '2026-12-03',
      subtotalVnd: '50000000',
    });
    const orderComboDeposit = await o.createSalesOrder({
      buyerPartyId: custCombo,
      buyerName: 'Cong ty Hoa Don Gop',
      ownerUserId: o.repA,
      orderDate: '2026-12-04',
      subtotalVnd: '50000000',
    });
    const comboDocId = randomUUID();
    const comboEntryId = randomUUID();
    const comboClient = await adminPool.connect();
    try {
      await comboClient.query('BEGIN');
      await comboClient.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', '0000199', '2026-12-05'::date, 'VND', 55000000, 0, 55000000, 'sale', $4)`,
        [o.orgId, comboDocId, custCombo, o.entityId],
      );
      await comboClient.query(
        `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, credit_account, source_kind, source_id, source_line_no)
         VALUES
           ($1, $2, 1, 'Don day du', 50000000, '511', $3, $4, 1),
           ($1, $2, 2, 'Dat coc 10%', 5000000, '511', $3, $5, 1)`,
        [o.orgId, comboDocId, ORDER_SOURCE_KIND, orderComboFull.orderId, orderComboDeposit.orderId],
      );
      await comboClient.query(
        `WITH e AS (
           INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, '2026-12-05'::date, 'ban hang gop 131', 'finance.purchase_document', $3::uuid, $4::uuid)
           RETURNING id
         )
         INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         SELECT $1::uuid, e.id, 1, '131', 55000000, 0, $5::uuid, $4::uuid FROM e
         UNION ALL
         SELECT $1::uuid, e.id, 2, '511', 0, 55000000, NULL::uuid, $4::uuid FROM e`,
        [o.orgId, comboEntryId, comboDocId, o.entityId, custCombo],
      );
      await comboClient.query('COMMIT');
    } catch (err) {
      await comboClient.query('ROLLBACK');
      throw err;
    } finally {
      comboClient.release();
    }
    await o.recordReceipt131({
      customerPartyId: custCombo,
      date: '2026-12-06',
      amountVnd: '55000000',
    });
    const decPreview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-12' },
    );
    const fullComboPreview = decPreview.lines.find((c) => c.sourceOrderId === orderComboFull.orderId);
    const depComboPreview = decPreview.lines.find(
      (c) => c.sourceOrderId === orderComboDeposit.orderId,
    );
    expect(fullComboPreview?.eligible).toBe(true);
    expect(fullComboPreview?.settlementState).toBe('paid');
    expect(depComboPreview?.eligible).toBe(false);
    expect(depComboPreview?.skipReason).toBe('unpaid_131');
    expect(depComboPreview?.settlementState).toBe('partly_paid');

    // Disable Finance in apps_off -> preview suggests confirmed_order fallback, override generates Order 2.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance']::text[] WHERE org_id = $1`,
      [o.orgId],
    );
    const finOffPreview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-10' },
    );
    expect(finOffPreview.crmUnavailable).toBe(false);
    expect(finOffPreview.financeUnavailable).toBe(true);
    expect(finOffPreview.fallbackMode).toBe('confirmed_order_only');
    expect(finOffPreview.fallbackSuggestions).toContain('confirmed_order');

    const genConfirmed = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10', recognitionBasisOverride: 'confirmed_order' },
    );
    expect(genConfirmed.financeUnavailable).toBe(true);
    expect(genConfirmed.createdCount).toBe(1); // Order 2 attributed; Order 1 & Order Late skipped as already attributed
    expect(genConfirmed.skippedDuplicateCount).toBe(2);

    // Disable CRM in apps_off -> preview falls back to manual_batch_only & manual_batch works 100%.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm', 'finance']::text[] WHERE org_id = $1`,
      [o.orgId],
    );
    const crmOffPreview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-10' },
    );
    expect(crmOffPreview.crmUnavailable).toBe(true);
    expect(crmOffPreview.fallbackMode).toBe('manual_batch_only');
    expect(crmOffPreview.fallbackSuggestions).toContain('manual_batch');
    expect(crmOffPreview.lines).toEqual([]);

    const manualLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empBId,
        grossRevenueVnd: '25000000',
        quotaTargetVnd: '50000000',
        note: 'Manual fallback when CRM/Finance are off',
      },
    );
    expect(manualLine.status).toBe('draft');

    // Re-enable apps for cleanliness.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`,
      [o.orgId],
    );
  });

  it('scans and creates human-approved clawbacks, enforces Art. 102 zero floor + carryover, and syncs draft payroll idempotently into PIT-taxable outside-BHXH kpiCommission', async () => {
    const o = await setupOrg();

    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Hoa hong thu tien 5%',
      presetKind: 'flat_rate',
      recognitionBasis: 'collected_131',
      revenueBasis: 'subtotal_ex_vat',
      flatRatePct: '5',
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    const cust = await o.createCustomer('Cong ty Hoan Tru');
    const order1 = await o.createSalesOrder({
      buyerPartyId: cust,
      buyerName: 'Cong ty Hoan Tru',
      ownerUserId: o.repA,
      orderDate: '2026-10-04',
      subtotalVnd: '100000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: cust,
      orderId: order1.orderId,
      invoiceNumber: '0000201',
      date: '2026-10-05',
      totalVnd: '100000000',
    });
    await o.recordReceipt131({
      customerPartyId: cust,
      date: '2026-10-06',
      amountVnd: '100000000',
    });

    // Generate & approve 2026-10 commission (5,000,000 VND).
    const gen = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10' },
    );
    expect(gen.createdCount).toBe(1);
    const octLineId = gen.createdLineIds[0]!;

    // Anti-self-approval: owner created the line, so admin approves it.
    await expect(
      o.exec(o.owner, 'hr.commission.statement.approve', { lineId: octLineId }),
    ).rejects.toMatchObject({ status: 403 });
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: octLineId });

    // Open and approve 2026-09 payroll run so it is frozen -> sync MUST refuse with 409 HR_RUN_NOT_DRAFT.
    const savedRuleStatuses = PAYROLL_RULES.map((row) => row.status);
    try {
      for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
      const sepRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-09' });
      const sepSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
        runId: sepRun.runId,
      });
      await o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: sepRun.runId,
        fingerprint: sepSheet.fingerprint,
        acceptFlags: true,
      });

      await expect(
        o.exec(o.owner, 'hr.commission.sync_payroll', {
          periodMonth: '2026-09',
          runId: sepRun.runId,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_RUN_NOT_DRAFT' });
      await expect(
        o.exec(o.owner, 'hr.commission.statement.generate', { periodMonth: '2026-09' }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_RUN_NOT_DRAFT' });
      await expect(
        o.exec(o.owner, 'hr.commission.statement.create_manual', {
          periodMonth: '2026-09',
          employeeId: o.empAId,
          grossRevenueVnd: '10000000',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_RUN_NOT_DRAFT' });
    } finally {
      PAYROLL_RULES.forEach((row, idx) => {
        (row as { status: string }).status = savedRuleStatuses[idx]!;
      });
    }

    // Open 2026-10 draft run and capture baseline payroll figures for empA.
    const octRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const baseSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    // Approving 2026-10 payroll run while approved commissions are still unsynced MUST fail
    // with 409 HR_COMMISSION_PAYROLL_NOT_SYNCED so approved payouts are never silently orphaned.
    try {
      for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
      await expect(
        o.exec(o.owner, 'hr.payroll.run.approve', {
          runId: octRun.runId,
          fingerprint: baseSheet.fingerprint,
          acceptFlags: true,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_PAYROLL_NOT_SYNCED' });
    } finally {
      PAYROLL_RULES.forEach((row, idx) => {
        (row as { status: string }).status = savedRuleStatuses[idx]!;
      });
    }
    const baseLineA = baseSheet.lines.find((l) => l.employeeId === o.empAId)!;
    const baseGross = money(baseLineA.figures!.gross);
    const baseBhxh = money(baseLineA.figures!.employeeInsurance);
    const baseTaxable = money(baseLineA.figures!.taxableIncome);
    const basePit = money(baseLineA.figures!.pit);

    // Sync 2026-10 approved commission into draft payroll -> PIT-taxable, outside-BHXH kpiCommission.
    const sync1 = await o.exec<HrCommissionSyncPayrollResult>(
      o.owner,
      'hr.commission.sync_payroll',
      { periodMonth: '2026-10', runId: octRun.runId },
    );
    expect(sync1).toMatchObject({
      runId: octRun.runId,
      periodMonth: '2026-10',
      syncedLineCount: 1,
      alreadySyncedCount: 0,
      updatedEmployeeCount: 1,
      totalGrossCommissionVnd: '5000000',
      totalClawbackVnd: '0',
      totalPayableCommissionVnd: '5000000',
      totalCarryoverClawbackVnd: '0',
      art102FlooredEmployees: [],
    });

    const sheetAfter1 = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    const lineAfter1 = sheetAfter1.lines.find((l) => l.employeeId === o.empAId)!;
    expect(lineAfter1.inputs.kpiCommission).toBe('5000000');
    expect(lineAfter1.inputs.kpiCommissionFromEntries).toBe(true);
    // Gross increases by exact 5,000,000; BHXH is UNCHANGED; taxableIncome & PIT increase.
    expect(money(lineAfter1.figures!.gross).minus(baseGross).toFixed(0)).toBe('5000000');
    expect(money(lineAfter1.figures!.employeeInsurance).eq(baseBhxh)).toBe(true);
    expect(money(lineAfter1.figures!.taxableIncome).gt(baseTaxable)).toBe(true);
    expect(money(lineAfter1.figures!.pit).gt(basePit)).toBe(true);

    // Repeat sync is 100% idempotent (0 double-sync).
    const sync2 = await o.exec<HrCommissionSyncPayrollResult>(
      o.owner,
      'hr.commission.sync_payroll',
      { periodMonth: '2026-10', runId: octRun.runId },
    );
    expect(sync2.syncedLineCount).toBe(0);
    expect(sync2.alreadySyncedCount).toBe(1);
    const sheetAfter2 = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    expect(sheetAfter2.lines.find((l) => l.employeeId === o.empAId)!.inputs.kpiCommission).toBe(
      '5000000',
    );

    // Post-sync manual kpiCommission override on a line with synced Stage 39C statements MUST fail
    // with 409 HR_COMMISSION_PAYROLL_NOT_SYNCED so payroll never silently diverges from synced statements.
    await expect(
      o.exec(o.owner, 'hr.payroll.line.inputs.set', {
        lineId: lineAfter1.id,
        inputs: {
          ...lineAfter1.inputs,
          kpiCommission: '1234567',
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_PAYROLL_NOT_SYNCED' });

    // Department cost summary does not double count synced commission.
    const deptCost = await o.query<HrDepartmentCostResult>(
      o.owner,
      'hr.payroll.department_cost.summary',
      { fromMonth: '2026-10', toMonth: '2026-10', includeDraftRuns: true },
    );
    const salesDeptCost = deptCost.departments.find((d) => d.departmentId === o.deptA.departmentId)!;
    expect(salesDeptCost).toBeDefined();
    expect(money(salesDeptCost.grossPay).eq(money(lineAfter1.figures!.gross))).toBe(true);

    // Now cancel Order 1 in CRM -> scan detects clawback candidate for 5,000,000 VND.
    await adminPool.query(
      `UPDATE ludy_crm.sales_order SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2`,
      [o.orgId, order1.orderId],
    );
    const scan = await o.query<HrCommissionClawbackScanResult>(
      o.owner,
      'hr.commission.clawback.scan',
      { periodMonth: '2026-11', lookbackMonths: 6 },
    );
    expect(scan.crmUnavailable).toBe(false);
    expect(scan.candidates).toHaveLength(1);
    expect(scan.candidates[0]).toMatchObject({
      sourceLineId: octLineId,
      sourceOrderId: order1.orderId,
      reason: 'order_cancelled',
      suggestedClawbackAmountVnd: '-5000000',
      hasExistingClawback: false,
    });

    // Create 2026-11 manual commission of 2,000,000 VND (5% of 40M) + clawback of -5,000,000 VND -> Art. 102 floor!
    const novComm = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        grossRevenueVnd: '40000000',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: novComm.lineId });

    // Clawback targeting a frozen payroll month (2026-09) MUST fail 409 HR_RUN_NOT_DRAFT;
    // clawback in an earlier open period (2026-08 < 2026-10) MUST fail 422 HR_COMMISSION_AMOUNT_INVALID.
    await expect(
      o.exec(o.owner, 'hr.commission.clawback.create', {
        periodMonth: '2026-09',
        items: [{ sourceLineId: octLineId, refundRatioPct: '100' }],
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_RUN_NOT_DRAFT' });
    await expect(
      o.exec(o.owner, 'hr.commission.clawback.create', {
        periodMonth: '2026-08',
        items: [{ sourceLineId: octLineId, refundRatioPct: '100' }],
      }),
    ).rejects.toMatchObject({ status: 422, code: 'HR_COMMISSION_AMOUNT_INVALID' });

    const cbCreate = await o.exec<HrCommissionClawbackCreateResult>(
      o.owner,
      'hr.commission.clawback.create',
      {
        periodMonth: '2026-11',
        items: [{ sourceLineId: octLineId, refundRatioPct: '100', note: 'Khach huy don hang' }],
      },
    );
    expect(cbCreate.createdCount).toBe(1);
    expect(cbCreate.totalClawbackVnd).toBe('-5000000');

    // Duplicate clawback creation is idempotently skipped.
    const cbCreateDup = await o.exec<HrCommissionClawbackCreateResult>(
      o.owner,
      'hr.commission.clawback.create',
      {
        periodMonth: '2026-11',
        items: [{ sourceLineId: octLineId, refundRatioPct: '100' }],
      },
    );
    expect(cbCreateDup.createdCount).toBe(0);
    expect(cbCreateDup.skippedDuplicateCount).toBe(1);

    // Open 2026-11 draft payroll run BEFORE approving the clawback to prove hr.commission.statement.approve
    // succeeds while a draft payroll run exists (assertDraftOrNoPayrollRun only locks non-draft runs).
    const novRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-11' });

    // Human-approved clawback: creator (owner) cannot self-approve; admin approves while draft run is open.
    await expect(
      o.exec(o.owner, 'hr.commission.statement.approve', { lineId: cbCreate.createdLineIds[0]! }),
    ).rejects.toMatchObject({ status: 403 });
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: cbCreate.createdLineIds[0]! });

    // Sync 2026-11 draft payroll -> VN Labor Code Art. 102 floors payable commission at 0 VND with 3,000,000 carryover.
    const novSync = await o.exec<HrCommissionSyncPayrollResult>(
      o.owner,
      'hr.commission.sync_payroll',
      { periodMonth: '2026-11', runId: novRun.runId },
    );
    expect(novSync.totalGrossCommissionVnd).toBe('2000000');
    expect(novSync.totalClawbackVnd).toBe('-5000000');
    expect(novSync.totalPayableCommissionVnd).toBe('0');
    expect(novSync.totalCarryoverClawbackVnd).toBe('3000000');
    expect(novSync.art102FlooredEmployees).toEqual([
      {
        employeeId: o.empAId,
        rawNetVnd: '-3000000',
        payableCommissionVnd: '0',
        carryoverClawbackVnd: '3000000',
      },
    ]);

    const novSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: novRun.runId,
    });
    expect(novSheet.lines.find((l) => l.employeeId === o.empAId)!.inputs.kpiCommission).toBe('0');

    // Art. 102 carryover MUST persist into 2026-12 as a human-approved draft clawback (-3,000,000)
    // and remain idempotent when re-syncing 2026-11.
    await o.exec(o.owner, 'hr.commission.sync_payroll', {
      periodMonth: '2026-11',
      runId: novRun.runId,
    });
    const { rows: carryoverRows } = await adminPool.query<{
      id: string;
      status: string;
      line_kind: string;
      commission_amount_vnd: string;
      source_order_number: string;
    }>(
      `SELECT id, status, line_kind, commission_amount_vnd, source_order_number
       FROM ludy_hr.commission_statement_line
       WHERE org_id = $1 AND employee_id = $2 AND period_month = '2026-12' AND line_kind = 'clawback'`,
      [o.orgId, o.empAId],
    );
    expect(carryoverRows).toHaveLength(1);
    expect(carryoverRows[0]).toMatchObject({
      status: 'draft',
      line_kind: 'clawback',
      source_order_number: 'CARRYOVER-2026-11',
    });
    expect(money(carryoverRows[0]!.commission_amount_vnd).eq(money('-3000000'))).toBe(true);

    // Approve the 2026-12 carryover clawback + a 5,000,000 commission (5% of 100M) -> 2026-12 sync nets to 2,000,000!
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: carryoverRows[0]!.id });
    const decComm = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: o.empAId,
        grossRevenueVnd: '100000000',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: decComm.lineId });

    const decRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-12' });
    const decSync = await o.exec<HrCommissionSyncPayrollResult>(
      o.owner,
      'hr.commission.sync_payroll',
      { periodMonth: '2026-12', runId: decRun.runId },
    );
    expect(decSync.totalGrossCommissionVnd).toBe('5000000');
    expect(decSync.totalClawbackVnd).toBe('-3000000');
    expect(decSync.totalPayableCommissionVnd).toBe('2000000');
    expect(decSync.totalCarryoverClawbackVnd).toBe('0');
    const decSheetAfter = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: decRun.runId,
    });
    expect(decSheetAfter.lines.find((l) => l.employeeId === o.empAId)!.inputs.kpiCommission).toBe(
      '2000000',
    );

    // Stale draft carryover cleanup: floor empB in 2026-11 so draft CARRYOVER-2026-11 is created
    // in 2026-12, then approve an extra 2026-11 commission for empB and re-sync -> draft carryover
    // MUST be auto-cancelled so the clawback can never be recovered twice.
    const empBOctComm = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empBId,
        grossRevenueVnd: '60000000', // 5% = 3,000,000
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: empBOctComm.lineId });
    const empBNovClawback = await o.exec<HrCommissionClawbackCreateResult>(
      o.owner,
      'hr.commission.clawback.create',
      {
        periodMonth: '2026-11',
        items: [{ sourceLineId: empBOctComm.lineId, refundRatioPct: '100' }],
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', {
      lineId: empBNovClawback.createdLineIds[0]!,
    });
    await o.exec(o.owner, 'hr.commission.sync_payroll', {
      periodMonth: '2026-11',
      runId: novRun.runId,
    });
    const { rows: empBCarryDraft } = await adminPool.query<{ id: string; status: string }>(
      `SELECT id, status FROM ludy_hr.commission_statement_line
       WHERE org_id = $1 AND employee_id = $2 AND period_month = '2026-12'
         AND line_kind = 'clawback' AND source_order_number = 'CARRYOVER-2026-11'`,
      [o.orgId, o.empBId],
    );
    expect(empBCarryDraft).toHaveLength(1);
    expect(empBCarryDraft[0]!.status).toBe('draft');

    // Approve extra 4,000,000 commission for empB in 2026-11 -> raw net becomes +1,000,000 -> re-sync cancels stale draft.
    const empBNovExtra = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empBId,
        grossRevenueVnd: '80000000', // 5% = 4,000,000
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: empBNovExtra.lineId });
    await o.exec(o.owner, 'hr.commission.sync_payroll', {
      periodMonth: '2026-11',
      runId: novRun.runId,
    });
    const { rows: empBCarryAfter } = await adminPool.query<{ status: string }>(
      `SELECT status FROM ludy_hr.commission_statement_line
       WHERE org_id = $1 AND employee_id = $2 AND period_month = '2026-12'
         AND line_kind = 'clawback' AND source_order_number = 'CARRYOVER-2026-11'`,
      [o.orgId, o.empBId],
    );
    expect(empBCarryAfter.map((r) => r.status)).toEqual(['cancelled']);

    // Over-approved carryover reconciliation: empA already has an APPROVED -3,000,000 carryover in 2026-12.
    // Approving an extra +2,000,000 commission for empA in 2026-11 shrinks target carryover to 1,000,000 ->
    // re-sync succeeds (never deadlocks 2026-11) and creates an idempotent compensating positive draft
    // adjustment (CARRYOVER-OFFSET-2026-11, +2,000,000) in 2026-12 for human approval.
    const empANovExtra = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        grossRevenueVnd: '40000000', // +2,000,000 shrinks target carryover from 3M to 1M < 3M approved
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: empANovExtra.lineId });
    await o.exec(o.owner, 'hr.commission.sync_payroll', {
      periodMonth: '2026-11',
      runId: novRun.runId,
    });
    const { rows: empAOffsetRows } = await adminPool.query<{
      line_kind: string;
      status: string;
      commission_amount_vnd: string;
    }>(
      `SELECT line_kind, status, commission_amount_vnd FROM ludy_hr.commission_statement_line
       WHERE org_id = $1 AND employee_id = $2 AND period_month = '2026-12'
         AND source_order_number = 'CARRYOVER-OFFSET-2026-11'`,
      [o.orgId, o.empAId],
    );
    expect(empAOffsetRows).toHaveLength(1);
    expect(empAOffsetRows[0]).toMatchObject({ line_kind: 'adjustment', status: 'draft' });
    expect(money(empAOffsetRows[0]!.commission_amount_vnd).eq(money('2000000'))).toBe(true);

    // Manual kpiCommission override protection: refuse sync with 409 HR_COMMISSION_PAYROLL_NOT_SYNCED.
    const janComm = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2027-01',
        employeeId: o.empAId,
        grossRevenueVnd: '20000000',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: janComm.lineId });

    const janRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2027-01' });
    const janSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: janRun.runId,
    });
    const janLineA = janSheet.lines.find((l) => l.employeeId === o.empAId)!;
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: janLineA.id,
      inputs: {
        ...janLineA.inputs,
        kpiCommission: '999000',
      },
    });

    await expect(
      o.exec(o.owner, 'hr.commission.sync_payroll', {
        periodMonth: '2027-01',
        runId: janRun.runId,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_PAYROLL_NOT_SYNCED' });
  });

  it('exports formula-safe XLSX with zero formula cells, zero salary columns, zero PII/VND in audit_event, and strict RBAC', async () => {
    const o = await setupOrg();

    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: '=HYPERLINK("https://evil.test","Click")',
      presetKind: 'flat_rate',
      recognitionBasis: 'collected_131',
      revenueBasis: 'subtotal_ex_vat',
      flatRatePct: '5',
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    const xlsxLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        sourceOrderNumber: '+cmd|\' /C calc\'!A0',
        grossRevenueVnd: '60000000',
        note: '\t=SUM(A1:A5) ghi chu doc hai',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: xlsxLine.lineId });

    // L1 dept manager, sales rep, and viewer MUST get 403.
    for (const userId of [o.deptMgrA, o.repA, o.viewer]) {
      await expect(
        o.exec(userId, 'hr.commission.export_xlsx', { periodMonth: '2026-10', lang: 'vi' }),
      ).rejects.toMatchObject({ status: 403 });
    }

    const exported = await o.exec<HrCommissionExportXlsxResult>(
      o.owner,
      'hr.commission.export_xlsx',
      { periodMonth: '2026-10', lang: 'vi' },
    );
    expect(exported.mimeType).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(exported.lineCount).toBe(1);
    expect(exported.employeeCount).toBe(1);
    expect(exported.payableCommissionVnd).toBe('3000000');

    const inspection = await inspectSalesCommissionWorkbook(Buffer.from(exported.base64, 'base64'));
    expect(inspection.sheetNames).toHaveLength(2);
    expect(inspection.formulaCells).toBe(0);
    for (const s of inspection.stringValues) {
      expect(s).not.toMatch(/^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u);
    }
    expect(inspection.stringValues).toContain('\'=HYPERLINK("https://evil.test","Click")');
    expect(inspection.stringValues).toContain('\'+cmd|\' /C calc\'!A0');
    expect(inspection.stringValues).toContain('\'=SUM(A1:A5) ghi chu doc hai');

    // Audit event must carry ZERO raw VND amounts or employee names.
    const { rows: auditRows } = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.commission.export_xlsx' AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(auditRows).toHaveLength(1);
    const auditJson = JSON.stringify(auditRows[0]!.detail);
    expect(auditJson).not.toContain('3000000');
    expect(auditJson).not.toContain('60000000');
    expect(auditJson).not.toContain('Nguyen Van Sales Nam Bi Mat');
  });

  it('runs Ly 3 deterministic checks and metered hr.commission_brief outside DB trx with AI-off parity, kill-switch, budget fallback, and L1 department isolation', async () => {
    expect(AI_FEATURES['hr.commission_brief']).toBe('hr');
    const o = await setupOrg();

    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Hoa hong don xac nhan 5%',
      presetKind: 'flat_rate',
      recognitionBasis: 'confirmed_order',
      revenueBasis: 'subtotal_ex_vat',
      flatRatePct: '5',
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    // Create 1 draft commission in Dept A (Finance 131 invoiced but UNPAID -> unpaid risk) and 1 in Dept B.
    const cust = await o.createCustomer('Khach Hang Bi Mat Brief');
    const orderUnpaid = await o.createSalesOrder({
      buyerPartyId: cust,
      buyerName: 'Khach Hang Bi Mat Brief',
      ownerUserId: o.repA,
      orderDate: '2026-10-08',
      subtotalVnd: '80000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: cust,
      orderId: orderUnpaid.orderId,
      invoiceNumber: '0000301',
      date: '2026-10-09',
      totalVnd: '80000000',
    });
    const briefGen = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10' },
    );
    expect(briefGen.createdCount).toBe(1);

    await o.exec(o.owner, 'hr.commission.statement.create_manual', {
      periodMonth: '2026-10',
      employeeId: o.empBId,
      grossRevenueVnd: '30000000',
    });

    // Rep and viewer MUST get 403.
    for (const userId of [o.repA, o.viewer]) {
      await expect(
        generateHrCommissionBrief(
          hrCommissionAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
          buildBriefPorts(o.orgId, userId),
          rt,
          o.orgId,
          asUser(userId),
          { periodMonth: '2026-10', lang: 'vi' },
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 1. AI-off deterministic VI & EN parity.
    const offVi = await generateHrCommissionBrief(
      hrCommissionAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { periodMonth: '2026-10', lang: 'vi' },
    );
    expect(offVi.scope).toBe('org');
    expect(offVi.ai).toEqual({ ok: false, reason: 'off' });
    expect(offVi.tainted).toBe(true);
    expect(offVi.humanApprovalRequired).toBe(true);
    expect(offVi.checks.map((c) => c.code)).toEqual([
      'unpaid_order_commission_risk',
      'duplicate_or_cancelled_order_clawback',
      'commission_pool_margin_spike',
    ]);
    expect(offVi.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(offVi.checks[0]!.count).toBe(1);
    expect(offVi.checks[0]!.severity).toBe('warn');
    expect(offVi.summary).toContain('2026-10');
    expect(JSON.stringify(offVi)).not.toContain('Nguyen Van Sales Nam Bi Mat');
    expect(JSON.stringify(offVi)).not.toContain('Khach Hang Bi Mat Brief');

    // 2. Metered pseudonymized AI path (`admit:hr.commission_brief` + `record:hr.commission_brief`).
    const meterEvents: string[] = [];
    const testMeter: AiMeter = {
      admit: async (call) => {
        meterEvents.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        meterEvents.push(`record:${call.feature}`);
      },
    };
    const aiRes = await generateHrCommissionBrief(
      hrCommissionAi(
        {
          hrCommissionBrief: (briefInput, opts) =>
            askCommissionBrief(briefInput, {
              forbidden: opts?.forbidden,
              generate: async () => {
                const res = await metered('hr.commission_brief', async () => ({
                  output: {
                    summary:
                      'Kỳ 2026-10: có 2 dòng hoa hồng (2 nháp), 1 rủi ro đơn chưa thu tiền 131 cần kiểm tra.',
                    highlights: ['E1 với O1 có khoản hoa hồng 4.000.000 đồng chưa thu tiền 131.'],
                    nextActions: ['Quản lý đối chiếu công nợ 131 trước khi duyệt hoa hồng.'],
                  },
                  usage: { inputTokens: 120, outputTokens: 80 },
                }));
                return { output: res.output, usage: res.usage };
              },
            }),
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { periodMonth: '2026-10', lang: 'vi' },
      testMeter,
    );
    expect(aiRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.humanApprovalRequired).toBe(true);
    expect(meterEvents).toEqual(['admit:hr.commission_brief', 'record:hr.commission_brief']);

    // 3. Budget exhaustion degrades cleanly to deterministic fallback.
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await generateHrCommissionBrief(
      hrCommissionAi(
        {
          hrCommissionBrief: (briefInput, opts) =>
            askCommissionBrief(briefInput, {
              forbidden: opts?.forbidden,
              generate: async () => {
                await metered('hr.commission_brief', async () => ({
                  output: { summary: 'unused', highlights: [], nextActions: [] },
                  usage: { inputTokens: 1, outputTokens: 1 },
                }));
                return { output: null };
              },
            }),
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { periodMonth: '2026-10', lang: 'vi' },
      budgetMeter,
    );
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });

    // 4. L1 department manager sees strictly own department (`scope: 'department'`, zero Dept B / salary data).
    const deptMgrRes = await generateHrCommissionBrief(
      hrCommissionAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      buildBriefPorts(o.orgId, o.deptMgrA),
      rt,
      o.orgId,
      asUser(o.deptMgrA),
      { periodMonth: '2026-10', lang: 'vi' },
    );
    expect(deptMgrRes.scope).toBe('department');
    expect(deptMgrRes.summary).toContain('1 dòng hoa hồng');
    expect(JSON.stringify(deptMgrRes)).not.toContain('1500000');
    expect(JSON.stringify(deptMgrRes)).not.toContain('1.500.000');
    expect(JSON.stringify(deptMgrRes)).not.toContain('15000000');
    expect(JSON.stringify(deptMgrRes)).not.toContain('Tran Thi Sales Bac Bi Mat');

    // 5. Kill switch (`ludy_kernel.kill_switch`) forces AI off without invoking generator.
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by)
       VALUES ($1, 'module', 'hr', $2)`,
      [o.orgId, o.owner],
    );
    let calledUnderKillSwitch = false;
    const killRes = await generateHrCommissionBrief(
      hrCommissionAi(
        {
          hrCommissionBrief: async () => {
            calledUnderKillSwitch = true;
            throw new Error('should not run when ai_stopped = true');
          },
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { periodMonth: '2026-10', lang: 'vi' },
      testMeter,
    );
    expect(calledUnderKillSwitch).toBe(false);
    expect(killRes.ai).toEqual({ ok: false, reason: 'off' });

    // 6. Live Finance 131 re-check: once orderUnpaid is paid in full, unpaid_order_commission_risk drops to 0.
    await o.recordReceipt131({
      customerPartyId: cust,
      date: '2026-10-15',
      amountVnd: '80000000',
    });
    const afterPaidRes = await generateHrCommissionBrief(
      hrCommissionAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { periodMonth: '2026-10', lang: 'vi' },
    );
    expect(afterPaidRes.checks[0]!.code).toBe('unpaid_order_commission_risk');
    expect(afterPaidRes.checks[0]!.count).toBe(0);
    expect(afterPaidRes.checks[0]!.severity).toBe('info');
  });

  it('surfaces content-free Vy commission watches in hr.action_feed with strict department/payroll isolation and dispatches Stage 37 hr.approval_waiting notifications', async () => {
    const o = await setupOrg();

    // Open a draft payroll run so payroll watches exist for owner, verifying L1 dept manager NEVER sees them.
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });

    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Hoa hong mac dinh 5%',
      presetKind: 'flat_rate',
      recognitionBasis: 'manual_batch',
      revenueBasis: 'subtotal_ex_vat',
      flatRatePct: '5',
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    // Create 1 draft commission in Dept A, 1 approved + draft clawback in Dept A, and 1 draft commission in Dept B.
    const draftA = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        grossRevenueVnd: '50000000',
      },
    );
    const approvedForCb = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-09',
        employeeId: o.empAId,
        grossRevenueVnd: '30000000',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: approvedForCb.lineId });

    await o.exec<HrCommissionClawbackCreateResult>(o.owner, 'hr.commission.clawback.create', {
      periodMonth: '2026-10',
      items: [{ sourceLineId: approvedForCb.lineId, refundRatioPct: '100' }],
    });

    await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empBId,
        grossRevenueVnd: '40000000',
      },
    );

    const nowIso = '2026-10-15T09:00:00+07:00';

    // Owner sees both watches across all departments (`commission-pending-approval` = 2, `commission-clawback-review` = 1).
    const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', { now: nowIso });
    expect(ownerFeed.llmCost).toBe(0);
    expect(ownerFeed.items.find((i) => i.id === 'commission-pending-approval')).toMatchObject({
      category: 'commission_pending_approval',
      count: 2,
      href: '/hr/employees',
      tabHint: 'commissions',
    });
    expect(ownerFeed.items.find((i) => i.id === 'commission-clawback-review')).toMatchObject({
      category: 'commission_clawback_review',
      count: 1,
      href: '/hr/employees',
      tabHint: 'commissions',
    });
    expect(ownerFeed.items.some((i) => i.id === 'draft-payroll-runs')).toBe(true);
    // Strictly content-free: zero raw VND amounts or employee names.
    const ownerFeedJson = JSON.stringify(ownerFeed);
    expect(ownerFeedJson).not.toContain('2500000');
    expect(ownerFeedJson).not.toContain('1500000');
    expect(ownerFeedJson).not.toContain('Nguyen Van Sales Nam Bi Mat');
    expect(ownerFeedJson).not.toContain('Tran Thi Sales Bac Bi Mat');

    // L1 Dept Manager A sees ONLY Dept A's counts (1 pending commission, 1 clawback review), href '/hr/my', ZERO payroll watches.
    const mgrAFeed = await o.query<HrActionFeedResult>(o.deptMgrA, 'hr.action_feed', {
      now: nowIso,
    });
    expect(mgrAFeed.llmCost).toBe(0);
    expect(mgrAFeed.items.find((i) => i.id === 'commission-pending-approval')).toMatchObject({
      category: 'commission_pending_approval',
      count: 1,
      href: '/hr/my',
      tabHint: 'commissions',
    });
    expect(mgrAFeed.items.find((i) => i.id === 'commission-clawback-review')).toMatchObject({
      category: 'commission_clawback_review',
      count: 1,
      href: '/hr/my',
      tabHint: 'commissions',
    });
    expect(
      mgrAFeed.items.some(
        (i) =>
          i.id === 'draft-payroll-runs' ||
          i.id === 'chuyen-can-near-miss' ||
          i.id === 'branch-cost-spike',
      ),
    ).toBe(false);

    // Viewer gets empty action feed.
    const viewerFeed = await o.query<HrActionFeedResult>(o.viewer, 'hr.action_feed', {
      now: nowIso,
    });
    expect(viewerFeed.items).toEqual([]);

    // Stage 37 content-free `hr.approval.waiting` event emitted on commission create and dispatched via workerRt.
    const { rows: outboxRows } = await adminPool.query<{
      id: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT id, payload
       FROM ludy_kernel.outbox_event
       WHERE org_id = $1
         AND type = 'hr.approval.waiting'
         AND payload->>'requestKind' = 'commission_statement'
         AND payload->>'requestId' = $2`,
      [o.orgId, draftA.lineId],
    );
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]!.payload.departmentManagerUserId).toBe(o.deptMgrA);

    const dispatchRes = await workerRt.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: outboxRows[0]!.id },
      { actor: asSystem, orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(dispatchRes.sent).toBe(2); // admin + deptMgrA (owner created draftA, so actor is skipped)

    const { rows: notifRows } = await adminPool.query<{
      user_id: string;
      kind: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT user_id, kind, detail
       FROM ludy_kernel.notification
       WHERE org_id = $1
         AND kind = 'hr.approval_waiting'`,
      [o.orgId],
    );
    const notifiedUsers = new Set(notifRows.map((r) => r.user_id));
    expect(notifiedUsers.has(o.owner)).toBe(false);
    expect(notifiedUsers.has(o.admin)).toBe(true);
    expect(notifiedUsers.has(o.deptMgrA)).toBe(true);
    expect(notifiedUsers.has(o.deptMgrB)).toBe(false);
    expect(notifiedUsers.has(o.repA)).toBe(false);
    for (const row of notifRows) {
      expect(row.detail).toEqual({});
    }
  });

  it('surfaces financeUnavailable while failing closed on prior-month orders when prior-end or period-activity Finance lookup fails mid-transaction (#11068)', async () => {
    const o = await setupOrg();

    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Hoa hong thu tien 5% (#11068)',
      presetKind: 'flat_rate',
      recognitionBasis: 'collected_131',
      revenueBasis: 'subtotal_ex_vat',
      flatRatePct: '5',
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    // Prior-month order (2026-10) collected late in 2026-11.
    const custPriorLate = await o.createCustomer('Cong ty Thu Muon 11068');
    const orderPriorLate = await o.createSalesOrder({
      buyerPartyId: custPriorLate,
      buyerName: 'Cong ty Thu Muon 11068',
      ownerUserId: o.repA,
      orderDate: '2026-10-20',
      subtotalVnd: '30000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custPriorLate,
      orderId: orderPriorLate.orderId,
      invoiceNumber: '0011068',
      date: '2026-10-21',
      totalVnd: '30000000',
    });
    await o.recordReceipt131({
      customerPartyId: custPriorLate,
      date: '2026-11-05',
      amountVnd: '30000000',
    });

    // Current-month order (2026-11) collected in 2026-11.
    const custCurrPaid = await o.createCustomer('Cong ty Thu Trong Ky 11068');
    const orderCurrPaid = await o.createSalesOrder({
      buyerPartyId: custCurrPaid,
      buyerName: 'Cong ty Thu Trong Ky 11068',
      ownerUserId: o.repA,
      orderDate: '2026-11-10',
      subtotalVnd: '50000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custCurrPaid,
      orderId: orderCurrPaid.orderId,
      invoiceNumber: '0011069',
      date: '2026-11-11',
      totalVnd: '50000000',
    });
    await o.recordReceipt131({
      customerPartyId: custCurrPaid,
      date: '2026-11-12',
      amountVnd: '50000000',
    });

    const buildPartialFinanceRuntime = (
      mode: 'prior_end_off' | 'prior_end_denied' | 'period_activity_off',
    ) => {
      const wrappedFinanceQueries = financeQueries.map((q) => {
        if (mode === 'period_activity_off' && q.name === 'finance.sales_order.period_activity') {
          return {
            ...q,
            handler: async () => {
              throw new DomainError('MODULE_OFF', 403, 'Finance module disabled during activity scan');
            },
          } as unknown as QueryDef<unknown, unknown>;
        }
        if (mode !== 'period_activity_off' && q.name === 'finance.sales_order.settlement') {
          const origHandler = q.handler as (
            ctx: unknown,
            input: { asOfDate?: string },
          ) => Promise<unknown>;
          return {
            ...q,
            handler: async (ctx: unknown, input: { asOfDate?: string }) => {
              if (input.asOfDate === '2026-10-31') {
                throw new DomainError(
                  mode === 'prior_end_off' ? 'MODULE_OFF' : SIGNAL_PARTIAL_VIEW_CODE,
                  403,
                  mode === 'prior_end_off'
                    ? 'Finance module disabled mid-transaction before lookbackEnd lookup'
                    : 'Partial view scope on lookbackEnd lookup',
                );
              }
              return origHandler(ctx, input);
            },
          } as unknown as QueryDef<unknown, unknown>;
        }
        return q;
      });
      return new Runtime(createDb(appPool), {
        manifests: TEST_MANIFESTS,
        sessions: createSessionStatusSource('off'),
        subjectVault,
        readAuditKey: randomBytes(32),
        stepUp: 'required' as const,
      }).register({
        commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...hrCommands],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...crmQueries,
          ...wrappedFinanceQueries,
          ...hrQueries,
        ],
      });
    };

    // Case 1: priorEndFinanceLookup returns MODULE_OFF while periodEnd financeLookup succeeded.
    const priorOffRt = buildPartialFinanceRuntime('prior_end_off');
    const previewOff = await priorOffRt.query<HrCommissionStatementPreviewResult>(
      'hr.commission.statement.preview',
      { periodMonth: '2026-11' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(previewOff.crmUnavailable).toBe(false);
    expect(previewOff.financeUnavailable).toBe(true);
    expect(previewOff.fallbackMode).toBe('confirmed_order_only');
    expect(previewOff.fallbackSuggestions).toEqual(['confirmed_order', 'manual_batch']);
    // Fail-closed: prior-month order is never attributed without lookbackEnd verification.
    expect(previewOff.lines.some((l) => l.sourceOrderId === orderPriorLate.orderId)).toBe(false);
    // Current-month order verified at periodEnd remains accurately evaluated.
    const currPreviewOff = previewOff.lines.find((l) => l.sourceOrderId === orderCurrPaid.orderId);
    expect(currPreviewOff).toMatchObject({
      eligible: true,
      settlementState: 'paid',
      commissionAmountVnd: '2500000',
    });

    // confirmed_order override MUST still be rejected with 422 because periodEnd Finance was live.
    await expect(
      priorOffRt.execute(
        'hr.commission.statement.generate',
        { periodMonth: '2026-11', recognitionBasisOverride: 'confirmed_order' },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });

    // Case 2: priorEndFinanceLookup returns SIGNAL_PARTIAL_VIEW_CODE ('denied') -> manual_batch_only.
    const priorDeniedRt = buildPartialFinanceRuntime('prior_end_denied');
    const previewDenied = await priorDeniedRt.query<HrCommissionStatementPreviewResult>(
      'hr.commission.statement.preview',
      { periodMonth: '2026-11' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(previewDenied.crmUnavailable).toBe(false);
    expect(previewDenied.financeUnavailable).toBe(true);
    expect(previewDenied.fallbackMode).toBe('manual_batch_only');
    expect(previewDenied.fallbackSuggestions).toEqual(['manual_batch']);
    expect(previewDenied.lines.some((l) => l.sourceOrderId === orderPriorLate.orderId)).toBe(false);

    // Case 3: period_activity returns MODULE_OFF while periodEnd settlement succeeds.
    const activityOffRt = buildPartialFinanceRuntime('period_activity_off');
    const previewActivityOff = await activityOffRt.query<HrCommissionStatementPreviewResult>(
      'hr.commission.statement.preview',
      { periodMonth: '2026-11' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(previewActivityOff.crmUnavailable).toBe(false);
    expect(previewActivityOff.financeUnavailable).toBe(true);
    expect(previewActivityOff.fallbackMode).toBe('confirmed_order_only');
    expect(previewActivityOff.fallbackSuggestions).toEqual(['confirmed_order', 'manual_batch']);
    expect(previewActivityOff.lines.some((l) => l.sourceOrderId === orderPriorLate.orderId)).toBe(
      false,
    );

    // Case 4: generate under partial prior-end MODULE_OFF surfaces financeUnavailable=true in both
    // response and audit_event, does not create a row for the prior-month order, and recovers cleanly
    // on an idempotent re-run once Finance is fully available again.
    const genPartial = await priorOffRt.execute<HrCommissionStatementGenerateResult>(
      'hr.commission.statement.generate',
      { periodMonth: '2026-11' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(genPartial.crmUnavailable).toBe(false);
    expect(genPartial.financeUnavailable).toBe(true);
    expect(genPartial.fallbackMode).toBe('confirmed_order_only');
    expect(genPartial.fallbackSuggestions).toEqual(['confirmed_order', 'manual_batch']);
    expect(genPartial.createdCount).toBe(1);
    expect(genPartial.totalCreatedCommissionVnd).toBe('2500000');

    const { rows: partialRows } = await adminPool.query<{ source_order_id: string }>(
      `SELECT source_order_id FROM ludy_hr.commission_statement_line
       WHERE org_id = $1 AND period_month = '2026-11'`,
      [o.orgId],
    );
    expect(partialRows.map((r) => r.source_order_id)).toEqual([orderCurrPaid.orderId]);

    const { rows: genAuditRows } = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.commission.statement.generate' AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(genAuditRows).toHaveLength(1);
    expect(genAuditRows[0]!.detail.financeUnavailable).toBe(true);

    // Recovery: re-running generate with full Finance availability picks up orderPriorLate idempotently.
    const genRecovered = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-11' },
    );
    expect(genRecovered.financeUnavailable).toBe(false);
    expect(genRecovered.fallbackMode).toBe('live');
    expect(genRecovered.fallbackSuggestions).toEqual([]);
    expect(genRecovered.createdCount).toBe(1);
    expect(genRecovered.skippedDuplicateCount).toBe(1);
    expect(genRecovered.totalCreatedCommissionVnd).toBe('1500000');
  });
});
