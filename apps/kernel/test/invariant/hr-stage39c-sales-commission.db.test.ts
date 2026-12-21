// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C S39C-1 + S39C-5 Wave 2 (#10855, #10859, docs/plan/payroll.md section 40):
// Self-contained PostgreSQL 17 security invariant suite for Automated Sales Commission &
// Multi-Tier Incentive Engine:
// 1. Cross-org & legal-entity le_scope RLS isolation, sealed mcp_tool/member_vy denial,
//    DELETE false on both tables, pg_proc search_path hardening, and org_purge cleanup
//    (including self-FK clawback rows) with zero cross-org side effects.
// 2. Anti-duplicate order & clawback partial unique indexes, approved amount immutability,
//    frozen-run & wrong-month payroll sync refusal, and single-shot sync immutability.
// 3. Strict RBAC & salary isolation: sales rep (member) sees strictly own rows (0 peer rows
//    at PG RLS and oRPC) and gets 403 on plan/generate/approve/sync/XLSX; L1 department
//    manager sees strictly managed department lines with zero salary/payroll fields, cannot
//    self-approve, and gets 403 on plan/sync/XLSX/payroll; sole-owner 1-person OPC self-approval
//    works (selfApproved: true) while non-sole-owner self-approval is rejected.
// 4. PDPL erasure (hr.payroll.employee.erase) redaction & post-erasure write refusal while
//    preserving approved accounting totals and CRM order numbers.
// 5. CRM + Finance 131 attribution, cancelled-order draft clawback proposals (never auto-deducted),
//    VN Labor Code Art. 102 zero-VND net floor + carryoverClawbackVnd, single-shot draft payroll
//    sync into PIT-taxable / outside-BHXH kpiCommission, frozen run refusal across approved/paid/closed
//    plus immutable payroll_run_id lock, zero double counting in department-cost, and apps_off fallback.
// 6. Formula-safe XLSX export (=CMD, +1+1, -2+3, @SUM, leading tab) with zero formula cells, zero
//    salary columns, strict RBAC, and zero raw VND/PII in ludy_kernel.audit_event.
// 7. Ly 3 deterministic llmCost: 0 checks, E1..En / O1..On pseudonymization, PayrollPromptLeakError
//    guard, AI-off/metered/budget/kill-switch fallback, and content-free VyTasksRail watches.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askCommissionBrief,
  buildCommissionBriefPrompt,
  evaluateCommissionDeterministicChecks,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  ORDER_SOURCE_KIND,
  type HrActionFeedResult,
  type HrCommissionClawbackCreateResult,
  type HrCommissionClawbackScanResult,
  type HrCommissionExportXlsxResult,
  type HrCommissionPlanActionResult,
  type HrCommissionStatementActionResult,
  type HrCommissionStatementGenerateResult,
  type HrCommissionStatementListResult,
  type HrCommissionStatementPreviewResult,
  type HrCommissionSyncPayrollResult,
  type HrDepartmentCostResult,
  type HrDepartmentWritten,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfCommissionStatementListResult,
  type HrWritten,
  type LegalEntity,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  inspectSalesCommissionWorkbook,
  neutralizeCommissionCellText,
  type HrCommissionBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  generateHrCommissionBrief,
  hrCommissionAi,
  type HrCommissionBriefPorts,
} from '../../src/hr-commission-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
    PAYROLL_POSTING_MAPS: Object.freeze(
      Object.fromEntries(
        Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
          regime,
          Object.freeze({
            ...map,
            status: 'confirmed' as const,
            adjustments: Object.freeze({ ...map.adjustments, status: 'confirmed' as const }),
          }),
        ]),
      ),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('HR Stage 39C Sales Commission Security Invariants (#10855, #10859)', () => {
  const dbName = `ludy_inv_hr39c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function withTenantCtx<T>(
    ctxObj: Record<string, unknown>,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [JSON.stringify(ctxObj)]);
      await client.query(`SET LOCAL ROLE ${dbIds.role('tenant')}`);
      const out = await fn(client);
      await client.query('ROLLBACK');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function expectSqlRejects(
    client: pg.PoolClient,
    sqlText: string,
    params: readonly unknown[],
    matcher: { code?: string; message?: RegExp },
    label?: string,
  ): Promise<void> {
    await client.query('SAVEPOINT inv_sp');
    try {
      const expected: Record<string, unknown> = {};
      if (matcher.code) expected.code = matcher.code;
      if (matcher.message) expected.message = expect.stringMatching(matcher.message);
      await expect(client.query(sqlText, [...params]), label).rejects.toMatchObject(expected);
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT inv_sp');
      await client.query('RELEASE SAVEPOINT inv_sp');
    }
  }

  async function setupOrg(prefix: string, opts?: { soleOwnerOpc?: boolean }) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39c1-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39c1-inv.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 39C');
    const { orgId } = await createOrg(rt, asMfa(owner), `Cty S39C ${tag}`);
    const leDefault = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    let openStageId: string | null = null;
    let seq = 0;

    const ensurePipeline = async () => {
      if (openStageId) return openStageId;
      await exec(owner, 'crm.pipeline.setup', {});
      openStageId = (
        await adminPool.query<{ id: string }>(
          "SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 AND kind = 'open' LIMIT 1",
          [orgId],
        )
      ).rows[0]!.id;
      return openStageId;
    };

    const createCustomer = async (name: string) => {
      const id = randomUUID();
      await adminPool.query(
        "INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)",
        [orgId, id, name],
      );
      return id;
    };

    const createSalesOrder = async (orderOpts: {
      buyerPartyId: string;
      buyerName: string;
      ownerUserId: string;
      orderDate: string;
      subtotalVnd: string;
      vatVnd?: string;
      status?: 'confirmed' | 'cancelled';
      number?: string;
    }) => {
      const stageId = await ensurePipeline();
      seq += 1;
      const dealId = randomUUID();
      const quoteId = randomUUID();
      const orderId = randomUUID();
      const vat = orderOpts.vatVnd ?? '0';
      const total = money(orderOpts.subtotalVnd).plus(money(vat)).toFixed(0);
      const orderNumber = orderOpts.number ?? `DH-39CINV-${String(seq).padStart(4, '0')}`;
      await adminPool.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, owner_user_id, created_by)
         VALUES ($1, $2, $3, $4, $5, 'A', $6, $7)`,
        [orgId, dealId, orderOpts.buyerPartyId, `Deal ${orderNumber}`, stageId, orderOpts.ownerUserId, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', $6, now() - interval '10 days', 'link', $7, $8, $9, $10)`,
        [
          orgId,
          quoteId,
          dealId,
          orderOpts.buyerPartyId,
          owner,
          `BG-${orderNumber}`,
          leDefault,
          orderOpts.subtotalVnd,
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
          orderOpts.buyerPartyId,
          leDefault,
          orderNumber,
          orderOpts.orderDate,
          orderOpts.status ?? 'confirmed',
          orderOpts.buyerName,
          orderOpts.subtotalVnd,
          vat,
          total,
          owner,
        ],
      );
      await adminPool.query(
        `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
         VALUES ($1, $2, $3, 1, 'item', 'San pham B2B', 1, $4, '0%', $4, $5)`,
        [orgId, randomUUID(), orderId, orderOpts.subtotalVnd, vat],
      );
      return { orderId, dealId, orderNumber };
    };

    const recordSaleInvoice131 = async (invOpts: {
      customerPartyId: string;
      orderId: string;
      invoiceNumber: string;
      date: string;
      totalVnd: string;
    }) => {
      const docId = randomUUID();
      const entryId = randomUUID();
      const client = await adminPool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'C26TAA', $4, $5::date, 'VND', $6, 0, $6, 'sale', $7)`,
          [orgId, docId, invOpts.customerPartyId, invOpts.invoiceNumber, invOpts.date, invOpts.totalVnd, leDefault],
        );
        await client.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, credit_account, source_kind, source_id, source_line_no)
           VALUES ($1, $2, 1, 'San pham B2B', $3, '511', $4, $5, 1)`,
          [orgId, docId, invOpts.totalVnd, ORDER_SOURCE_KIND, invOpts.orderId],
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
          [orgId, entryId, invOpts.date, docId, leDefault, invOpts.totalVnd, invOpts.customerPartyId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {
          broken = true;
        });
        throw err;
      } finally {
        client.release(broken);
      }
    };

    const recordReceipt131 = async (rcptOpts: {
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
        [orgId, entryId, rcptOpts.date, randomUUID(), leDefault, rcptOpts.amountVnd, rcptOpts.customerPartyId],
      );
    };

    if (opts?.soleOwnerOpc) {
      const empOwner = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId: leDefault,
        displayName: 'Chu Ho Kinh Doanh OPC',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          baseWage: '20000000',
          region: 'I',
        },
      });
      const empOwnerId = empOwner.employeeId as string;
      await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empOwnerId, userId: owner });
      return {
        orgId,
        leDefault,
        owner,
        admin: owner,
        deptMgrA: owner,
        deptMgrB: owner,
        repA: owner,
        repB: owner,
        viewer: owner,
        deptAId: '',
        deptBId: '',
        empAId: empOwnerId,
        empBId: empOwnerId,
        empOwnerId,
        exec,
        query,
        createCustomer,
        createSalesOrder,
        recordSaleInvoice131,
        recordReceipt131,
      };
    }

    const admin = await person('admin', 'Quan Tri Nhan Su 39C');
    const deptMgrA = await person('deptmgra', 'Truong Phong Kinh Doanh A');
    const deptMgrB = await person('deptmgrb', 'Truong Phong Kinh Doanh B');
    const repA = await person('repa', 'Nguyen Van Sales A');
    const repB = await person('repb', 'Tran Thi Sales B');
    const viewer = await person('viewer', 'Nguoi Xem 39C');

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'viewer')`,
      [orgId, admin, deptMgrA, deptMgrB, repA, repB, viewer],
    );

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
      legalEntityId: leDefault,
      displayName: 'Nguyen Van Sales A',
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
      legalEntityId: leDefault,
      displayName: 'Tran Thi Sales B',
      departmentId: deptB.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '18000000',
        region: 'I',
      },
    });
    const empBId = empB.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: repB });

    const empOwner = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId: leDefault,
      displayName: 'Chu Doanh Nghiep 39C',
      departmentId: deptA.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '30000000',
        region: 'I',
      },
    });
    const empOwnerId = empOwner.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empOwnerId, userId: owner });

    return {
      orgId,
      leDefault,
      owner,
      admin,
      deptMgrA,
      deptMgrB,
      repA,
      repB,
      viewer,
      deptAId: deptA.departmentId,
      deptBId: deptB.departmentId,
      empAId,
      empBId,
      empOwnerId,
      exec,
      query,
      createCustomer,
      createSalesOrder,
      recordSaleInvoice131,
      recordReceipt131,
    };
  }

  function buildBriefPorts(orgId: string, userId: string): HrCommissionBriefPorts {
    const actor = asMfa(userId);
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
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.role('worker');
    workerUrl.password = 'test-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 8 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);
    adminPool.on('error', () => {});
    appPool.on('error', () => {});
    workerPool.on('error', () => {});

    rt = new Runtime(createDb(appPool), {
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
        ...financeQueries,
        ...hrQueries,
      ],
    });

    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries,
        ...financeQueries,
        ...hrQueries,
      ],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootClient.end();
  });

  it('1. enforces cross-org, legal-entity le_scope, sealed mcp/member_vy RLS, DELETE false, pg_proc hardening, and org_purge isolation', async () => {
    const orgA = await setupOrg('rls-a');
    const orgB = await setupOrg('rls-b');

    const { id: leAOther } = await orgA.exec<LegalEntity>(orgA.owner, 'kernel.legal_entity.create', {
      name: 'Chi Nhanh Phap Nhan 2',
      kind: 'branch',
      taxCode: null,
      parentId: orgA.leDefault,
    });

    const planA = await orgA.exec<HrCommissionPlanActionResult>(
      orgA.owner,
      'hr.commission.plan.upsert',
      {
        legalEntityId: orgA.leDefault,
        name: 'Chinh sach Org A',
        presetKind: 'flat_rate',
        flatRatePct: '4',
      },
    );
    const lineA = await orgA.exec<HrCommissionStatementActionResult>(
      orgA.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: orgA.empAId,
        planId: planA.planId,
        grossRevenueVnd: '40000000',
      },
    );
    await orgA.exec(orgA.admin, 'hr.commission.statement.approve', { lineId: lineA.lineId });
    const clawbackA = await orgA.exec<HrCommissionStatementActionResult>(
      orgA.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: orgA.empAId,
        lineKind: 'clawback',
        clawbackOfLineId: lineA.lineId,
        refundRatioPct: '50',
      },
    );

    const planB = await orgB.exec<HrCommissionPlanActionResult>(
      orgB.owner,
      'hr.commission.plan.upsert',
      {
        legalEntityId: orgB.leDefault,
        name: 'Chinh sach Org B',
        presetKind: 'flat_rate',
        flatRatePct: '3',
      },
    );
    const lineB = await orgB.exec<HrCommissionStatementActionResult>(
      orgB.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: orgB.empAId,
        planId: planB.planId,
        grossRevenueVnd: '20000000',
      },
    );

    // Cross-org isolation: Org B owner sees 0 Org A rows
    await withTenantCtx(
      { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        const plans = await client.query(`SELECT id FROM ludy_hr.commission_plan WHERE id = $1`, [planA.planId]);
        const lines = await client.query(`SELECT id FROM ludy_hr.commission_statement_line WHERE id = $1`, [lineA.lineId]);
        expect(plans.rows).toHaveLength(0);
        expect(lines.rows).toHaveLength(0);
      },
    );

    // Legal-entity le_scope isolation: owner scoped to leAOther sees 0 leDefault rows
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [leAOther], flags: [] },
      async (client) => {
        const plans = await client.query(`SELECT id FROM ludy_hr.commission_plan WHERE id = $1`, [planA.planId]);
        const lines = await client.query(`SELECT id FROM ludy_hr.commission_statement_line WHERE id = $1`, [lineA.lineId]);
        expect(plans.rows).toHaveLength(0);
        expect(lines.rows).toHaveLength(0);
      },
    );

    // Sealed mcp_* and member_vy contexts read 0 rows from both tables
    const sealedContexts: ReadonlyArray<{ label: string; ctx: Record<string, unknown> }> = [
      ...(['mcp_company', 'mcp_tool', 'mcp_engage_write'] as const).flatMap((kind) => [
        {
          label: `canonical-mcp:${kind}`,
          ctx: {
            v: 1,
            org: orgA.orgId,
            actor: 'mcp',
            user: null,
            grantor: orgA.owner,
            role: 'admin',
            max_risk: 'R0',
            tainted: true,
            kind,
            le_scope: ['*'],
            flags: [],
          },
        },
        {
          label: `user-owner-with-kind:${kind}`,
          ctx: {
            v: 1,
            org: orgA.orgId,
            actor: 'user',
            user: orgA.owner,
            role: 'owner',
            kind,
            le_scope: ['*'],
            flags: [],
          },
        },
      ]),
      {
        label: 'user-owner-with-kind:member_vy',
        ctx: {
          v: 1,
          org: orgA.orgId,
          actor: 'user',
          user: orgA.owner,
          role: 'owner',
          kind: 'member_vy',
          le_scope: ['*'],
          flags: [],
        },
      },
    ];
    for (const { label, ctx } of sealedContexts) {
      await withTenantCtx(ctx, async (client) => {
        const plans = await client.query(`SELECT id FROM ludy_hr.commission_plan WHERE org_id = $1`, [orgA.orgId]);
        const lines = await client.query(`SELECT id FROM ludy_hr.commission_statement_line WHERE org_id = $1`, [orgA.orgId]);
        expect(plans.rows, `${label} plans`).toHaveLength(0);
        expect(lines.rows, `${label} lines`).toHaveLength(0);
      });
    }

    // Direct SQL DELETE is denied on both tables even for owner
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(
          client,
          `DELETE FROM ludy_hr.commission_plan WHERE org_id = $1`,
          [orgA.orgId],
          { code: '42501' },
          'commission_plan DELETE denied',
        );
        await expectSqlRejects(
          client,
          `DELETE FROM ludy_hr.commission_statement_line WHERE org_id = $1`,
          [orgA.orgId],
          { code: '42501' },
          'commission_statement_line DELETE denied',
        );
      },
    );

    // pg_proc hardening: all 5 trigger functions pin search_path = pg_catalog, pg_temp and revoke EXECUTE
    const guardProcs = [
      'commission_employee_unlink_guard',
      'commission_plan_delete_guard',
      'commission_plan_write_guard',
      'commission_statement_line_delete_guard',
      'commission_statement_line_write_guard',
    ];
    const fnRows = await adminPool.query<{
      proname: string;
      proconfig: string[] | null;
      public_exec: boolean;
      tenant_exec: boolean;
      app_exec: boolean;
      worker_exec: boolean;
    }>(
      `SELECT p.proname,
              p.proconfig,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              pg_catalog.has_function_privilege($2::text, p.oid, 'EXECUTE') AS tenant_exec,
              pg_catalog.has_function_privilege($3::text, p.oid, 'EXECUTE') AS app_exec,
              pg_catalog.has_function_privilege($4::text, p.oid, 'EXECUTE') AS worker_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ludy_hr'
          AND p.proname = ANY($1::text[])
        ORDER BY p.proname`,
      [guardProcs, dbIds.role('tenant'), dbIds.role('app'), dbIds.role('worker')],
    );
    expect(fnRows.rows.map((r) => r.proname)).toEqual(guardProcs);
    for (const fn of fnRows.rows) {
      expect(fn.proconfig ?? [], `${fn.proname} search_path`).toContain('search_path=pg_catalog, pg_temp');
      expect(fn.public_exec, `${fn.proname} PUBLIC execute revoked`).toBe(false);
      expect(fn.tenant_exec, `${fn.proname} tenant execute revoked`).toBe(false);
      expect(fn.app_exec, `${fn.proname} app execute revoked`).toBe(false);
      expect(fn.worker_exec, `${fn.proname} worker execute revoked`).toBe(false);
    }

    // org_purge(Org A) cleans up both tables (including self-FK clawback) and leaves Org B intact
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * dayMs),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } catch (err) {
      if (pInTx) {
        await pClient.query('ROLLBACK').catch(() => {
          pBroken = true;
        });
      }
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'Stage 39C-1 invariant purge check' });
    expect(purged.kind).toBe('purged');
    expect(clawbackA.lineId).toBeTruthy();

    for (const tbl of ['ludy_hr.commission_statement_line', 'ludy_hr.commission_plan']) {
      const leftA = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgA.orgId])
      ).rows[0]?.c;
      const leftB = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgB.orgId])
      ).rows[0]?.c;
      expect(leftA, `${tbl} orgA`).toBe('0');
      expect(leftB, `${tbl} orgB`).toBe('1');
    }
    expect(lineB.lineId).toBeTruthy();
  });

  it('2. enforces anti-duplicate partial unique indexes, approved amount immutability, frozen/wrong-month sync refusal, and single-shot sync immutability', async () => {
    const o = await setupOrg('imm');
    const plan = await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Chinh sach co dinh 4%',
      presetKind: 'flat_rate',
      flatRatePct: '4',
    });

    const orderId = randomUUID();
    const crmLineId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line (
         org_id, id, legal_entity_id, period_month, employee_id, plan_id, department_id,
         line_kind, source_kind, source_order_id, source_order_number, settlement_state,
         split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd,
         status, reviewed_by, reviewed_at, created_by
       ) VALUES (
         $1, $2, $3, '2026-10', $4, $5, $6,
         'commission', 'crm_sales_order', $7, 'SO-INV-9001', 'paid',
         100.000, 50000000.00, 4.000, 2000000.00,
         'approved', $8, now(), $9
       )`,
      [o.orgId, crmLineId, o.leDefault, o.empAId, plan.planId, o.deptAId, orderId, o.admin, o.owner],
    );

    const cb = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        lineKind: 'clawback',
        clawbackOfLineId: crmLineId,
        refundRatioPct: '25',
      },
    );
    expect(cb.commissionAmountVnd).toBe('-500000.00');

    // Seed a second approved line for 2026-09 to test single-shot sync onto a matching draft run
    // while keeping 2026-10 for the same-month frozen-run refusal check.
    const syncableLineId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line (
         org_id, id, legal_entity_id, period_month, employee_id, plan_id, department_id,
         line_kind, source_kind, source_order_id, source_order_number, settlement_state,
         split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd,
         status, reviewed_by, reviewed_at, created_by
       ) VALUES (
         $1, $2, $3, '2026-09', $4, $5, $6,
         'commission', 'crm_sales_order', $7, 'SO-INV-9000', 'paid',
         100.000, 50000000.00, 4.000, 2000000.00,
         'approved', $8, now(), $9
       )`,
      [o.orgId, syncableLineId, o.leDefault, o.empAId, plan.planId, o.deptAId, randomUUID(), o.admin, o.owner],
    );

    const draftRunId = randomUUID();
    const wrongMonthDraftRunId = randomUUID();
    const frozenRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, approved_by, approved_at)
       VALUES ($1, $2, $3, '2026-09', 'draft', 22, NULL, NULL),
              ($1, $4, $3, '2026-11', 'draft', 22, NULL, NULL),
              ($1, $5, $3, '2026-10', 'draft', 22, NULL, NULL)`,
      [o.orgId, draftRunId, o.leDefault, wrongMonthDraftRunId, frozenRunId],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
          SET status = 'approved', approved_by = $3, approved_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, frozenRunId, o.owner],
    );

    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        // Duplicate active order line blocked by partial unique index
        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.commission_statement_line (
             org_id, legal_entity_id, period_month, employee_id, line_kind, source_kind,
             source_order_id, settlement_state, split_pct, eligible_revenue_vnd,
             effective_rate_pct, commission_amount_vnd, status, created_by
           ) VALUES (
             $1, $2, '2026-10', $3, 'commission', 'crm_sales_order',
             $4, 'paid', 100.000, 50000000.00, 4.000, 2000000.00, 'draft', $5
           )`,
          [o.orgId, o.leDefault, o.empAId, orderId, o.owner],
          { code: '23505' },
          'duplicate active order line',
        );

        // Duplicate active clawback on same source line blocked by partial unique index
        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.commission_statement_line (
             org_id, legal_entity_id, period_month, employee_id, line_kind, source_kind,
             clawback_of_line_id, settlement_state, split_pct, eligible_revenue_vnd,
             effective_rate_pct, commission_amount_vnd, status, created_by
           ) VALUES (
             $1, $2, '2026-10', $3, 'clawback', 'manual_batch',
             $4, 'manual', 100.000, 0, 4.000, -100000.00, 'draft', $5
           )`,
          [o.orgId, o.leDefault, o.empAId, crmLineId, o.owner],
          { code: '23505' },
          'duplicate active clawback',
        );

        // Cannot sync onto same-month frozen (approved) run or wrong-month draft run
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET payroll_run_id = $1, synced_at = now()
            WHERE org_id = $2 AND id = $3`,
          [frozenRunId, o.orgId, crmLineId],
          { message: /HR_RUN_NOT_DRAFT/ },
          'frozen run sync blocked',
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET payroll_run_id = $1, synced_at = now()
            WHERE org_id = $2 AND id = $3`,
          [wrongMonthDraftRunId, o.orgId, crmLineId],
          { message: /HR_RUN_NOT_DRAFT/ },
          'wrong-month run sync blocked',
        );

        // Single-shot sync onto matching-month draft run succeeds, then re-sync & amount edits fail forever
        await client.query(
          `UPDATE ludy_hr.commission_statement_line
              SET payroll_run_id = $1, synced_at = now()
            WHERE org_id = $2 AND id = $3`,
          [draftRunId, o.orgId, syncableLineId],
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET payroll_run_id = $1, synced_at = now() + interval '1 second'
            WHERE org_id = $2 AND id = $3`,
          [draftRunId, o.orgId, syncableLineId],
          { message: /HR_COMMISSION_SYNC_IMMUTABLE/ },
          're-sync blocked',
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET commission_amount_vnd = '9999999'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, syncableLineId],
          { message: /HR_COMMISSION_APPROVED_IMMUTABLE/ },
          'approved amount mutation blocked',
        );
      },
    );
  });

  it('3. enforces anti-self-approval/self-cancel vs sole-owner OPC, L1 department scoping with zero salary exposure, and zero raw VND/PII in audit_event', async () => {
    const o = await setupOrg('authz');

    // Beneficiary owner cannot unilaterally self-unlink BEFORE any draft line exists in a multi-approver org
    await expect(
      o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: o.empOwnerId, userId: null }),
    ).rejects.toMatchObject({ status: 403, code: 'HR_COMMISSION_SELF_UNLINK_FORBIDDEN' });

    // Line belonging to owner (beneficiary in a multi-approver org)
    const ownerLine = await o.exec<HrCommissionStatementActionResult>(
      o.admin,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empOwnerId,
        sourceOrderNumber: 'SO-SECRET-39C',
        grossRevenueVnd: '50000000',
        note: 'Ghi chu nhay cam 39C',
      },
    );

    // Beneficiary owner cannot self-approve, self-reject, or self-cancel via Runtime
    await expect(
      o.exec(o.owner, 'hr.commission.statement.approve', { lineId: ownerLine.lineId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.owner, 'hr.commission.statement.reject', { lineId: ownerLine.lineId, decisionNote: 'Tu tu choi' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.owner, 'hr.commission.statement.cancel', { lineId: ownerLine.lineId }),
    ).rejects.toMatchObject({ status: 403 });

    // Neither owner nor admin can unlink payroll_employee.user_id while a draft commission line exists
    await expect(
      o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: o.empOwnerId, userId: null }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' });
    await expect(
      o.exec(o.admin, 'hr.payroll.employee.link_member', { employeeId: o.empOwnerId, userId: null }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' });

    // An admin who approved a commission line for an unlinked employee cannot later link themselves to that employee
    const empUnlinked = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.leDefault,
      displayName: 'Nhan Vien Chua Lien Ket 39C',
      departmentId: o.deptAId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const empUnlinkedId = empUnlinked.employeeId as string;
    const unlinkedLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: empUnlinkedId, grossRevenueVnd: '10000000' },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: unlinkedLine.lineId });
    await expect(
      o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empUnlinkedId, userId: o.admin }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' });

    // Direct SQL trigger also blocks beneficiary self-approve, self-cancel, and draft-time unlink
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.payroll_employee
              SET user_id = NULL
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, o.empOwnerId],
          { message: /HR_COMMISSION_DRAFT_BLOCKS_UNLINK/ },
          'SQL unlink blocked while draft commission line exists',
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET status = 'approved', reviewed_by = $3, reviewed_at = now()
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, ownerLine.lineId, o.owner],
          { message: /HR_COMMISSION_SELF_APPROVAL_FORBIDDEN/ },
          'SQL self-approve blocked',
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET status = 'cancelled'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, ownerLine.lineId],
          { message: /HR_COMMISSION_SELF_APPROVAL_FORBIDDEN/ },
          'SQL self-cancel blocked',
        );
      },
    );

    // Sole-owner 1-person OPC IS allowed to self-approve and self-cancel
    const opc = await setupOrg('opc', { soleOwnerOpc: true });
    const opcApproveLine = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: opc.empOwnerId, grossRevenueVnd: '30000000' },
    );
    const opcApproved = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.approve',
      { lineId: opcApproveLine.lineId },
    );
    expect(opcApproved.status).toBe('approved');
    expect(opcApproved.selfApproved).toBe(true);

    const opcCancelLine = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: opc.empOwnerId, grossRevenueVnd: '10000000' },
    );
    const opcCancelled = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.cancel',
      { lineId: opcCancelLine.lineId },
    );
    expect(opcCancelled.status).toBe('cancelled');

    // L1 department manager scoping + strict salary isolation
    const lineA = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: o.empAId, grossRevenueVnd: '20000000' },
    );
    const lineB = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: o.empBId, grossRevenueVnd: '25000000' },
    );

    const mgrAList = await o.query<HrCommissionStatementListResult>(
      o.deptMgrA,
      'hr.commission.statement.list',
      { periodMonth: '2026-11' },
    );
    const mgrAIds = mgrAList.items.map((i) => i.id);
    expect(mgrAIds).toContain(lineA.lineId);
    expect(mgrAIds).not.toContain(lineB.lineId);
    const mgrAListJson = JSON.stringify(mgrAList);
    expect(mgrAListJson).not.toContain('baseWage');
    expect(mgrAListJson).not.toContain('employeeInsurance');
    expect(mgrAListJson).not.toContain('15000000');
    expect(mgrAListJson).not.toContain('18000000');
    expect(mgrAListJson).not.toContain('30000000');
    for (const item of mgrAList.items) {
      const keys = Object.keys(item);
      for (const forbidden of [
        'baseWage',
        'baseSalary',
        'grossPay',
        'netPay',
        'employeeInsurance',
        'employerInsurance',
        'pitVnd',
        'taxableIncome',
      ]) {
        expect(keys).not.toContain(forbidden);
      }
    }

    // Open a draft payroll run and verify via adminPool that peer payroll_line rows genuinely exist
    // before asserting PG RLS returns 0 peer rows to repA and deptMgrA.
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-11' });
    const seededPeerPayLines = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_hr.payroll_line WHERE org_id = $1 AND employee_id <> $2`,
      [o.orgId, o.empAId],
    );
    expect(Number(seededPeerPayLines.rows[0]?.cnt ?? '0')).toBeGreaterThanOrEqual(2);

    // Sales rep (member) strict isolation: PG RLS & oRPC return strictly own commission rows
    // and 0 rows from manager-only payroll_employment or peer payroll_line tables.
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.repA, role: 'member', le_scope: ['*'], flags: [] },
      async (client) => {
        const commRows = await client.query<{ id: string; employee_id: string }>(
          `SELECT id, employee_id FROM ludy_hr.commission_statement_line WHERE org_id = $1`,
          [o.orgId],
        );
        expect(commRows.rows.map((r) => r.id)).toEqual([lineA.lineId]);
        expect(commRows.rows.every((r) => r.employee_id === o.empAId)).toBe(true);
        const allEmployments = await client.query(
          `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1`,
          [o.orgId],
        );
        const peerPayLines = await client.query(
          `SELECT id FROM ludy_hr.payroll_line WHERE org_id = $1 AND employee_id <> $2`,
          [o.orgId, o.empAId],
        );
        expect(allEmployments.rows).toHaveLength(0);
        expect(peerPayLines.rows).toHaveLength(0);
      },
    );

    const selfRepA = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-11' },
    );
    expect(selfRepA.employeeId).toBe(o.empAId);
    expect(selfRepA.items.map((i) => i.id)).toEqual([lineA.lineId]);
    expect(selfRepA.items.every((i) => i.employeeId === o.empAId)).toBe(true);
    expect(JSON.stringify(selfRepA)).not.toContain(o.empBId);
    expect(JSON.stringify(selfRepA)).not.toContain(o.empOwnerId);

    // Sales rep gets 403 on manager queue, plan writes, generation, approvals, clawbacks, sync, XLSX, and brief
    const repPlan = await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Chinh sach RBAC 39C',
      presetKind: 'flat_rate',
      flatRatePct: '3',
    });
    await expect(
      o.query(o.repA, 'hr.commission.statement.list', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.plan.upsert', {
        name: 'Trai phep rep',
        presetKind: 'flat_rate',
        flatRatePct: '10',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.plan.archive', { planId: repPlan.planId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.repA, 'hr.commission.statement.preview', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.statement.generate', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.statement.create_manual', {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        grossRevenueVnd: '10000000',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.statement.approve', { lineId: lineA.lineId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.statement.reject', { lineId: lineA.lineId, decisionNote: 'Tu choi' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.statement.cancel', { lineId: lineA.lineId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.repA, 'hr.commission.clawback.scan', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.clawback.create', {
        periodMonth: '2026-11',
        items: [{ sourceLineId: lineA.lineId, refundRatioPct: '50' }],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.sync_payroll', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.repA, 'hr.commission.export_xlsx', { periodMonth: '2026-11', lang: 'vi' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.repA, 'hr.commission.brief.read', { periodMonth: '2026-11', lang: 'vi' }),
    ).rejects.toMatchObject({ status: 403 });

    // L1 department manager gets 403 on plan writes, generation, manual create, cancel, clawbacks, sync, XLSX, and payroll
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.plan.upsert', {
        name: 'Trai phep L1',
        presetKind: 'flat_rate',
        flatRatePct: '8',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.plan.archive', { planId: repPlan.planId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.deptMgrA, 'hr.commission.statement.preview', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.generate', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.create_manual', {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        grossRevenueVnd: '10000000',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.cancel', { lineId: lineA.lineId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.deptMgrA, 'hr.commission.clawback.scan', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.clawback.create', {
        periodMonth: '2026-11',
        items: [{ sourceLineId: lineA.lineId, refundRatioPct: '50' }],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.sync_payroll', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.export_xlsx', { periodMonth: '2026-11', lang: 'vi' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.deptMgrA, 'hr.payroll.run.list', {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.deptMgrA, 'hr.payroll.department_cost.summary', {
        fromMonth: '2026-11',
        toMonth: '2026-11',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Viewer gets 403 across all commission read and write endpoints
    await expect(
      o.query(o.viewer, 'hr.commission.statement.list', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.commission.plan.list', {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.commission.plan.upsert', {
        name: 'Trai phep viewer',
        presetKind: 'flat_rate',
        flatRatePct: '5',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.commission.statement.approve', { lineId: lineA.lineId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.commission.sync_payroll', { periodMonth: '2026-11' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.commission.export_xlsx', { periodMonth: '2026-11', lang: 'vi' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.commission.brief.read', { periodMonth: '2026-11', lang: 'vi' }),
    ).rejects.toMatchObject({ status: 403 });

    // Single-owner org WITH another eligible L1 department manager must NOT allow owner self-approval
    const singleOwnerWithL1 = await setupOrg('owner-l1', { soleOwnerOpc: true });
    const l1Mgr = await upsertIdentity(createDb(appPool), {
      issuer: 'hr39c1-inv',
      subject: `l1mgr-${randomUUID().slice(0, 8)}`,
      email: `l1mgr-${randomUUID().slice(0, 8)}@hr39c1-inv.test`,
      name: 'Truong Phong L1 Doc Lap',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [singleOwnerWithL1.orgId, l1Mgr],
    );
    const salesDept = await singleOwnerWithL1.exec<HrDepartmentWritten>(
      singleOwnerWithL1.owner,
      'hr.department.add',
      { name: 'Phong Sales L1', code: 'SALES-L1', payFunction: 'sales' },
    );
    await singleOwnerWithL1.exec(singleOwnerWithL1.owner, 'hr.department.set_manager', {
      departmentId: salesDept.departmentId,
      managerUserId: l1Mgr,
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET department_id = $3, updated_at = now() WHERE org_id = $1 AND id = $2`,
      [singleOwnerWithL1.orgId, singleOwnerWithL1.empOwnerId, salesDept.departmentId],
    );
    const ownerWithL1Line = await singleOwnerWithL1.exec<HrCommissionStatementActionResult>(
      singleOwnerWithL1.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: singleOwnerWithL1.empOwnerId, grossRevenueVnd: '20000000' },
    );
    await expect(
      singleOwnerWithL1.exec(singleOwnerWithL1.owner, 'hr.commission.statement.approve', {
        lineId: ownerWithL1Line.lineId,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      singleOwnerWithL1.exec(singleOwnerWithL1.owner, 'hr.commission.statement.cancel', {
        lineId: ownerWithL1Line.lineId,
      }),
    ).rejects.toMatchObject({ status: 403 });
    const l1Approved = await singleOwnerWithL1.exec<HrCommissionStatementActionResult>(
      l1Mgr,
      'hr.commission.statement.approve',
      { lineId: ownerWithL1Line.lineId },
    );
    expect(l1Approved.status).toBe('approved');

    // Dept A manager cannot see or approve Dept B's line (RLS hides it cleanly -> 404)
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.approve', { lineId: lineB.lineId }),
    ).rejects.toMatchObject({ status: 404, code: 'HR_COMMISSION_LINE_NOT_FOUND' });

    // Strict salary isolation: Dept A manager reads 0 rows from payroll_employment and payroll_line
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.deptMgrA, role: 'member', le_scope: ['*'], flags: [] },
      async (client) => {
        const employments = await client.query(`SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1`, [o.orgId]);
        const payLines = await client.query(`SELECT id FROM ludy_hr.payroll_line WHERE org_id = $1`, [o.orgId]);
        expect(employments.rows).toHaveLength(0);
        expect(payLines.rows).toHaveLength(0);
      },
    );

    // Active L1 department manager linked to an employee in Dept A cannot self-approve or self-reject own commission
    const empMgrA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.leDefault,
      displayName: 'Truong Phong Kinh Doanh A',
      departmentId: o.deptAId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '22000000',
        region: 'I',
      },
    });
    const empMgrAId = empMgrA.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empMgrAId, userId: o.deptMgrA });
    const mgrOwnLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: empMgrAId, grossRevenueVnd: '20000000' },
    );
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.approve', { lineId: mgrOwnLine.lineId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.reject', {
        lineId: mgrOwnLine.lineId,
        decisionNote: 'Tu tu choi dong cua minh',
      }),
    ).rejects.toMatchObject({ status: 403 });
    // Independent admin CAN approve the manager's line
    const mgrLineApproved = await o.exec<HrCommissionStatementActionResult>(
      o.admin,
      'hr.commission.statement.approve',
      { lineId: mgrOwnLine.lineId },
    );
    expect(mgrLineApproved.status).toBe('approved');

    // audit_event carries zero raw VND amounts or free-text PII notes
    const auditRows = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command LIKE 'hr.commission.%'`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThan(0);
    for (const r of auditRows.rows) {
      expect(r.detail).not.toContain('50000000');
      expect(r.detail).not.toContain('1500000');
      expect(r.detail).not.toContain('SO-SECRET-39C');
      expect(r.detail).not.toContain('Ghi chu nhay cam 39C');
    }
  });

  it('4. enforces PDPL erasure redaction, accounting preservation, and post-erasure write refusal', async () => {
    const o = await setupOrg('pdpl');
    const empPlan = await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Chinh sach rieng PDPL',
      presetKind: 'flat_rate',
      flatRatePct: '4',
      employeeId: o.empAId,
      note: 'Ghi chu nhay cam PDPL plan',
    });
    const approvedLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        sourceOrderNumber: 'MANUAL-PDPL-01',
        grossRevenueVnd: '25000000',
        note: 'Ghi chu dong da duyet',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', {
      lineId: approvedLine.lineId,
      decisionNote: 'Ly do duyet PDPL',
    });
    const draftLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        sourceOrderNumber: 'MANUAL-PDPL-02',
        grossRevenueVnd: '10000000',
        note: 'Ghi chu dong nhap',
      },
    );

    const crmLineId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line (
         org_id, id, legal_entity_id, period_month, employee_id, plan_id, department_id,
         line_kind, source_kind, source_order_id, source_order_number, settlement_state,
         split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd,
         status, note, decision_note, reviewed_by, reviewed_at, created_by
       ) VALUES (
         $1, $2, $3, '2026-10', $4, $5, $6,
         'commission', 'crm_sales_order', $7, 'SO-CRM-PDPL-1', 'paid',
         100.000, 50000000.00, 4.000, 2000000.00,
         'approved', 'Note CRM PDPL', 'Decision CRM PDPL', $8, now(), $9
       )`,
      [o.orgId, crmLineId, o.leDefault, o.empAId, empPlan.planId, o.deptAId, randomUUID(), o.admin, o.owner],
    );

    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: o.empAId, endedOn: '2026-10-20' });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date,
              updated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, o.empAId],
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: o.empAId });

    const planAfter = await adminPool.query<{ active: boolean; note: string | null }>(
      `SELECT active, note FROM ludy_hr.commission_plan WHERE org_id = $1 AND id = $2`,
      [o.orgId, empPlan.planId],
    );
    expect(planAfter.rows[0]).toEqual({ active: false, note: null });

    const linesAfter = await adminPool.query<{
      id: string;
      status: string;
      source_order_number: string | null;
      commission_amount_vnd: string;
      note: string | null;
      decision_note: string | null;
    }>(
      `SELECT id, status, source_order_number, commission_amount_vnd::text, note, decision_note
         FROM ludy_hr.commission_statement_line
        WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, o.empAId],
    );
    const byId = new Map(linesAfter.rows.map((r) => [r.id, r]));
    expect(byId.get(approvedLine.lineId)).toEqual({
      id: approvedLine.lineId,
      status: 'approved',
      source_order_number: null,
      commission_amount_vnd: '1000000.00',
      note: null,
      decision_note: null,
    });
    expect(byId.get(draftLine.lineId)).toEqual({
      id: draftLine.lineId,
      status: 'cancelled',
      source_order_number: null,
      commission_amount_vnd: '400000.00',
      note: null,
      decision_note: null,
    });
    expect(byId.get(crmLineId)).toEqual({
      id: crmLineId,
      status: 'approved',
      source_order_number: 'SO-CRM-PDPL-1',
      commission_amount_vnd: '2000000.00',
      note: null,
      decision_note: null,
    });

    // Post-erasure writes are refused both via Runtime and via direct SQL trigger
    await expect(
      o.exec(o.owner, 'hr.commission.statement.create_manual', {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        grossRevenueVnd: '10000000',
      }),
    ).rejects.toMatchObject({ status: 409 });

    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET note = 'Re-injected PII after erase'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, approvedLine.lineId],
          { message: /HR_COMMISSION_ERASE_IMMUTABLE/ },
          'post-erasure direct SQL write blocked',
        );
      },
    );
  });

  it('5. enforces CRM/Finance attribution, human-approved draft clawbacks, Art. 102 zero floor + carryover, single-shot payroll sync, approved/paid/closed immutability, zero dept-cost double counting, and apps_off fallback', async () => {
    const o = await setupOrg('sync-wave2');

    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Hoa hong thu tien 5% Wave 2',
      presetKind: 'flat_rate',
      recognitionBasis: 'collected_131',
      revenueBasis: 'subtotal_ex_vat',
      flatRatePct: '5',
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    const custPaid = await o.createCustomer('Cong ty Da Thu Wave 2');
    const custUnpaid = await o.createCustomer('Cong ty Chua Thu Wave 2');
    const orderPaid = await o.createSalesOrder({
      buyerPartyId: custPaid,
      buyerName: 'Khach Hang Bi Mat Wave 2A',
      ownerUserId: o.repA,
      orderDate: '2026-10-04',
      subtotalVnd: '100000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custPaid,
      orderId: orderPaid.orderId,
      invoiceNumber: '0000901',
      date: '2026-10-05',
      totalVnd: '100000000',
    });
    await o.recordReceipt131({
      customerPartyId: custPaid,
      date: '2026-10-06',
      amountVnd: '100000000',
    });

    const orderUnpaid = await o.createSalesOrder({
      buyerPartyId: custUnpaid,
      buyerName: 'Khach Hang Bi Mat Wave 2B',
      ownerUserId: o.repA,
      orderDate: '2026-10-07',
      subtotalVnd: '40000000',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custUnpaid,
      orderId: orderUnpaid.orderId,
      invoiceNumber: '0000902',
      date: '2026-10-08',
      totalVnd: '40000000',
    });

    // Live CRM + Finance 131 attribution: only paid order is eligible; repeated generate is idempotent
    const preview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-10' },
    );
    expect(preview.crmUnavailable).toBe(false);
    expect(preview.financeUnavailable).toBe(false);
    expect(preview.fallbackMode).toBe('live');
    expect(preview.eligibleCount).toBe(1);
    expect(preview.totalProjectedCommissionVnd).toBe('5000000');
    expect(JSON.stringify(preview)).not.toContain('Khach Hang Bi Mat');

    const gen1 = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10' },
    );
    expect(gen1.createdCount).toBe(1);
    expect(gen1.totalCreatedCommissionVnd).toBe('5000000');
    const octLineId = gen1.createdLineIds[0]!;

    const gen2 = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10' },
    );
    expect(gen2.createdCount).toBe(0);
    expect(gen2.skippedDuplicateCount).toBe(1);

    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: octLineId });

    // Open 2026-10 draft payroll run and capture baseline figures + baseline department cost
    const octRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const baseSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    const baseLineA = baseSheet.lines.find((l) => l.employeeId === o.empAId)!;
    const baseGrossA = money(baseLineA.figures!.gross);
    const baseBhxhA = money(baseLineA.figures!.employeeInsurance);
    const baseTaxableA = money(baseLineA.figures!.taxableIncome);
    const basePitA = money(baseLineA.figures!.pit);

    const baseDeptCost = await o.query<HrDepartmentCostResult>(
      o.owner,
      'hr.payroll.department_cost.summary',
      { fromMonth: '2026-10', toMonth: '2026-10', includeDraftRuns: true },
    );
    const baseSalesDeptGross = money(
      baseDeptCost.departments.find((d) => d.departmentId === o.deptAId)!.grossPay,
    );

    // Single-shot payroll sync -> PIT-taxable, outside-BHXH kpiCommission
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
      totalPayableCommissionVnd: '5000000',
      totalCarryoverClawbackVnd: '0',
      art102FlooredEmployees: [],
    });

    const syncedSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    const syncedLineA = syncedSheet.lines.find((l) => l.employeeId === o.empAId)!;
    expect(syncedLineA.inputs.kpiCommission).toBe('5000000');
    expect(syncedLineA.inputs.kpiCommissionFromEntries).toBe(true);
    expect(money(syncedLineA.figures!.gross).minus(baseGrossA).toFixed(0)).toBe('5000000');
    expect(money(syncedLineA.figures!.employeeInsurance).eq(baseBhxhA)).toBe(true);
    expect(money(syncedLineA.figures!.taxableIncome).gt(baseTaxableA)).toBe(true);
    expect(money(syncedLineA.figures!.pit).gt(basePitA)).toBe(true);

    // Repeat sync is idempotent (0 lines re-synced, kpiCommission unchanged)
    const syncRepeat = await o.exec<HrCommissionSyncPayrollResult>(
      o.owner,
      'hr.commission.sync_payroll',
      { periodMonth: '2026-10', runId: octRun.runId },
    );
    expect(syncRepeat.syncedLineCount).toBe(0);
    expect(syncRepeat.alreadySyncedCount).toBe(1);

    // Zero double counting in department-cost.ts: Dept A gross increases by exact 5,000,000 (not 10,000,000)
    const syncedDeptCost = await o.query<HrDepartmentCostResult>(
      o.owner,
      'hr.payroll.department_cost.summary',
      { fromMonth: '2026-10', toMonth: '2026-10', includeDraftRuns: true },
    );
    const salesDeptAfter = syncedDeptCost.departments.find((d) => d.departmentId === o.deptAId)!;
    expect(money(salesDeptAfter.grossPay).minus(baseSalesDeptGross).toFixed(0)).toBe('5000000');

    // Approve octRun and verify refusal across ALL 3 frozen statuses (approved, paid, closed)
    // plus immutable payroll_run_id lock once run leaves draft
    await o.exec(o.owner, 'hr.payroll.run.approve', {
      runId: octRun.runId,
      fingerprint: syncedSheet.fingerprint,
      acceptFlags: true,
    });

    const frozenStatuses = ['approved', 'paid', 'closed'] as const;
    for (const frozenStatus of frozenStatuses) {
      if (frozenStatus !== 'approved') {
        const freezeClient = await adminPool.connect();
        let freezeBroken = false;
        try {
          await freezeClient.query('BEGIN');
          await freezeClient.query(`ALTER TABLE ludy_hr.payroll_run DISABLE TRIGGER frozen_row`);
          await freezeClient.query(
            `UPDATE ludy_hr.payroll_run SET status = $2 WHERE org_id = $1 AND id = $3`,
            [o.orgId, frozenStatus, octRun.runId],
          );
          await freezeClient.query(`ALTER TABLE ludy_hr.payroll_run ENABLE ALWAYS TRIGGER frozen_row`);
          await freezeClient.query('COMMIT');
        } catch (err) {
          await freezeClient.query('ROLLBACK').catch(() => {
            freezeBroken = true;
          });
          throw err;
        } finally {
          freezeClient.release(freezeBroken);
        }
      }

      await expect(
        o.exec(o.owner, 'hr.commission.sync_payroll', {
          periodMonth: '2026-10',
          runId: octRun.runId,
        }),
        `sync_payroll rejected on ${frozenStatus} run`,
      ).rejects.toMatchObject({ status: 409, code: 'HR_RUN_NOT_DRAFT' });

      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          await expectSqlRejects(
            client,
            `UPDATE ludy_hr.commission_statement_line
                SET payroll_run_id = NULL, synced_at = NULL
              WHERE org_id = $1 AND id = $2`,
            [o.orgId, octLineId],
            { message: /HR_COMMISSION_SYNC_IMMUTABLE/ },
            `direct SQL unlink of payroll_run_id rejected on ${frozenStatus} run`,
          );
        },
      );
    }

    // Cancelled CRM order -> scan + create produces DRAFT clawback proposal (never auto-deducted)
    await adminPool.query(
      `UPDATE ludy_crm.sales_order SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2`,
      [o.orgId, orderPaid.orderId],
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
      sourceOrderId: orderPaid.orderId,
      reason: 'order_cancelled',
      suggestedClawbackAmountVnd: '-5000000',
    });

    // Seed 2026-11 approved commission of 2,000,000 VND (5% of 40M) + draft clawback of -5,000,000 VND
    const novComm = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: o.empAId, grossRevenueVnd: '40000000' },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: novComm.lineId });

    const cbCreate = await o.exec<HrCommissionClawbackCreateResult>(
      o.owner,
      'hr.commission.clawback.create',
      {
        periodMonth: '2026-11',
        items: [{ sourceLineId: octLineId, refundRatioPct: '100', note: 'Don hang bi huy Wave 2' }],
      },
    );
    expect(cbCreate.createdCount).toBe(1);
    expect(cbCreate.totalClawbackVnd).toBe('-5000000');

    // Duplicate clawback against same original line is blocked idempotently
    const cbDup = await o.exec<HrCommissionClawbackCreateResult>(
      o.owner,
      'hr.commission.clawback.create',
      {
        periodMonth: '2026-11',
        items: [{ sourceLineId: octLineId, refundRatioPct: '100' }],
      },
    );
    expect(cbDup.createdCount).toBe(0);
    expect(cbDup.skippedDuplicateCount).toBe(1);

    // Before human approval, draft clawback is NOT auto-deducted from payable commission
    const novListBeforeApprove = await o.query<HrCommissionStatementListResult>(
      o.owner,
      'hr.commission.statement.list',
      { periodMonth: '2026-11' },
    );
    expect(novListBeforeApprove.summary.draftCount).toBe(1);
    expect(novListBeforeApprove.summary.totalClawbackVnd).toBe('0');
    expect(novListBeforeApprove.summary.payableCommissionVnd).toBe('2000000');
    expect(novListBeforeApprove.summary.carryoverClawbackVnd).toBe('0');

    // Human approves clawback -> Art. 102 negative net excess (-3,000,000) NEVER deducts from base salary
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: cbCreate.createdLineIds[0]! });
    const novRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-11' });
    const novBaseSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: novRun.runId,
    });
    const novBaseGrossA = money(novBaseSheet.lines.find((l) => l.employeeId === o.empAId)!.figures!.gross);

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

    const novSheetAfter = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: novRun.runId,
    });
    const novLineAfterA = novSheetAfter.lines.find((l) => l.employeeId === o.empAId)!;
    expect(novLineAfterA.inputs.kpiCommission).toBe('0');
    // Base salary / gross is completely untouched by negative commission excess (Art. 102)
    expect(money(novLineAfterA.figures!.gross).eq(novBaseGrossA)).toBe(true);

    // Graceful apps_off isolation invariants (Finance off, CRM off, both off):
    // no cross-module SQL error or CRM row leak when sibling modules are disabled,
    // and manual batch entry continues to work independently.
    // (Product-flow fallbackMode/fallbackSuggestions copy stays in hr-stage39c-attribution-sync.db.test.ts.)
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

    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm']::text[] WHERE org_id = $1`,
      [o.orgId],
    );
    const crmOffPreview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-10' },
    );
    expect(crmOffPreview.crmUnavailable).toBe(true);
    expect(crmOffPreview.lines).toEqual([]);
    const crmOffScan = await o.query<HrCommissionClawbackScanResult>(
      o.owner,
      'hr.commission.clawback.scan',
      { periodMonth: '2026-11' },
    );
    expect(crmOffScan.crmUnavailable).toBe(true);
    expect(crmOffScan.candidates).toEqual([]);

    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm', 'finance']::text[] WHERE org_id = $1`,
      [o.orgId],
    );
    const bothOffPreview = await o.query<HrCommissionStatementPreviewResult>(
      o.owner,
      'hr.commission.statement.preview',
      { periodMonth: '2026-12' },
    );
    expect(bothOffPreview.crmUnavailable).toBe(true);
    expect(bothOffPreview.lines).toEqual([]);
    const manualFallback = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: o.empBId,
        sourceOrderNumber: 'MANUAL-APPS-OFF-01',
        grossRevenueVnd: '30000000',
        note: 'Manual batch works with CRM and Finance off',
      },
    );
    expect(manualFallback.status).toBe('draft');
  }, 180_000);

  it('6. enforces XLSX formula neutralization (=CMD, +1+1, -2+3, @SUM, leading tab), zero salary columns, strict RBAC, and zero raw VND/PII in audit_event', async () => {
    // Unit-level neutralization check for all formula triggers including leading whitespace/control chars
    expect(neutralizeCommissionCellText('=CMD("calc")')).toBe('\'=CMD("calc")');
    expect(neutralizeCommissionCellText('+1+1')).toBe("'+1+1");
    expect(neutralizeCommissionCellText('-2+3')).toBe("'-2+3");
    expect(neutralizeCommissionCellText('@SUM(A1:A5)')).toBe("'@SUM(A1:A5)");
    expect(neutralizeCommissionCellText('\t=1+1')).toBe("'\t=1+1");

    const o = await setupOrg('xlsx-audit');

    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: '=CMD|\' /C calc\'!A0',
      presetKind: 'flat_rate',
      recognitionBasis: 'manual_batch',
      revenueBasis: 'subtotal_ex_vat',
      flatRatePct: '5',
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    const line1 = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        sourceOrderNumber: '+1+1',
        grossRevenueVnd: '60000000',
        note: '-2+3',
      },
    );
    const line2 = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empBId,
        sourceOrderNumber: '@SUM(A1:A5)',
        grossRevenueVnd: '40000000',
        note: '\t=1+1',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', {
      lineId: line1.lineId,
      decisionNote: 'Secret Approve Note XLSX',
    });
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: line2.lineId });

    // Strict RBAC: rep, L1 dept manager, and viewer get 403
    for (const userId of [o.repA, o.deptMgrA, o.viewer]) {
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
    expect(exported.lineCount).toBe(2);
    expect(exported.employeeCount).toBe(2);
    expect(exported.payableCommissionVnd).toBe('5000000');

    const inspection = await inspectSalesCommissionWorkbook(Buffer.from(exported.base64, 'base64'));
    expect(inspection.sheetNames).toHaveLength(2);
    expect(inspection.formulaCells).toBe(0);
    for (const value of inspection.stringValues) {
      expect(value).not.toMatch(/^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u);
    }
    expect(inspection.stringValues).toContain('\'=CMD|\' /C calc\'!A0');
    expect(inspection.stringValues).toContain("'+1+1");
    expect(inspection.stringValues).toContain("'-2+3");
    expect(inspection.stringValues).toContain("'@SUM(A1:A5)");
    expect(inspection.stringValues).toContain("'=1+1");

    // Zero salary / BHXH / PIT columns or base wages leaked into commission workbook
    const allWorkbookStrings = inspection.stringValues.join('\n');
    expect(allWorkbookStrings).not.toContain('BHXH');
    expect(allWorkbookStrings).not.toContain('Thuế TNCN');
    expect(allWorkbookStrings).not.toContain('15000000');
    expect(allWorkbookStrings).not.toContain('18000000');

    // Audit hygiene: zero raw VND amounts, employee PII, or free-text notes across all hr.commission.% events
    const auditRows = await adminPool.query<{ command: string; detail: string }>(
      `SELECT command, detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command LIKE 'hr.commission.%'`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(5);
    for (const row of auditRows.rows) {
      expect(row.detail, `${row.command} no raw VND 60000000`).not.toContain('60000000');
      expect(row.detail, `${row.command} no raw VND 40000000`).not.toContain('40000000');
      expect(row.detail, `${row.command} no raw VND 5000000`).not.toContain('5000000');
      expect(row.detail, `${row.command} no raw VND 3000000`).not.toContain('3000000');
      expect(row.detail, `${row.command} no employee PII`).not.toContain('Nguyen Van Sales A');
      expect(row.detail, `${row.command} no employee PII B`).not.toContain('Tran Thi Sales B');
      expect(row.detail, `${row.command} no decision note PII`).not.toContain('Secret Approve Note XLSX');
      expect(row.detail, `${row.command} no formula payload`).not.toContain('CMD');
    }
  });

  it('7. enforces Ly 3 deterministic llmCost:0 checks, E1..En/O1..On pseudonymization, PayrollPromptLeakError guard, AI-off/metered/kill-switch/budget fallback, and content-free Vy watches', async () => {
    expect(AI_FEATURES['hr.commission_brief']).toBe('hr');
    const o = await setupOrg('ly-vy-wave2');

    // Open a draft payroll run so payroll watches exist for owner, verifying L1 dept manager never sees them
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });

    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Hoa hong don xac nhan 5%',
      presetKind: 'flat_rate',
      recognitionBasis: 'confirmed_order',
      revenueBasis: 'subtotal_ex_vat',
      flatRatePct: '5',
      isDefault: true,
      effectiveFrom: '2026-01-01',
    });

    // Baseline month 2026-09 small commission (1,000,000) so 2026-10 pool triggers commission_pool_margin_spike
    const baseSep = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-09', employeeId: o.empAId, grossRevenueVnd: '20000000' },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: baseSep.lineId });

    const custUnpaid = await o.createCustomer('Khach Hang Canh Bao 131');
    const orderUnpaid = await o.createSalesOrder({
      buyerPartyId: custUnpaid,
      buyerName: 'Khach Hang Canh Bao 131',
      ownerUserId: o.repA,
      orderDate: '2026-10-05',
      subtotalVnd: '80000000',
      number: 'SO-SECRET-UNPAID-01',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custUnpaid,
      orderId: orderUnpaid.orderId,
      invoiceNumber: '0000951',
      date: '2026-10-06',
      totalVnd: '80000000',
    });

    const custCancelled = await o.createCustomer('Khach Hang Huy Don 39C');
    const orderCancelled = await o.createSalesOrder({
      buyerPartyId: custCancelled,
      buyerName: 'Khach Hang Huy Don 39C',
      ownerUserId: o.repA,
      orderDate: '2026-10-07',
      subtotalVnd: '60000000',
      number: 'SO-SECRET-CANCEL-02',
    });
    await o.recordSaleInvoice131({
      customerPartyId: custCancelled,
      orderId: orderCancelled.orderId,
      invoiceNumber: '0000952',
      date: '2026-10-08',
      totalVnd: '60000000',
    });
    await o.recordReceipt131({
      customerPartyId: custCancelled,
      date: '2026-10-09',
      amountVnd: '60000000',
    });

    const gen = await o.exec<HrCommissionStatementGenerateResult>(
      o.owner,
      'hr.commission.statement.generate',
      { periodMonth: '2026-10' },
    );
    expect(gen.createdCount).toBe(2);

    // Approve the second order's line, then cancel the CRM order without creating a clawback -> Check #2 warn
    const listOct = await o.query<HrCommissionStatementListResult>(
      o.owner,
      'hr.commission.statement.list',
      { periodMonth: '2026-10' },
    );
    const cancelledOrderLine = listOct.items.find((i) => i.sourceOrderId === orderCancelled.orderId)!;
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: cancelledOrderLine.id });
    await adminPool.query(
      `UPDATE ludy_crm.sales_order SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2`,
      [o.orgId, orderCancelled.orderId],
    );

    // Also add 1 draft commission in Dept B + 1 draft clawback in Dept A (for Vy clawback watch & dept scoping)
    await o.exec(o.owner, 'hr.commission.statement.create_manual', {
      periodMonth: '2026-10',
      employeeId: o.empBId,
      grossRevenueVnd: '40000000',
    });
    await o.exec<HrCommissionClawbackCreateResult>(o.owner, 'hr.commission.clawback.create', {
      periodMonth: '2026-10',
      items: [{ sourceLineId: baseSep.lineId, refundRatioPct: '100' }],
    });

    // 7a. Pseudonymization check on hr.commission.brief.read: strictly E1..En / O1..On, zero raw PII/orders
    const briefSource = await o.query<HrCommissionBriefSourceData>(
      o.owner,
      'hr.commission.brief.read',
      { periodMonth: '2026-10', lang: 'vi' },
    );
    expect(briefSource.source.unpaidRiskLines.length).toBeGreaterThanOrEqual(1);
    for (const item of briefSource.source.unpaidRiskLines) {
      expect(item.employeeAlias).toMatch(/^E\d+$/);
      expect(item.orderAlias).toMatch(/^O\d+$/);
    }
    const sourceJson = JSON.stringify(briefSource.source);
    expect(sourceJson).not.toContain('Nguyen Van Sales A');
    expect(sourceJson).not.toContain('Tran Thi Sales B');
    expect(sourceJson).not.toContain('Khach Hang Canh Bao 131');
    expect(sourceJson).not.toContain('SO-SECRET-UNPAID-01');
    expect(sourceJson).not.toContain('SO-SECRET-CANCEL-02');

    // 7b. PayrollPromptLeakError refuses raw employee name, raw order number, extra PII key, or forbidden term even with AI off
    expect(() =>
      buildCommissionBriefPrompt({
        language: 'vi',
        source: {
          ...briefSource.source,
          unpaidRiskLines: [
            {
              ...briefSource.source.unpaidRiskLines[0]!,
              employeeAlias: 'Nguyen Van Sales A',
            },
          ],
        },
      }),
    ).toThrow(PayrollPromptLeakError);
    expect(() =>
      buildCommissionBriefPrompt({
        language: 'vi',
        source: {
          ...briefSource.source,
          unpaidRiskLines: [
            {
              ...briefSource.source.unpaidRiskLines[0]!,
              orderAlias: 'SO-SECRET-UNPAID-01',
            },
          ],
        },
      }),
    ).toThrow(PayrollPromptLeakError);
    await expect(
      askCommissionBrief(
        {
          language: 'vi',
          source: {
            ...briefSource.source,
            unpaidRiskLines: [
              {
                ...briefSource.source.unpaidRiskLines[0]!,
                // @ts-expect-error runtime PII key rejection invariant
                buyerName: 'Khach Hang Canh Bao 131',
              },
            ],
          },
        },
        { aiEnabled: false },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);
    await expect(
      askCommissionBrief(
        { language: 'vi', source: briefSource.source },
        { aiEnabled: false, forbidden: [briefSource.source.unpaidRiskLines[0]!.commissionAmountVnd] },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);

    // 7c. All 3 deterministic checks (llmCost: 0) fire in warn state + AI-off VI/EN parity
    const offVi = await generateHrCommissionBrief(
      hrCommissionAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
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
    expect(offVi.checks[0]!.severity).toBe('warn');
    expect(offVi.checks[1]!.severity).toBe('warn');
    expect(offVi.checks[2]!.severity).toBe('warn');
    expect(JSON.stringify(offVi)).not.toContain('Nguyen Van Sales A');
    expect(JSON.stringify(offVi)).not.toContain('SO-SECRET-UNPAID-01');

    const offEn = await generateHrCommissionBrief(
      hrCommissionAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { periodMonth: '2026-10', lang: 'en' },
    );
    expect(offEn.ai).toEqual({ ok: false, reason: 'off' });
    expect(offEn.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(offEn.summary).toContain('2026-10');

    // Clean info state deterministic check verification
    const cleanChecks = evaluateCommissionDeterministicChecks({
      unpaidRiskCount: 0,
      clawbackOrDuplicateCount: 0,
      poolMarginSpike: {
        currentPoolVnd: '1000000',
        currentPoolRatePct: '5.0',
        baselineMonthCount: 3,
        baselineAvgPoolVnd: '1000000',
        baselineAvgPoolRatePct: '5.0',
        poolDeltaPct: '0.0',
        rateDeltaPp: '0.0',
        flagged: false,
      },
    });
    expect(cleanChecks.every((c) => c.llmCost === 0 && c.severity === 'info' && c.count === 0)).toBe(
      true,
    );

    // 7d. Metered AI path + budget exhaustion + kill switch + L1 dept manager isolation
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
                    summary: 'Kỳ 2026-10 có cảnh báo công nợ 131 và khoản thu hồi cần kiểm tra trước khi đồng bộ.',
                    highlights: ['E1 với O1 có rủi ro chưa thu công nợ 131.'],
                    nextActions: ['Quản lý đối chiếu công nợ 131 và rà soát khoản thu hồi trước khi duyệt.'],
                  },
                  usage: { inputTokens: 110, outputTokens: 70 },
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
      asMfa(o.owner),
      { periodMonth: '2026-10', lang: 'vi' },
      testMeter,
    );
    expect(aiRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.humanApprovalRequired).toBe(true);
    expect(meterEvents).toEqual(['admit:hr.commission_brief', 'record:hr.commission_brief']);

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
      asMfa(o.owner),
      { periodMonth: '2026-10', lang: 'vi' },
      budgetMeter,
    );
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });

    const deptMgrBrief = await generateHrCommissionBrief(
      hrCommissionAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      buildBriefPorts(o.orgId, o.deptMgrA),
      rt,
      o.orgId,
      asMfa(o.deptMgrA),
      { periodMonth: '2026-10', lang: 'vi' },
    );
    expect(deptMgrBrief.scope).toBe('department');
    expect(JSON.stringify(deptMgrBrief)).not.toContain('Tran Thi Sales B');
    expect(JSON.stringify(deptMgrBrief)).not.toContain('15000000');

    // Kill switch forces AI off without invoking generator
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
            throw new Error('must not execute under kill switch');
          },
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { periodMonth: '2026-10', lang: 'vi' },
      testMeter,
    );
    expect(calledUnderKillSwitch).toBe(false);
    expect(killRes.ai).toEqual({ ok: false, reason: 'off' });

    // 7e. Content-free VyTasksRail watches in hr.action_feed (llmCost: 0, zero raw VND/PII)
    const nowIso = '2026-10-15T09:00:00+07:00';
    const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', { now: nowIso });
    expect(ownerFeed.llmCost).toBe(0);
    expect(ownerFeed.items.find((i) => i.id === 'commission-pending-approval')).toMatchObject({
      category: 'commission_pending_approval',
      count: 2, // 1 draft in Dept A + 1 draft in Dept B
      href: '/hr/employees',
      tabHint: 'commissions',
    });
    expect(ownerFeed.items.find((i) => i.id === 'commission-clawback-review')).toMatchObject({
      category: 'commission_clawback_review',
      count: 1,
      href: '/hr/employees',
      tabHint: 'commissions',
    });
    const ownerFeedJson = JSON.stringify(ownerFeed);
    expect(ownerFeedJson).not.toContain('4000000');
    expect(ownerFeedJson).not.toContain('2000000');
    expect(ownerFeedJson).not.toContain('1000000');
    expect(ownerFeedJson).not.toContain('Nguyen Van Sales A');
    expect(ownerFeedJson).not.toContain('Tran Thi Sales B');
    expect(ownerFeedJson).not.toContain('SO-SECRET-UNPAID-01');

    // L1 department manager sees strictly Dept A counts, /hr/my routing, zero payroll watches
    const mgrAFeed = await o.query<HrActionFeedResult>(o.deptMgrA, 'hr.action_feed', { now: nowIso });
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

    // Viewer sees empty action feed
    const viewerFeed = await o.query<HrActionFeedResult>(o.viewer, 'hr.action_feed', { now: nowIso });
    expect(viewerFeed.items).toEqual([]);
  }, 180_000);
});
